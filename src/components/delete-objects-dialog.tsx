"use client";

import * as React from "react";
import { listKeysUnder, type Connection, type ObjectInfo } from "@/lib/tauri";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";

const PAGE_SIZE = 100;
type Target = Pick<ObjectInfo, "key" | "size">;

interface Props {
  connection: Connection;
  bucket: string;
  selected: Target[];
  onClose: () => void;
  onConfirm: (keys: string[]) => void;
}

export function DeleteObjectsDialog({ connection, bucket, selected, onClose, onConfirm }: Props) {
  const recursive = selected.some(({ key }) => key.endsWith("/"));
  const [objects, setObjects] = React.useState<Target[] | null>(recursive ? null : selected);
  const [error, setError] = React.useState<string | null>(null);
  const [page, setPage] = React.useState(0);

  React.useEffect(() => {
    if (!recursive) return;
    let active = true;
    async function enumerate() {
      // Snapshot the keys once. Passing prefixes to the queue would re-list
      // them after confirmation, picking up objects the user never reviewed.
      const targets = new Map<string, Target>();
      for (const item of selected) {
        if (!item.key.endsWith("/")) {
          targets.set(item.key, item);
          continue;
        }
        const children = await listKeysUnder(connection.id, bucket, item.key);
        if (!active) return;
        for (const child of children) {
          if (!child.key.startsWith(item.key)) {
            throw new Error("The listing returned an object outside the selected folder.");
          }
          targets.set(child.key, child);
        }
      }
      setObjects([...targets.values()]);
    }
    enumerate().catch((err) => {
      if (active) setError(err instanceof Error ? err.message : String(err));
    });
    return () => { active = false; };
  }, [connection, bucket, selected, recursive]);

  const count = objects?.length ?? 0;
  const bytes = React.useMemo(
    () => objects?.reduce((sum, item) => sum + item.size, 0) ?? 0,
    [objects],
  );
  const start = page * PAGE_SIZE;
  return (
    <Modal open onClose={onClose} title={count ? `Delete ${count} object${count === 1 ? "" : "s"}?` : "Review deletion"}>
      <div className="space-y-3 text-sm">
        <p className="max-h-14 overflow-auto break-all">
          {connection.name} · <span className="font-mono">{bucket}</span>
        </p>
        {error !== null ? (
          <p role="alert" className="max-h-36 overflow-auto break-all text-red-500">
            Could not list all selected objects. {error}
          </p>
        ) : !objects ? (
          <p role="status">Listing all objects in selected folders…</p>
        ) : count === 0 ? (
          <p role="status">No objects found. Refresh the listing and try again.</p>
        ) : (
          <>
            <p>
              {bytes.toLocaleString()} {bytes === 1 ? "byte" : "bytes"}
              {recursive && " including folder contents and markers"}. BucketDock cannot undo this action.
            </p>
            <ul className="max-h-[32vh] overflow-y-auto rounded-md border border-black/10 dark:border-white/10 text-xs" key={page}>
              {objects.slice(start, start + PAGE_SIZE).map(({ key }) => (
                <li key={key} className="px-2.5 py-1 border-b last:border-b-0 border-black/5 dark:border-white/5 font-mono whitespace-pre-wrap break-all">
                  {key}
                </li>
              ))}
            </ul>
            {count > PAGE_SIZE && (
              <div className="flex items-center justify-between text-xs">
                <Button size="sm" variant="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
                {start + 1}–{Math.min(start + PAGE_SIZE, count)} of {count}
                <Button size="sm" variant="ghost" disabled={start + PAGE_SIZE >= count} onClick={() => setPage(page + 1)}>Next</Button>
              </div>
            )}
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button autoFocus variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            variant="destructive"
            disabled={!count}
            onClick={() => { if (objects?.length) onConfirm(objects.map(({ key }) => key)); }}
          >
            Delete
          </Button>
        </div>
      </div>
    </Modal>
  );
}
