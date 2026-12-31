"use client";

import * as React from "react";
import { FolderSearch, Loader2, X } from "lucide-react";
import { searchObjects, type ObjectInfo } from "@/lib/tauri";
import { Button } from "./ui/button";
import { EmptyState } from "./ui/empty-state";

// Bound both LIST requests for rare matches and rendered rows for common ones.
const PAGES_PER_BATCH = 10;
const MATCHES_PER_BATCH = 1000;

interface SearchState {
  query: string;
  files: ObjectInfo[];
  scanned: number;
  cursors: string[];
  status: "ready" | "running" | "more" | "cancelled" | "complete" | "error" | "changed";
  error?: string;
}

function emptySearch(query: string): SearchState {
  return { query, files: [], scanned: 0, cursors: [], status: "ready" };
}

export function useBucketSearch(
  connectionId: string | null,
  bucket: string | null,
  prefix: string,
  isCurrentLocation: () => boolean,
) {
  const [state, setState] = React.useState<SearchState | null>(null);
  const active = React.useRef<{ lowerQuery: string; stopped: boolean } | null>(null);

  React.useEffect(() => () => { active.current = null; }, [isCurrentLocation]);

  function edit(query: string) {
    active.current = null;
    setState(emptySearch(query));
  }

  function cancel() {
    // A LIST already sent may finish. Ignore it and resume at the last confirmed cursor.
    if (active.current) active.current.stopped = true;
    setState((previous) => previous && { ...previous, status: "cancelled" });
  }

  function close() {
    active.current = null;
    setState(null);
  }

  // Keep the subscription stable while the query changes. Only matching paths
  // and folder renames can affect a search, even if a page is still pending.
  const invalidate = React.useCallback((keys: string[]) => {
    const request = active.current;
    if (!request) return;
    const affected = keys.some((key) => key.startsWith(prefix) && (
      key.endsWith("/") || key.slice(prefix.length).toLowerCase().includes(request.lowerQuery)
    ));
    if (!affected) return;
    request.stopped = true;
    setState((previous) => {
      if (!previous || previous.status === "ready") return previous;
      // A folder rename reports only its source and destination prefixes.
      const changed = new Set(keys);
      const folders = keys.filter((key) => key.endsWith("/"));
      const files = previous.files.filter(({ key }) =>
        !changed.has(key) && !folders.some((folder) => key.startsWith(folder)),
      );
      return { ...previous, files, status: "changed" };
    });
  }, [prefix]);

  async function scan(start: SearchState) {
    if (!connectionId || !bucket || !isCurrentLocation()) return;
    const { query } = start;
    const term = query.trim();
    const request = { lowerQuery: term.toLowerCase(), stopped: false };
    active.current = request;
    const current = () => active.current === request && !request.stopped && isCurrentLocation();
    const matches = new Map(start.files.map((file) => [file.key, file]));
    let files = start.files;
    let cursors = start.cursors;
    let scanned = start.scanned;
    setState({ ...start, status: "running" });
    try {
      for (let page = 1; page <= PAGES_PER_BATCH; page++) {
        const result = await searchObjects(connectionId, bucket, prefix, term, cursors.at(-1) ?? null);
        if (!current()) return;
        const token = result.next_continuation_token;
        if (token && cursors.includes(token)) {
          throw new Error("Repeated search cursor returned by the provider.");
        }
        if (token) cursors = [...cursors, token];
        // Keep the table and visible-type observer stable on empty pages.
        if (result.files.length) {
          for (const file of result.files) matches.set(file.key, file);
          files = [...matches.values()];
        }
        scanned += result.scanned;
        const pause = page === PAGES_PER_BATCH || files.length - start.files.length >= MATCHES_PER_BATCH;
        const status = !token ? "complete" : pause ? "more" : "running";
        setState({ query, scanned, files, cursors, status });
        if (status !== "running") return;
      }
    } catch (error) {
      if (!current()) return;
      const message = error instanceof Error ? error.message : String(error);
      setState((previous) => previous && { ...previous, status: "error", error: message });
    }
  }

  function start(query: string) {
    if (!query.trim()) return edit(query);
    void scan(emptySearch(query));
  }

  return {
    state, edit, start, close, cancel, invalidate,
    resume: () => state && scan(state),
    // Reset visible rows during render. The location effect revokes the request.
    resetForNavigation: () => setState(null),
  };
}

const emptyMessages = {
  ready: {
    title: "Search by file name or path",
    description: "Enter a search term and press Return. Search skips file contents.",
  },
  running: { title: "Searching…" },
  more: { title: "No matches yet", description: "Choose Search more to keep scanning this folder." },
  cancelled: { title: "Search stopped" },
  complete: { title: "No matching files", description: "Try a different name or path." },
  error: { title: "Couldn’t finish the search" },
  changed: { title: "Search results out of date" },
};

export function SearchEmptyState({ status }: { status: SearchState["status"] }) {
  return (
    <div className="flex h-full items-center justify-center">
      <EmptyState
        icon={<FolderSearch className="size-8 text-neutral-400" />}
        {...emptyMessages[status]}
      />
    </div>
  );
}

const actionLabels: Partial<Record<SearchState["status"], string>> = {
  running: "Cancel",
  more: "Search more",
  cancelled: "Resume",
  error: "Retry",
};

export function SearchStatus({ scope, search, onAction, onClose }: {
  scope: string;
  search: SearchState;
  onAction: () => void;
  onClose: () => void;
}) {
  const { status, files, scanned } = search;
  const action = actionLabels[status];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5 border-b border-black/8 dark:border-white/8 bg-blue-50/60 dark:bg-blue-950/20 text-xs">
      <div className="flex flex-1 items-center gap-1.5 min-w-56">
        <FolderSearch className="size-4 shrink-0 text-blue-500" />
        <span className="truncate font-medium" title={scope}>{scope}</span>
        <span className="shrink-0 text-neutral-500">including subfolders</span>
      </div>
      <div className="ml-auto flex items-center gap-2">
        <span role="status" className="flex items-center gap-1.5 text-neutral-600 dark:text-neutral-300">
          {status === "running" && <Loader2 className="size-3 animate-spin" />}
          {status === "cancelled" && "Stopped · "}
          {status === "complete" && "Complete · "}
          {status !== "ready" && `${files.length.toLocaleString()} ${files.length === 1 ? "match" : "matches"} · ${scanned.toLocaleString()} scanned`}
        </span>
        {action && <Button variant="secondary" size="sm" onClick={onAction}>{action}</Button>}
        <Button variant="ghost" size="icon" className="size-6 shrink-0" aria-label="Close search" title="Close search (Esc)" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>
      {status === "error" && <span role="alert" className="w-full max-h-20 overflow-auto break-all text-red-500">{search.error}</span>}
      {status === "changed" && <span role="status" className="w-full">Files changed. Search again to refresh results.</span>}
    </div>
  );
}
