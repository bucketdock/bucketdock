"use client";

import { create } from "zustand";
import { toast } from "sonner";
import { useAppStore } from "./app-store";
import { usableEtag } from "@/lib/transfer-plan";
import {
  cancelTransfer,
  uploadFileTracked,
  downloadFileTracked,
  transferObjectsTracked,
  type Connection,
  type ObjectTransfer,
  type ReviewedObject,
  deleteTracked,
} from "@/lib/tauri";

export type TransferKind = "upload" | "download" | "copy" | "move" | "delete";
export type TransferStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "cancelled";

export interface TransferParams {
  // Upload / download
  connectionId?: string;
  bucket?: string;
  key?: string;
  localPath?: string;
  downloadRoot?: string;
  // Copy (bucket-to-bucket)
  srcConnectionId?: string;
  srcBucket?: string;
  srcKey?: string;
  dstConnectionId?: string;
  dstBucket?: string;
  dstKey?: string;
  etag?: string | null;
  sourceFolder?: string;
  moveObjects?: ObjectTransfer[];
  // Delete (bulk)
  deleteObjects?: ReviewedObject[];
}

export interface Transfer {
  id: string;
  kind: TransferKind;
  name: string;
  /** Short subtitle, e.g. "bucket/path/" */
  subtitle?: string;
  status: TransferStatus;
  cancelRequested?: boolean;
  /** Profile instances are replaced when even a secret-only edit is saved. */
  retryProfiles?: Connection[];
  loaded: number;
  total: number;
  error?: string;
  params: TransferParams;
  createdAt: number;
}

interface TransfersStore {
  items: Transfer[];
  open: boolean;
  setOpen: (open: boolean) => void;

  enqueueUpload: (input: {
    connectionId: string;
    bucket: string;
    key: string;
    localPath: string;
    name: string;
    subtitle?: string;
    total?: number;
  }) => string;
  enqueueDownload: (input: {
    connectionId: string;
    bucket: string;
    key: string;
    localPath: string;
    downloadRoot?: string;
    name: string;
    subtitle?: string;
    total?: number;
  }) => string;
  enqueueCopy: (input: {
    srcConnectionId: string;
    srcBucket: string;
    srcKey: string;
    dstConnectionId: string;
    dstBucket: string;
    dstKey: string;
    etag?: string | null;
    sourceFolder?: string;
    name: string;
    subtitle?: string;
    total?: number;
  }) => string;

  /** One verified manifest. Only the backend may remove originals. */
  enqueueMove: (input: {
    srcConnectionId: string;
    srcBucket: string;
    dstConnectionId: string;
    dstBucket: string;
    objects: ObjectTransfer[];
    name: string;
    subtitle?: string;
  }) => string;

  enqueueDelete: (input: {
    connectionId: string;
    bucket: string;
    objects: ReviewedObject[];
    name: string;
    subtitle?: string;
  }) => string;

