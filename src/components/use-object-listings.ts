"use client";

import * as React from "react";
import { useTransfersStore, type Transfer } from "@/store/transfers-store";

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
