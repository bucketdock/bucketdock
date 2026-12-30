"use client";

import * as React from "react";
import { getObjectMetadata, listKeysUnder, type Connection, type ObjectInfo, type ReviewedObject } from "@/lib/tauri";
import { usableEtag } from "@/lib/transfer-plan";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";

const PAGE_SIZE = 100;
type Target = Pick<ObjectInfo, "key" | "size" | "etag">;

interface Props {
  connection: Connection;
  bucket: string;
  selected: Target[];
  onClose: () => void;
  onConfirm: (objects: ReviewedObject[]) => void;
}

export function DeleteObjectsDialog({ connection, bucket, selected, onClose, onConfirm }: Props) {
  const recursive = selected.some(({ key }) => key.endsWith("/"));
  const needsListing = recursive || selected.some(({ etag }) => !usableEtag(etag));
  const [objects, setObjects] = React.useState<Target[] | null>(needsListing ? null : selected);
  const [error, setError] = React.useState<string | null>(null);
  const [page, setPage] = React.useState(0);

  React.useEffect(() => {
    if (!needsListing) return;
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
      // Some providers omit the ETag in listings. Resolve it before review,
      // never after the user has confirmed a different set of objects.
      for (const [key, object] of targets) {
        if (usableEtag(object.etag)) continue;
        const { etag, size } = await getObjectMetadata(connection.id, bucket, key);
        if (!active) return;
        if (!usableEtag(etag)) throw new Error(`Cannot verify “${key}”.`);
        targets.set(key, { key, size, etag });
      }
      setObjects([...targets.values()]);
    }
    enumerate().catch((err) => {
      if (active) setError(err instanceof Error ? err.message : String(err));
    });
    return () => { active = false; };
  }, [connection, bucket, selected, needsListing]);

  const count = objects?.length ?? 0;
  const bytes = React.useMemo(
    () => objects?.reduce((sum, item) => sum + item.size, 0) ?? 0,
    [objects],
  );
  const start = page * PAGE_SIZE;
  return (
    <Modal
      open
      onClose={onClose}
      title={count ? `Delete ${count} object${count === 1 ? "" : "s"}?` : "Review deletion"}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            variant="destructive"
            disabled={!count}
            onClick={() => { if (objects?.length) onConfirm(objects.map(({ key, etag }) => ({ key, etag }))); }}
          >
            Delete
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="max-h-14 overflow-auto break-all">
          {connection.name} · <span className="font-mono">{bucket}</span>
        </p>
        {error !== null ? (
          <p role="alert" className="max-h-36 overflow-auto break-all text-red-500">
            Could not list all selected objects. {error}
          </p>
        ) : !objects ? (
          <p role="status">Reviewing selected objects…</p>
        ) : count === 0 ? (
          <p role="status">No objects found. Refresh the listing and try again.</p>
        ) : (
          <>
            <p>
              {bytes.toLocaleString()} {bytes === 1 ? "byte" : "bytes"}
              {recursive && " including folder contents and markers"}. BucketDock cannot undo this action.
            </p>
            <ul tabIndex={0} aria-label="Objects to delete" className="max-h-[32vh] overflow-y-auto rounded-md border border-black/10 dark:border-white/10 text-xs" key={page}>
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
      </div>
    </Modal>
  );
}
