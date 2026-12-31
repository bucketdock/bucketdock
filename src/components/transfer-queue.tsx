"use client";

import * as React from "react";
import {
  ChevronDown,
  ChevronUp,
  X,
  RotateCw,
  Search,
  Upload,
  Download,
  ArrowRightLeft,
  Trash2,
  CheckCircle2,
  AlertCircle,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import { useTransfersStore, type Transfer } from "@/store/transfers-store";
import { isTauri, type TransferProgressEvent } from "@/lib/tauri";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function KindIcon({ kind }: { kind: Transfer["kind"] }) {
  if (kind === "upload") return <Upload className="w-3.5 h-3.5" />;
  if (kind === "download") return <Download className="w-3.5 h-3.5" />;
  if (kind === "delete") return <Trash2 className="w-3.5 h-3.5 text-red-500" />;
  return <ArrowRightLeft className="w-3.5 h-3.5" />;
}

function StatusIcon({ status }: { status: Transfer["status"] }) {
  if (status === "queued") return null;
  if (status === "done")
    return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />;
  if (status === "failed")
    return <AlertCircle className="w-3.5 h-3.5 text-red-500" />;
  if (status === "cancelled")
    return <X className="w-3.5 h-3.5 text-neutral-400" />;
  return <Loader2 className="w-3.5 h-3.5 text-blue-500 animate-spin" />;
}

async function revealDownload(path: string) {
  try {
    const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
    await revealItemInDir(path);
  } catch {
    toast.error("Could not reveal the download in Finder. Check that the file still exists.");
  }
}

export default function TransferQueue() {
  const items = useTransfersStore((s) => s.items);
  const open = useTransfersStore((s) => s.open);
  const setOpen = useTransfersStore((s) => s.setOpen);
  const applyProgress = useTransfersStore((s) => s.applyProgress);
  const cancelBatch = useTransfersStore((s) => s.cancelBatch);
  const retryFailed = useTransfersStore((s) => s.retryFailed);
  const clearFinished = useTransfersStore((s) => s.clearFinished);

  // Subscribe to progress events from the backend.
  React.useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let mounted = true;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      if (!mounted) return;
      const stop = await listen<TransferProgressEvent>(
        "transfer://progress",
        ({ payload: p }) => applyProgress(p.id, p.loaded, p.total, "running"),
      );
      if (mounted) unlisten = stop;
      else stop();
    })();
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [applyProgress]);

  if (items.length === 0) return null;

  const batches = new Map<string, Transfer[]>();
  let running = 0;
  let queued = 0;
  for (const t of items) {
    if (t.status === "running" || (t.status === "queued" && t.started)) running++;
    else if (t.status === "queued") queued++;
    const key = t.batchId ?? t.id;
    const batch = batches.get(key);
    if (batch) batch.push(t);
    else batches.set(key, [t]);
  }
  const failed = items.filter((i) => i.status === "failed").length;

  return (
    <div className="fixed bottom-3 right-3 z-50 w-[380px] max-w-[calc(100vw-1.5rem)] rounded-xl border border-black/10 dark:border-white/10 bg-white/95 dark:bg-neutral-900/95 backdrop-blur-xl shadow-2xl overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between px-3 py-2 text-sm border-b border-black/8 dark:border-white/8 hover:bg-black/4 dark:hover:bg-white/5 transition-colors"
      >
        <span className="font-medium flex items-center gap-2">
          Transfers
          <span className="text-xs text-neutral-500">
            {running > 0 ? `${running} running` : `${items.length} total`}
            {queued > 0 && <span> · {queued} queued</span>}
            {failed > 0 && (
              <span className="text-red-500"> · {failed} failed</span>
            )}
          </span>
        </span>
        {open ? (
          <ChevronDown className="w-4 h-4" />
        ) : (
          <ChevronUp className="w-4 h-4" />
        )}
      </button>

      {open && (
        <>
          <div className="max-h-[40vh] overflow-y-auto divide-y divide-black/5 dark:divide-white/5">
            {Array.from(batches, ([id, batch]) => {
              const active = batch.some((t) => t.status === "running" || t.status === "queued");
              const hasFailures = batch.some((t) => t.status === "failed");
              const done = batch.filter((t) => t.status === "done").length;
              return (
                <section key={id}>
                  {batch.length > 1 && (
                    <header className="sticky top-0 flex items-center gap-2 bg-neutral-100 dark:bg-neutral-800 px-3 py-1.5 text-xs">
                      <span className="flex-1 tabular-nums">
                        {done} done · {batch.length} total
                      </span>
                      {hasFailures && (
                        <button className="text-blue-500" onClick={() => retryFailed(id)}>Retry failed</button>
                      )}
                      {active && (
                        <button className="text-red-500" onClick={() => cancelBatch(id)}>Cancel batch</button>
                      )}
                    </header>
                  )}
                  {batch.map((t) => <TransferRow key={t.id} t={t} />)}
                </section>
              );
            })}
          </div>
          <div className="flex justify-end px-2 py-1.5 border-t border-black/8 dark:border-white/8">
            <Button variant="ghost" size="sm" onClick={clearFinished}>
              Clear finished
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

const TransferRow = React.memo(function TransferRow({ t }: { t: Transfer }) {
  const { cancel, retry, remove } = useTransfersStore.getState();
  const savedPath = t.kind === "download" && t.status === "done" ? t.savedPath : undefined;
  const name = savedPath?.split("/").pop() ?? t.name;
  const pct =
    t.total > 0
      ? Math.min(100, Math.round((t.loaded / t.total) * 100))
      : 0;
  const showBar = t.status === "running" && t.total > 0;
  // Delete progress is measured in *object count* rather than
  // bytes, so render it as "N items" instead of feeding the
  // value into formatSize (which would print misleading KB/MB).
  const isCounted = t.kind === "delete";
  const totalLabel = isCounted
    ? `${t.total} item${t.total === 1 ? "" : "s"}`
    : formatSize(t.total);
  return (
    <div className="px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <KindIcon kind={t.kind} />
        <span className="flex-1 truncate" title={savedPath ?? t.name}>
          {t.kind === "move" && "Move "}{name}
        </span>
        <StatusIcon status={t.status} />
        {savedPath && (
          <button
            type="button"
            onClick={() => void revealDownload(savedPath)}
            className="p-0.5 rounded hover:bg-black/8 dark:hover:bg-white/8"
            aria-label="Reveal in Finder"
            aria-describedby={`saved-path-${t.id}`}
            title="Reveal in Finder"
          >
            <Search className="w-3.5 h-3.5" />
            <span id={`saved-path-${t.id}`} hidden>{savedPath}</span>
          </button>
        )}
        {(t.status === "running" || t.status === "queued") && (
          <button
            type="button"
            disabled={t.cancelRequested}
            onClick={() => cancel(t.id)}
            className="p-0.5 rounded hover:bg-black/8 dark:hover:bg-white/8"
            aria-label="Cancel"
            title="Cancel"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        {t.status === "failed" && (t.kind !== "move" || t.cleanupId) && t.kind !== "delete" && (
          <button
            type="button"
            onClick={() => retry(t.id)}
            className="p-0.5 rounded hover:bg-black/8 dark:hover:bg-white/8"
            aria-label={t.cleanupId ? "Retry cleanup" : "Retry"}
            title={t.cleanupId ? "Retry cleanup" : "Retry"}
          >
            {t.cleanupId ? "Retry cleanup" : <RotateCw className="w-3.5 h-3.5" />}
          </button>
        )}
        {(t.status === "done" ||
          t.status === "failed" ||
          t.status === "cancelled") && (
          <button
            type="button"
            onClick={() => remove(t.id)}
            className="p-0.5 rounded hover:bg-black/8 dark:hover:bg-white/8 text-neutral-500"
            aria-label="Remove"
            title="Remove"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {isCounted && (t.status === "failed" || t.status === "cancelled") && (
        <div className="pl-5 text-neutral-500">
          {t.loaded} of {t.total} deletions confirmed. Review the remaining objects before retrying.
        </div>
      )}
      {t.subtitle && (
        <div
          className="text-neutral-500 dark:text-neutral-400 truncate pl-5"
          title={t.subtitle}
        >
          {t.subtitle}
        </div>
      )}
      <div className="mt-1 pl-5 flex items-center gap-2 text-neutral-500">
        {t.cancelRequested ? (
          <span>Cancelling…</span>
        ) : t.status === "cancelled" && t.kind === "move" && t.started ? (
          <span>{t.error ?? "Cancelled. Check both locations for completed changes."}</span>
        ) : showBar ? (
          <>
            <div className="flex-1 h-1 rounded-full bg-black/8 dark:bg-white/10 overflow-hidden">
              <div
                className="h-full bg-[#007AFF] transition-[width] duration-150"
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="tabular-nums shrink-0">{pct}%</span>
          </>
        ) : t.status === "failed" ? (
          <span className="text-red-500 wrap-anywhere" title={t.error}>
            {t.error ?? "Failed"}
          </span>
        ) : (
          <span
            className={cn(
              "tabular-nums",
              t.status === "done" &&
                "text-emerald-600 dark:text-emerald-400",
            )}
          >
            {t.status === "running" || (t.status === "queued" && t.started) ? "Starting…" : t.status}
            {t.total > 0 && ` · ${totalLabel}`}
          </span>
        )}
      </div>
    </div>
  );
});
