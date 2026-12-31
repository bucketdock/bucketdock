"use client";

import { create } from "zustand";
import { toast } from "sonner";
import { useAppStore } from "./app-store";
import { newTransferId, usableEtag } from "@/lib/transfer-plan";
import {
  cancelTransfer,
  discardMoveCleanup,
  retryMoveCleanupTracked,
  snapshotDownloadTarget,
  uploadFileTracked,
  downloadFileTracked,
  transferObjectsTracked,
  type Connection,
  type ObjectTransfer,
  type ReviewedObject,
  type TransferOutcome,
  deleteTracked,
} from "@/lib/tauri";

type TransferStatus = "queued" | "running" | "done" | "failed" | "cancelled";

interface Bucket {
  connectionId: string;
  bucket: string;
}

interface FileLocation extends Bucket {
  key: string;
  localPath: string;
}

interface CopyLocations {
  srcConnectionId: string;
  srcBucket: string;
  dstConnectionId: string;
  dstBucket: string;
}

interface Label {
  name: string;
  subtitle?: string;
}

interface BatchItem extends Label {
  total?: number;
  batchId?: string;
}

// Keep the operation and its required arguments together. In particular a
// move carries a single reviewed manifest, never a collection of copy jobs.
type Operation =
  | { kind: "upload"; params: FileLocation }
  | { kind: "download"; params: FileLocation & { downloadRoot?: string } }
  | { kind: "copy"; params: CopyLocations & ObjectTransfer }
  | { kind: "move"; params: CopyLocations & { moveObjects: ObjectTransfer[] } }
  | { kind: "delete"; params: Bucket & { deleteObjects: ReviewedObject[] } };

type NewTransfer = Operation & BatchItem & { cleanupId?: string };

export type Transfer = NewTransfer & {
  id: string;
  status: TransferStatus;
  /** A dispatched command occupies a slot before its first progress event. */
  started: boolean;
  cancelRequested?: boolean;
  waitingForSnapshot?: boolean;
  saveSnapshot?: string;
  savedPath?: string;
  /** Profile instances are replaced when even a secret-only edit is saved. */
  retryProfiles: Connection[];
  loaded: number;
  total: number;
  error?: string;
};

interface TransfersStore {
  items: Transfer[];
  lastFinished: Transfer | null;
  open: boolean;
  setOpen: (open: boolean) => void;

  enqueueUpload: (input: BatchItem & FileLocation) => string;
  enqueueDownload: (input: BatchItem & FileLocation & { downloadRoot?: string }) => string;
  enqueueCopy: (input: BatchItem & CopyLocations & ObjectTransfer) => string;
  enqueueMove: (input: Label & CopyLocations & { objects: ObjectTransfer[] }) => string;
  enqueueDelete: (input: Label & Bucket & { objects: ReviewedObject[] }) => string;

  applyProgress: (
    id: string,
    loaded: number,
    total: number,
    status: TransferStatus,
    details?: Pick<TransferOutcome, "error" | "cleanupId" | "savedPath">,
  ) => void;
  cancel: (id: string) => void;
  retry: (id: string) => Promise<void>;
  cancelBatch: (batchId: string) => void;
  retryFailed: (batchId: string) => void;
  remove: (id: string) => void;
  clearFinished: () => void;
}