  applyProgress: (
    id: string,
    loaded: number,
    total: number,
    status: TransferStatus,
    error?: string,
  ) => void;
  cancel: (id: string) => void;
  retry: (id: string) => void;
  remove: (id: string) => void;
  clearFinished: () => void;
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `tx-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function isTerminal(status: TransferStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

function retryProfiles(...ids: string[]): Connection[] {
  const { connections } = useAppStore.getState();
  const profiles = connections.filter((profile) => ids.includes(profile.id));
  return profiles.length === new Set(ids).size ? profiles : [];
}

function requestCancel(id: string) {
  void cancelTransfer(id).catch(() => {
    useTransfersStore.setState((s) => ({
      items: s.items.map((it) =>
        it.id === id ? { ...it, cancelRequested: false } : it,
      ),
    }));
  });
}

async function startTransfer(t: Transfer) {
  try {
    if (t.kind === "upload") {
      await uploadFileTracked(
        t.params.connectionId!,
        t.params.bucket!,
        t.params.key!,
        t.params.localPath!,
        t.id,
      );
    } else if (t.kind === "download") {
      await downloadFileTracked(
        t.params.connectionId!,
        t.params.bucket!,
        t.params.key!,
        t.params.localPath!,
        t.id,
        t.params.downloadRoot,
      );
    } else if (t.kind === "delete") {
      await deleteTracked(
        t.params.connectionId!,
        t.params.bucket!,
        t.params.deleteObjects ?? [],
        t.id,
      );
    } else {
      await transferObjectsTracked(
        t.params.srcConnectionId!,
        t.params.srcBucket!,
        t.params.dstConnectionId!,
        t.params.dstBucket!,
        t.params.moveObjects ?? [
          {
            srcKey: t.params.srcKey!,
            dstKey: t.params.dstKey!,
            etag: t.params.etag,
            sourceFolder: t.params.sourceFolder,
          },
        ],
        t.kind === "move",
        t.id,
      );
    }
    // The backend emits the final status event; nothing to do on success here.
  } catch (err) {
    // The backend already emitted a "failed" event, but defensively mark
    // the row as failed in case the event was missed.
    const msg = err instanceof Error ? err.message : String(err);
    useTransfersStore.getState().applyProgress(t.id, 0, t.total, "failed", msg);
  }
}

export const useTransfersStore = create<TransfersStore>((set, get) => ({
  items: [],
  open: false,
  setOpen: (open) => set({ open }),

  enqueueUpload: ({
    connectionId,
    bucket,
    key,
    localPath,
    name,
    subtitle,
    total,
  }) => {
    const id = newId();
    const t: Transfer = {
      id,
      kind: "upload",
      retryProfiles: retryProfiles(connectionId),
      name,
      subtitle,
      status: "queued",
      loaded: 0,
      total: total ?? 0,
      params: { connectionId, bucket, key, localPath },
      createdAt: Date.now(),
    };
    set((s) => ({ items: [t, ...s.items], open: true }));
    void startTransfer(t);
    return id;
  },

  enqueueDownload: ({
    connectionId,
    bucket,
    key,
    localPath,
    downloadRoot,
    name,
    subtitle,
    total,
  }) => {
    const id = newId();
    const t: Transfer = {
      id,
      kind: "download",
      retryProfiles: retryProfiles(connectionId),
      name,
      subtitle,
      status: "queued",
      loaded: 0,
      total: total ?? 0,
      params: { connectionId, bucket, key, localPath, downloadRoot },
      createdAt: Date.now(),
    };
    set((s) => ({ items: [t, ...s.items], open: true }));
    void startTransfer(t);
    return id;
  },

  enqueueCopy: ({
    srcConnectionId,
    srcBucket,
    srcKey,
    dstConnectionId,
    dstBucket,
    dstKey,
    etag,
    sourceFolder,
    name,
    subtitle,
    total,
  }) => {
    const id = newId();
    const t: Transfer = {
      id,
      kind: "copy",
      retryProfiles: retryProfiles(srcConnectionId, dstConnectionId),
      name,
      subtitle,
      status: "queued",
      loaded: 0,
      total: total ?? 0,
      params: {
        srcConnectionId,
        srcBucket,
        srcKey,
        dstConnectionId,
        dstBucket,
        dstKey,
        etag,
        sourceFolder,
      },
      createdAt: Date.now(),
    };
    set((s) => ({ items: [t, ...s.items], open: true }));
    void startTransfer(t);
    return id;
  },

  enqueueDelete: ({ connectionId, bucket, objects, name, subtitle }) => {
    if (!objects.length || objects.some((o) => !o.key || !usableEtag(o.etag))) {
      throw new Error("Cannot delete without a reviewed object version.");
    }
    const id = newId();
    const t: Transfer = {
      id,
      kind: "delete",
      name,
      subtitle,
      status: "queued",
      loaded: 0,
      total: objects.length,
      params: {
        connectionId,
        bucket,
        deleteObjects: objects,
      },
      createdAt: Date.now(),
    };
    set((s) => ({ items: [t, ...s.items], open: true }));
    void startTransfer(t);
    return id;
  },

  enqueueMove: ({ name, subtitle, objects, ...location }) => {
    if (!objects.length) throw new Error("No objects to move");
    const id = newId();
    const t: Transfer = {
      id,
      kind: "move",
      name,
      subtitle,
      status: "queued",
      loaded: 0,
      total: 0,
      params: { ...location, moveObjects: objects },
      createdAt: Date.now(),
    };
    set((s) => ({ items: [t, ...s.items], open: true }));
    void startTransfer(t);
    return id;
  },

  applyProgress: (id, loaded, total, status, error) => {
    // A very fast click can reach Tauri before the transfer command. The first
    // running event confirms registration, so repeat a pending request once.
    if (status === "running" && get().items.some(
      (it) => it.id === id && it.status === "queued" && it.cancelRequested,
    )) {
      requestCancel(id);
    }
    set((s) => ({
      items: s.items.map((it) =>
        it.id === id && !isTerminal(it.status)
          ? {
              ...it,
              loaded: Math.max(it.loaded, loaded),
              total: Math.max(it.total, total),
              status,
              cancelRequested: it.cancelRequested && !isTerminal(status),
              error: error ?? it.error,
            }
          : it,
      ),
    }));
  },

  cancel: (id) => {
    const it = get().items.find((x) => x.id === id);
    if (!it || isTerminal(it.status) || it.cancelRequested) return;
    set((s) => ({
      items: s.items.map((x) =>
        x.id === id ? { ...x, cancelRequested: true } : x,
      ),
    }));
    requestCancel(id);
  },

  retry: async (id) => {
    const it = get().items.find((x) => x.id === id);
    // Destructive operations need a fresh review after a partial failure.
    if (!it || it.status !== "failed" || it.kind === "move" || it.kind === "delete") return;
    const current = () => {
      const { connections } = useAppStore.getState();
      if (it.retryProfiles?.length && it.retryProfiles.every((p) => connections.includes(p))) {
        return true;
      }
      toast.error("Connection settings changed. Start a new transfer from the current profile.");
      return false;
    };
    if (!current()) return;
    let params = it.params;
    if (it.kind === "download" && !params.downloadRoot) {
      // The old Save approval may refer to a file that has since changed.
      try {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const localPath = await save({ defaultPath: params.localPath });
        if (!localPath || !get().items.includes(it) || !current()) return;
        params = { ...params, localPath };
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    const fresh: Transfer = {
      ...it,
      params,
      id: newId(),
      status: "queued",
      loaded: 0,
      error: undefined,
      createdAt: Date.now(),
    };
    set((s) => ({ items: [fresh, ...s.items.filter((x) => x.id !== id)] }));
    void startTransfer(fresh);
  },

  remove: (id) => set((s) => ({ items: s.items.filter((x) => x.id !== id) })),

  clearFinished: () =>
    set((s) => ({
      items: s.items.filter(
        (x) => x.status === "running" || x.status === "queued",
      ),
    })),
}));
