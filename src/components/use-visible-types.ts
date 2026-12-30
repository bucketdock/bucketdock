"use client";

import * as React from "react";
import { headObjectContentTypes, isTauri, type ObjectInfo } from "@/lib/tauri";
import { fileExtension } from "@/lib/mime";
import type { ListingState } from "./use-object-listings";

interface CachedType {
  file: ObjectInfo;
  value: string | null;
}

function sameVersion(a: ObjectInfo, b: ObjectInfo) {
  return a === b || (!!a.etag && a.etag === b.etag &&
    a.last_modified === b.last_modified && a.size === b.size);
}

/** Only request types for rows scrolled into view. Never present an inferred
 * octet-stream as though it were the provider's actual Content-Type. */
export function useVisibleTypes(
  container: React.RefObject<HTMLElement | null>,
  connectionId: string | null,
  bucket: string | null,
  listings: Record<string, ListingState>,
  search: string,
  isCurrentLocation: () => boolean,
) {
  const [cache, setCache] = React.useState(new Map<string, CachedType>());
  const pending = React.useRef(new Map<string, { file: ObjectInfo }>());
  const [scope, setScope] = React.useState(() => isCurrentLocation);
  if (scope !== isCurrentLocation) {
    setScope(() => isCurrentLocation);
    setCache(new Map());
  }
  // Reading the latest cache in the observer avoids scanning the full table
  // again after each visible batch of HEAD requests finishes.
  const cachedFile = React.useEffectEvent((key: string) => cache.get(key)?.file);
  React.useEffect(() => {
    const requests = pending.current;
    return () => requests.clear();
  }, [isCurrentLocation]);
  const invalidate = React.useCallback((keys?: string[]) => {
    if (!keys) {
      pending.current.clear();
      setCache(new Map());
      return;
    }
    for (const key of keys) pending.current.delete(key);
    setCache((before) => {
      const next = new Map(before);
      for (const key of keys) next.delete(key);
      return next;
    });
  }, []);

  React.useEffect(() => {
    if (!isTauri() || !connectionId || !bucket || !container.current ||
        typeof IntersectionObserver === "undefined") return;
    const files = new Map<string, ObjectInfo>();
    for (const listing of Object.values(listings)) {
      for (const file of listing.files) files.set(file.key, file);
    }
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!active || !isCurrentLocation()) return;
      const batch: { file: ObjectInfo }[] = [];
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const key = (entry.target as HTMLElement).dataset.fileKey!;
        const file = files.get(key);
        if (!file) continue;
        const known = pending.current.get(key)?.file ?? cachedFile(key);
        if (known && sameVersion(known, file)) continue;
        const request = { file };
        pending.current.set(key, request);
        batch.push(request);
      }
      if (!batch.length) return;
      void headObjectContentTypes(connectionId, bucket, batch.map(({ file }) => file.key))
        .catch(() => ({} as Record<string, string | null>))
        .then((result) => {
          if (!isCurrentLocation()) return;
          const completed = batch.filter((request) => pending.current.get(request.file.key) === request);
          if (!completed.length) return;
          for (const { file } of completed) pending.current.delete(file.key);
          setCache((before) => {
            const next = new Map(before);
            for (const { file } of completed) {
              const value = Object.hasOwn(result, file.key) ? result[file.key] : null;
              next.set(file.key, { file, value });
            }
            return next;
          });
        });
    });
    for (const row of container.current.querySelectorAll("[data-file-key]")) observer.observe(row);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [container, connectionId, bucket, listings, search, isCurrentLocation]);

  const typeLabel = React.useCallback((file: ObjectInfo) => {
    const cached = cache.get(file.key);
    if (cached?.value && sameVersion(cached.file, file)) return cached.value;
    const ext = fileExtension(file.key);
    return ext ? `.${ext}` : "—";
  }, [cache]);
  return { typeLabel, invalidate };
}