function isTerminal(status: TransferStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

function profilesFor({ params }: Operation): Connection[] {
  const ids = "connectionId" in params
    ? [params.connectionId]
    : [params.srcConnectionId, params.dstConnectionId];
  const profiles = useAppStore.getState().connections.filter((p) => ids.includes(p.id));
  return profiles.length === new Set(ids).size ? profiles : [];
}

function requestCancel({ id, status }: Transfer) {
  void cancelTransfer(id).catch(() => {
    const { items } = useTransfersStore.getState();
    const row = items.find((item) => item.id === id);
    // Ignore errors from an early request once registration triggered a
    // second attempt, or the native operation has already finished.
    if (!row?.cancelRequested || row.status !== status) return;
    useTransfersStore.setState({
      items: items.map((item) => item === row ? { ...row, cancelRequested: false } : item),
    });
    toast.error("Could not request cancellation. Try again.");
  });
}

const MAX_ACTIVE = 4;
const PROFILE_CHANGED = "Connection settings changed. Start a new transfer from the current profile.";

function currentProfiles(t: Transfer) {
  const { connections } = useAppStore.getState();
  return t.retryProfiles.length > 0 && t.retryProfiles.every((p) => connections.includes(p));
}

function invokeTransfer({ kind, id, params, cleanupId, saveSnapshot }: Transfer) {
  switch (kind) {
    case "upload":
      return uploadFileTracked(params.connectionId, params.bucket, params.key, params.localPath, id);
    case "download":
      return downloadFileTracked(
        params.connectionId, params.bucket, params.key, params.localPath, id,
        params.downloadRoot, saveSnapshot,
      );
    case "delete":
      return deleteTracked(params.connectionId, params.bucket, params.deleteObjects, id);
    case "move":
      if (cleanupId) return retryMoveCleanupTracked(cleanupId, id);
      return transferObjectsTracked(
        params.srcConnectionId, params.srcBucket, params.dstConnectionId, params.dstBucket,
        params.moveObjects, true, id,
      );
    case "copy": {
      const { srcKey, dstKey, etag, sourceFolder } = params;
      return transferObjectsTracked(
        params.srcConnectionId, params.srcBucket, params.dstConnectionId, params.dstBucket,
        [{ srcKey, dstKey, etag, sourceFolder }], false, id,
      );
    }
  }
}

async function startTransfer(t: Transfer) {
  const { applyProgress } = useTransfersStore.getState();
  try {
    const result = await invokeTransfer(t);
    if (!result) throw new Error("Missing transfer result. Check the destination before retrying.");
    const { loaded, total, status, ...details } = result;
    applyProgress(t.id, loaded, total, status, details);
  } catch (error) {
    applyProgress(t.id, 0, t.total, "failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function activeCount(items: Transfer[]) {
  let active = 0;
  for (const t of items) {
    if (t.started && !isTerminal(t.status)) active++;
    if (active === MAX_ACTIVE) break;
  }
  return active;
}

// Newest rows are shown first. Reserve each slot before invoking native code.
function dispatchWaiting() {
  const { items } = useTransfersStore.getState();
  let slots = MAX_ACTIVE - activeCount(items);
  if (slots <= 0) return;
  const ready: Transfer[] = [];
  let updated: Transfer[] | undefined;
  for (let i = items.length - 1; i >= 0 && slots > 0; i--) {
    const t = items[i];
    if (t.status !== "queued" || t.started || t.waitingForSnapshot) continue;
    updated ??= items.slice();
    if (!currentProfiles(t)) {
      updated[i] = { ...t, status: "failed", error: PROFILE_CHANGED };
      continue;
    }
    updated[i] = { ...t, started: true };
    ready.push(updated[i]);
    slots--;
  }
  if (updated) useTransfersStore.setState({ items: updated });
  ready.forEach(startTransfer);
}

function discardCleanup(id: string) {
  void discardMoveCleanup(id).catch(() => {
    toast.error("Cleanup details could not be cleared. They will expire when the app closes.");
  });
}

function cancelMatching(matches: (t: Transfer) => boolean) {
  const running: Transfer[] = [];
  const unused: string[] = [];
  // Cancel the entire waiting batch before any active slot can be reused.
  useTransfersStore.setState((s) => ({
    items: s.items.map((t) => {
      if (!matches(t) || isTerminal(t.status) || t.cancelRequested) return t;
      if (t.started) {
        running.push(t);
        return { ...t, cancelRequested: true };
      }
      if (t.cleanupId) unused.push(t.cleanupId);
      return { ...t, status: "cancelled", cleanupId: undefined };
    }),
  }));
  running.forEach(requestCancel);
  unused.forEach(discardCleanup);
}

function enqueue(input: NewTransfer, replaceId?: string): string {
  const { items } = useTransfersStore.getState();
  const singleSave = input.kind === "download" && !input.params.downloadRoot;
  const deferredSave = singleSave && activeCount(items) >= MAX_ACTIVE
    ? input.params.localPath
    : undefined;

  // A retry shares only the original operation and batch. Give it a new ID
  // and reset all attempt state so late progress cannot affect it.
  const t: Transfer = {
    ...input,
    id: newTransferId(),
    status: "queued",
    started: false,
    loaded: 0,
    total: input.total ?? 0,
    retryProfiles: profilesFor(input),
    waitingForSnapshot: deferredSave !== undefined,
    saveSnapshot: undefined,
    cancelRequested: false,
    error: undefined,
  };
  useTransfersStore.setState({
    items: [t, ...(replaceId ? items.filter((item) => item.id !== replaceId) : items)],
    open: true,
  });
  if (deferredSave !== undefined) {
    // Capture Save approval now, before other jobs can change the target.
    void snapshotDownloadTarget(deferredSave).then((saveSnapshot) => {
      useTransfersStore.setState((s) => ({
        items: s.items.map((row) => row === t ? { ...row, waitingForSnapshot: false, saveSnapshot } : row),
      }));
      dispatchWaiting();
    }).catch((error) => {
      useTransfersStore.getState().applyProgress(t.id, 0, t.total, "failed", { error: String(error) });
    });
  } else {
    dispatchWaiting();
  }
  return t.id;
}

export const useTransfersStore = create<TransfersStore>((set, get) => ({
  items: [],
  lastFinished: null,
  open: false,
  setOpen: (open) => set({ open }),

  enqueueUpload: ({ name, subtitle, total, batchId, ...params }) =>
    enqueue({ kind: "upload", name, subtitle, total, batchId, params }),

  enqueueDownload: ({ name, subtitle, total, batchId, ...params }) =>
    enqueue({ kind: "download", name, subtitle, total, batchId, params }),

  enqueueCopy: ({ name, subtitle, total, batchId, ...params }) =>
    enqueue({ kind: "copy", name, subtitle, total, batchId, params }),

  enqueueDelete: ({ name, subtitle, objects, ...location }) => {
    if (!objects.length || objects.some((o) => !o.key || !usableEtag(o.etag))) {
      throw new Error("Cannot delete without a reviewed object version.");
    }
    return enqueue({
      kind: "delete", name, subtitle, total: objects.length,
      params: { ...location, deleteObjects: objects },
    });
  },

  enqueueMove: ({ name, subtitle, objects, ...location }) => {
    if (!objects.length) throw new Error("No objects to move");
    return enqueue({ kind: "move", name, subtitle, params: { ...location, moveObjects: objects } });
  },

  applyProgress: (id, loaded, total, status, details) => {
    const { items, lastFinished } = get();
    const row = items.find((t) => t.id === id);
    if (!row || isTerminal(row.status)) return;
    const finished = isTerminal(status);
    const next = {
      ...row,
      status,
      loaded: Math.max(row.loaded, loaded),
      total: Math.max(row.total, total),
      cancelRequested: row.cancelRequested && !finished,
      cleanupId: finished ? details?.cleanupId ?? undefined : row.cleanupId,
      savedPath: status === "done" ? details?.savedPath : undefined,
      error: details?.error ?? undefined,
    };
    set({
      items: items.map((t) => t === row ? next : t),
      lastFinished: finished && row.started ? next : lastFinished,
    });
    // The first running event confirms registration of the native abort handle.
    if (status === "running" && row.status === "queued" && row.cancelRequested) {
      requestCancel(next);
    }
    if (finished) dispatchWaiting();
  },

  cancel: (id) => cancelMatching((t) => t.id === id),
  cancelBatch: (batchId) => cancelMatching((t) => t.batchId === batchId),

  retryFailed: (batchId) => {
    for (const t of get().items) {
      if (t.batchId !== batchId || t.status !== "failed") continue;
      if (t.kind === "move" || t.kind === "delete") continue;
      if (!currentProfiles(t)) {
        toast.error(PROFILE_CHANGED);
        return;
      }
      void get().retry(t.id);
    }
  },

  retry: async (id) => {
    const row = get().items.find((t) => t.id === id);
    if (!row || row.status !== "failed" || row.kind === "delete") return;
    // Moves can only retry native, previously verified cleanup receipts.
    if (row.kind === "move" && !row.cleanupId) return;
    if (!currentProfiles(row)) return void toast.error(PROFILE_CHANGED);
    let job: NewTransfer = row;
    if (row.kind === "download" && !row.params.downloadRoot) {
      try {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const localPath = await save({ defaultPath: row.params.localPath });
        if (!localPath || !get().items.includes(row)) return;
        if (!currentProfiles(row)) return void toast.error(PROFILE_CHANGED);
        job = { ...row, params: { ...row.params, localPath } };
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    enqueue(job, id);
  },

  remove: (id) => {
    const row = get().items.find((t) => t.id === id);
    if (!row || !isTerminal(row.status)) return;
    if (row.cleanupId) discardCleanup(row.cleanupId);
    set((s) => ({
      items: s.items.filter((t) => t !== row),
      lastFinished: s.lastFinished === row ? null : s.lastFinished,
    }));
  },

  clearFinished: () =>
    set((s) => ({
      items: s.items.filter((t) => t.status !== "done" && t.status !== "cancelled"),
      lastFinished: null,
    })),
}));

// A save must not swap credentials between queue dispatch and native lookup.
export function useConnectionInTransfer(connectionId?: string) {
  return useTransfersStore((s) => !!connectionId && s.items.some((t) =>
    !isTerminal(t.status) && t.retryProfiles.some((p) => p.id === connectionId),
  ));
}
