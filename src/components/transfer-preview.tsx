"use client";

import * as React from "react";
import { ArrowRight, ChevronLeft } from "lucide-react";
import type { TransferGroup } from "@/lib/transfer-plan";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";

const PAGE_SIZE = 100;
type Location = { connection: string; bucket: string };

interface Props {
  mode: "copy" | "move";
  source: Location;
  destination: Location;
  original: TransferGroup[];
  resolved: TransferGroup[];
  changedSources?: ReadonlySet<string>;
  checking: boolean;
  onBack: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}

export function TransferPreview({
  mode, source, destination, original, resolved, changedSources, checking, onBack, onCancel, onConfirm,
}: Props) {
  const [page, setPage] = React.useState(0);
  const start = page * PAGE_SIZE;
  const verb = mode === "move" ? "Move" : "Copy";

  // Count skipped folders and their contents, but only build rows for this page.
  const { rows, count, total } = React.useMemo(() => {
    const planned = new Map(resolved.map((group) => [group.source, group]));
    // Surface late changes on page one without reordering the transfer itself.
    const groups = changedSources?.size ? [
      ...original.filter((group) => changedSources.has(group.source)),
      ...original.filter((group) => !changedSources.has(group.source)),
    ] : original;
    const rows = [];
    let total = 0;
    let count = 0;
    for (const group of groups) {
      const plan = planned.get(group.source);
      const objects = (plan ?? group).objects;
      const renamed = plan && plan.target !== group.target;
      const status = changedSources?.has(group.source) ? "Updated" : renamed ? "Renamed" : null;
      const first = Math.max(0, start - total);
      for (let i = first; i < objects.length && rows.length < PAGE_SIZE; i++) {
        const { srcKey, dstKey } = objects[i];
        rows.push({ srcKey, dstKey: plan ? dstKey : null, status });
      }
      total += objects.length;
      if (plan) count += objects.length;
    }
    return { rows, count, total };
  }, [original, resolved, changedSources, start]);
  const label = `${count.toLocaleString()} object${count === 1 ? "" : "s"}`;

  return (
    <Modal
      open
      title={`Review ${mode}`}
      className="max-w-2xl"
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" className="mr-auto" disabled={checking} onClick={onBack}>
            <ChevronLeft className="size-4" /> Back
          </Button>
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button disabled={checking || !count} onClick={onConfirm}>
            {checking ? "Checking…" : `${verb} ${label}`}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {!!changedSources?.size && (
          <p role="alert" className="rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
            A destination was taken. Review the updated paths before continuing.
          </p>
        )}
        <p className="text-sm font-medium">
          {label} to {mode} · {(total - count).toLocaleString()} skipped
        </p>
        <div key={page} tabIndex={0} role="region" aria-label="Transfer paths"
          className="max-h-[42vh] overflow-auto rounded-lg border border-black/10 dark:border-white/10">
          <table className="w-full table-fixed text-left text-xs">
            <thead className="sticky top-0 bg-neutral-100 dark:bg-neutral-800">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium wrap-anywhere">Source · {source.connection}</th>
                <th aria-hidden="true" className="w-4" />
                <th scope="col" className="px-3 py-2 font-medium wrap-anywhere">Destination · {destination.connection}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ srcKey, dstKey, status }) => (
                <tr key={srcKey} className="border-t border-black/5 dark:border-white/10 align-top">
                  <td className="px-3 py-2 font-mono whitespace-pre-wrap wrap-anywhere">{source.bucket}/{srcKey}</td>
                  <td className="py-2 text-neutral-400">{dstKey && <ArrowRight className="size-3.5" />}</td>
                  <td className="px-3 py-2">
                    {dstKey ? (
                      <>
                        <div className="font-mono whitespace-pre-wrap wrap-anywhere">{destination.bucket}/{dstKey}</div>
                        {status && <span className="text-blue-600 dark:text-blue-400">{status}</span>}
                      </>
                    ) : <span className="text-neutral-500 dark:text-neutral-400">Skipped</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {total > PAGE_SIZE && (
          <div className="flex items-center justify-between text-xs">
            <Button size="sm" variant="ghost" disabled={!page} onClick={() => setPage(page - 1)}>Previous</Button>
            <span aria-live="polite">{start + 1} to {start + rows.length} of {total}</span>
            <Button size="sm" variant="ghost" disabled={start + rows.length >= total} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        )}
        <p className="text-xs text-neutral-600 dark:text-neutral-400">
          {!count ? "All objects are skipped. Go back to choose Keep both."
            : mode === "move" ? "Originals are deleted only after all copies are verified. Skipped objects stay at the source."
            : "Originals stay at the source."}
        </p>
      </div>
    </Modal>
  );
}
