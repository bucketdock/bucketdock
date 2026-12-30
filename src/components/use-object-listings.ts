"use client";

import * as React from "react";
import { listObjects, type ListPage } from "@/lib/tauri";
import { useTransfersStore, type Transfer } from "@/store/transfers-store";

export interface ListingState extends ListPage {
  loading: boolean;
  error: string | null;
  pages: number;
}

const initial: ListingState = {
  files: [], folders: [], next_continuation_token: null, pages: 0, loading: true, error: null,
};
type Listings = Record<string, ListingState>;

function withoutBranch(listings: Listings, folder: string) {
  return Object.fromEntries(Object.entries(listings).filter(([key]) => !key.startsWith(folder)));
}

/** The root and expanded folders all use absolute prefixes and independent cursors. */
export function useObjectListings(
  connectionId: string | null,
  bucket: string | null,
  prefix: string,
  isCurrentLocation: () => boolean,
) {
  const active = React.useRef<Listings>({});
  const [view, setView] = React.useState<{ location: () => boolean; rows: Listings }>({
    location: isCurrentLocation, rows: {},
  });
  const publish = React.useCallback((rows: Listings) => {
    active.current = rows;
    setView({ location: isCurrentLocation, rows });
  }, [isCurrentLocation]);

  const load = React.useCallback(async (
    path: string, mode: "initial" | "refresh" | "more" = "refresh",
  ) => {
    if (!connectionId || !bucket || !isCurrentLocation()) return;
    const before = active.current[path] ?? initial;
    const append = mode === "more";
    if (append && (before.loading || !before.next_continuation_token)) return;
    const request = { ...before, loading: true, error: null };
    // A collapse, a refresh or a location switch revokes this exact request,
    // even if the same folder is subsequently reopened.
    if (mode === "initial") active.current = { [path]: request };
    else publish({ ...active.current, [path]: request });
    const current = () => active.current[path] === request && isCurrentLocation();

    // On refresh, rebuild the loaded window with fresh tokens. Never append
    // old page two to a new page one after keys have been added or removed.
    const base = append ? before : initial;
    const folders = new Set(base.folders);
    const files = new Map(base.files.map((file) => [file.key, file]));
    let pages = base.pages;
    let token = base.next_continuation_token;
    let error = null;
    try {
      const count = append ? 1 : Math.max(1, before.pages);
      for (let i = 0; i < count; i++) {
        const page = token
          ? await listObjects(connectionId, bucket, path, token)
          : await listObjects(connectionId, bucket, path);
        if (!current()) return;
        // Folder markers can straddle pages. Keep the latest version of
        // repeated keys and build the arrays only once per refresh.
        for (const folder of page.folders) folders.add(folder);
        for (const file of page.files) files.set(file.key, file);
        pages++;
        token = page.next_continuation_token;
        if (!token) break;
      }
    } catch (cause) {
      if (!current()) return;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    const result: ListingState = {
      folders: [...folders], files: [...files.values()], pages,
      next_continuation_token: token, loading: false, error,
    };
    let next = { ...active.current, [path]: result };
    if (!append) {
      for (const folder of before.folders) {
        if (next[folder] && !folders.has(folder)) next = withoutBranch(next, folder);
      }
    }
    publish(next);
  }, [connectionId, bucket, isCurrentLocation, publish]);

  React.useEffect(() => {
    void load(prefix, "initial");
    return () => { active.current = {}; };
  }, [load, prefix]);

  const refresh = React.useCallback((changedKeys: string[]) => {
    if (!isCurrentLocation()) return;
    const paths = new Set([prefix]);
    for (const key of changedKeys) {
      for (let i = key.indexOf("/", prefix.length); i >= 0; i = key.indexOf("/", i + 1)) {
        const parent = key.slice(0, i + 1);
        if (!active.current[parent]) break;
        paths.add(parent);
      }
    }
    for (const path of paths) void load(path);
  }, [isCurrentLocation, load, prefix]);

  function toggleExpand(folder: string) {
    if (active.current[folder]) publish(withoutBranch(active.current, folder));
    else void load(folder);
  }

  const rows = view.location === isCurrentLocation ? view.rows : {};
  return { listing: rows[prefix] ?? initial, expanded: rows, toggleExpand, load, refresh };
}

/** Include partial mutations on cancellation or failure. A move can affect
 * both sides of the currently displayed tree. */
function changedKeys(transfer: Transfer, connectionId: string, bucket: string) {
  const { kind, params } = transfer;
  if (kind === "download") return [];
  // An in-flight PUT may have committed even if the response was lost.
  // Jobs cancelled before dispatch never emit lastFinished.
  if (kind === "upload" || kind === "delete") {
    if (params.connectionId !== connectionId || params.bucket !== bucket) return [];
    return kind === "upload" ? [params.key] : params.deleteObjects.map(({ key }) => key);
  }
  const destination = params.dstConnectionId === connectionId && params.dstBucket === bucket;
  if (kind === "copy") return destination ? [params.dstKey] : [];
  const source = params.srcConnectionId === connectionId && params.srcBucket === bucket;
  const keys: string[] = [];
  for (const item of params.moveObjects) {
    if (source) keys.push(item.srcKey);
    if (destination) keys.push(item.dstKey);
  }
  return keys;
}

export function useTransferRefresh(
  connectionId: string | null, bucket: string | null, prefix: string,
  refresh: (keys: string[]) => void,
) {
  React.useEffect(() => {
    if (!connectionId || !bucket) return;
    const pending = new Map<string | undefined, Set<string>>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = useTransfersStore.subscribe((state, previous) => {
      const transfer = state.lastFinished;
      if (transfer && transfer !== previous.lastFinished) {
        const keys = pending.get(transfer.batchId) ?? new Set<string>();
        for (const key of changedKeys(transfer, connectionId, bucket)) {
          if (key.startsWith(prefix)) keys.add(key);
        }
        if (keys.size) pending.set(transfer.batchId, keys);
      }
      if (!pending.size || timer !== undefined) return;
      // Coalesce nearby jobs and wait for slow batches, including a queued
      // final job cancelled without ever starting a native transfer.
      timer = setTimeout(() => {
        timer = undefined;
        const running = new Set<string>();
        for (const item of useTransfersStore.getState().items) {
          if (item.batchId && (item.status === "running" || item.status === "queued")) {
            running.add(item.batchId);
          }
        }
        const ready = new Set<string>();
        for (const [batch, keys] of pending) {
          if (batch && running.has(batch)) continue;
          pending.delete(batch);
          for (const key of keys) ready.add(key);
        }
        if (ready.size) refresh([...ready]);
      }, 150);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [connectionId, bucket, prefix, refresh]);
}
