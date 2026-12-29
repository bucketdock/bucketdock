"use client";

import * as React from "react";
import { toast } from "sonner";
import {
  ChevronRight,
  Folder as FolderIcon,
  FolderPlus,
  Check,
  Loader2,
  Home,
  Search,
} from "lucide-react";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/cn";
import { useAppStore } from "@/store/app-store";
import { useTransfersStore, type MoveBatchItem } from "@/store/transfers-store";
import {
  listBuckets,
  listObjects,
  listKeysUnder,
  createFolder,
  type BucketInfo,
} from "@/lib/tauri";
import { normalizeDstPrefix, selfCopyReason } from "@/lib/copy-targets";

export interface CopyToModalProps {
  open: boolean;
  onClose: () => void;
  /** Source connection */
  srcConnectionId: string;
  srcBucket: string;
  /** Object keys to copy. Folders (keys ending in '/') are expanded recursively. */
  keys: string[];
  mode?: "copy" | "move";
  /** Fired right after the queue has been populated, so the caller can
   *  refresh its view. Move-completion deletes happen asynchronously. */
  onCompleted?: () => void;
}

interface TreeNode {
  prefix: string;
  children: string[] | null;
  loading: boolean;
  error: string | null;
  expanded: boolean;
}

function emptyTree(): Record<string, TreeNode> {
  return {
    "": { prefix: "", children: null, loading: false, error: null, expanded: true },
  };
}

export default function CopyToModal(props: CopyToModalProps) {
  if (!props.open) return null;
  const { srcConnectionId, srcBucket, keys, mode } = props;
  return <CopySession key={JSON.stringify([srcConnectionId, srcBucket, keys, mode])} {...props} />;
}

function CopySession({
  open,
  onClose,
  srcConnectionId,
  srcBucket,
  keys,
  mode = "copy",
  onCompleted,
}: CopyToModalProps) {
  const connections = useAppStore((s) => s.connections);
  const enqueueCopy = useTransfersStore((s) => s.enqueueCopy);
  const enqueueMove = useTransfersStore((s) => s.enqueueMove);
  const srcPrefix = useAppStore((s) => s.prefix);

  const [dstConnId, setDstConnId] = React.useState<string>(srcConnectionId);
  const [dstBuckets, setDstBuckets] = React.useState<BucketInfo[] | null>(null);
  const [dstBucket, setDstBucket] = React.useState("");
  const [selectedPrefix, setSelectedPrefix] = React.useState("");
  const [tree, setTree] = React.useState(emptyTree);
  const generation = React.useRef(0);
  const requests = React.useRef(new Map<string, symbol>());
  const [profiles] = React.useState(connections);
  const profilesCurrent = profiles === connections;
  const [bucketError, setBucketError] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const [loadingBuckets, setLoadingBuckets] = React.useState(true);
  const [expanding, setExpanding] = React.useState(false);
  const [creatingFolder, setCreatingFolder] = React.useState(false);
  const [newFolderName, setNewFolderName] = React.useState("");
  const [showNewFolderInput, setShowNewFolderInput] = React.useState(false);
  // Per-modal-session filter for the destination tree. Filtering applies
  // per-level: a folder is shown when its name matches *or* it has any
  // matched descendant that is currently loaded. The bucket root is
  // always shown so the destination remains pickable even if the query
  // matches nothing.
  const [treeFilter, setTreeFilter] = React.useState("");

  const busy = expanding || creatingFolder;
  const node = tree[selectedPrefix];
  const ready = profilesCurrent && !!dstBucket &&
    !!dstBuckets?.some((b) => b.name === dstBucket) &&
    !!node && node.children !== null && !node.loading && !node.error;

  function close() {
    generation.current++;
    onClose();
  }

  React.useLayoutEffect(() => {
    const invalidate = () => { generation.current++; };
    return invalidate;
  }, []);

  function resetDestination(bucket: string) {
    generation.current++;
    setDstBucket(bucket);
    setTree(emptyTree());
    setTreeFilter("");
    setSelectedPrefix("");
    setNewFolderName("");
    setShowNewFolderInput(false);
  }

  React.useEffect(() => {
    if (!dstConnId || !profilesCurrent) return;
    let cancelled = false;
    listBuckets(dstConnId)
      .then((list) => {
        if (cancelled) return;
        setDstBuckets(list);
        setDstBucket(list.find((b) => b.name === srcBucket)?.name ?? list[0]?.name ?? "");
      })
      .catch((err) => {
        if (cancelled) return;
        setBucketError(true);
        setDstBuckets([]);
        toast.error(`Failed to load buckets: ${String(err)}`);
      })
      .finally(() => {
        if (!cancelled) setLoadingBuckets(false);
      });
    return () => { cancelled = true; };
  }, [dstConnId, srcBucket, attempt, profilesCurrent]);

  const loadChildren = React.useCallback(
    async (prefix: string) => {
      const session = generation.current;
      const request = Symbol();
      requests.current.set(prefix, request);
      const active = () => generation.current === session &&
        requests.current.get(prefix) === request;
      setTree((t) => ({
        ...t,
        [prefix]: {
          prefix,
          children: t[prefix]?.children ?? null,
          loading: true,
          error: null,
          expanded: t[prefix]?.expanded ?? false,
        },
      }));
      try {
        const page = await listObjects(dstConnId, dstBucket, prefix);
        if (!active()) return false;
        setTree((t) => ({
          ...t,
          [prefix]: { ...t[prefix], children: page.folders, loading: false, error: null },
        }));
        return true;
      } catch (err) {
        if (!active()) return false;
        const error = err instanceof Error ? err.message : String(err);
        setTree((t) => ({
          ...t,
          [prefix]: { ...t[prefix], loading: false, error },
        }));
        return false;
      }
    },
    [dstConnId, dstBucket],
  );

  React.useEffect(() => {
    if (!dstBucket || !profilesCurrent) return;
    void loadChildren("");
  }, [dstBucket, loadChildren, profilesCurrent]);

  function selectDestination(prefix: string) {
    if (busy) return;
    setSelectedPrefix(prefix);
    setShowNewFolderInput(false);
    if (!tree[prefix]?.children && !tree[prefix]?.loading) void loadChildren(prefix);
  }

  function toggleExpand(prefix: string) {
    if (busy) return;
    const node = tree[prefix];
    const isExpanded = node?.expanded ?? false;
    if (!isExpanded && (node?.children == null || node?.error)) {
      void loadChildren(prefix);
    }
    setTree((t) => {
      const n = t[prefix] ?? {
        prefix,
        children: null,
        loading: false,
        error: null,
        expanded: false,
      };
      return { ...t, [prefix]: { ...n, expanded: !isExpanded } };
    });
  }

  async function handleCreateFolder() {
    if (busy || !ready || profiles !== useAppStore.getState().connections) return;
    const session = generation.current;
    const name = newFolderName.trim().replace(/^\/+|\/+$/g, "");
    if (!name) {
      setShowNewFolderInput(false);
      return;
    }
    setCreatingFolder(true);
    const parent = selectedPrefix; // create under current selection
    const fullPrefix = parent + name + "/";
    try {
      await createFolder(dstConnId, dstBucket, fullPrefix);
      if (session !== generation.current) return;
      toast.success(`Created "${name}"`);
      setShowNewFolderInput(false);
      setNewFolderName("");

      // Refresh the parent listing so the new folder appears, expand the
      // parent, and select the freshly-created folder. Mirrors the
      // expectation: "I created it because I want to put my files there."
      if (!(await loadChildren(parent)) || session !== generation.current) return;
      setTree((t) => ({ ...t, [parent]: { ...t[parent], expanded: true } }));
      setSelectedPrefix(fullPrefix);
      await loadChildren(fullPrefix);
    } catch (err) {
      toast.error(
        `Failed to create folder: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setCreatingFolder(false);
    }
  }

  function blockingReason(): string | null {
    return selfCopyReason({
      srcConnectionId,
      srcBucket,
      srcPrefix,
      selectedKeys: keys,
      dstConnectionId: dstConnId,
      dstBucket,
      dstPrefixRaw: selectedPrefix,
    });
  }

  async function handleConfirm() {
    if (!ready || busy || !dstConnId || !dstBucket) {
      toast.error("Pick a destination bucket.");
      return;
    }
    const session = generation.current;
    const reason = blockingReason();
    if (reason) {
      toast.error(reason);
      return;
    }
    const dstPrefix = normalizeDstPrefix(selectedPrefix);

    const fileKeys = keys.filter((k) => !k.endsWith("/"));
    const folderKeys = keys.filter((k) => k.endsWith("/"));

    setExpanding(true);
    let queued = 0;
    try {
      if (mode === "move") {
        const items: MoveBatchItem[] = [];
        for (const key of fileKeys) {
          const name = key.split("/").filter(Boolean).pop() ?? key;
          const dstKey = dstPrefix + name;
          if (
            dstConnId === srcConnectionId &&
            dstBucket === srcBucket &&
            dstKey === key
          ) {
            continue;
          }
          items.push({
            kind: "file",
            srcKey: key,
            dstConnectionId: dstConnId,
            dstBucket,
            dstKey,
            name,
            subtitle: `${srcBucket}/${key}  →  ${dstBucket}/${dstKey}`,
          });
          queued++;
        }
        for (const folderKey of folderKeys) {
          const objects = await listKeysUnder(
            srcConnectionId,
            srcBucket,
            folderKey,
          );
          if (session !== generation.current) return;
          const folderName =
            folderKey.replace(/\/$/, "").split("/").pop() ?? "folder";
          const files: Extract<MoveBatchItem, { kind: "folder" }>["files"] = [];
          for (const obj of objects) {
            if (obj.key.endsWith("/")) continue;
            const rel = obj.key.slice(folderKey.length);
            if (!rel) continue;
            const dstKey = `${dstPrefix}${folderName}/${rel}`;
            if (
              dstConnId === srcConnectionId &&
              dstBucket === srcBucket &&
              dstKey === obj.key
            )
              continue;
            const name = rel.split("/").pop() ?? rel;
            files.push({
              srcKey: obj.key,
              dstConnectionId: dstConnId,
              dstBucket,
              dstKey,
              name,
              subtitle: `${srcBucket}/${obj.key}  →  ${dstBucket}/${dstKey}`,
            });
            queued++;
          }
          items.push({ kind: "folder", srcFolderKey: folderKey, files });
        }
        if (items.length > 0) {
          enqueueMove({ srcConnectionId, srcBucket, items });
        }
      } else {
        for (const key of fileKeys) {
          const name = key.split("/").filter(Boolean).pop() ?? key;
          const dstKey = dstPrefix + name;
          if (
            dstConnId === srcConnectionId &&
            dstBucket === srcBucket &&
            dstKey === key
          ) {
            continue;
          }
          enqueueCopy({
            srcConnectionId,
            srcBucket,
            srcKey: key,
            dstConnectionId: dstConnId,
            dstBucket,
            dstKey,
            name,
            subtitle: `${srcBucket}/${key}  →  ${dstBucket}/${dstKey}`,
          });
          queued++;
        }
        for (const folderKey of folderKeys) {
          const objects = await listKeysUnder(
            srcConnectionId,
            srcBucket,
            folderKey,
          );
          if (session !== generation.current) return;
          const folderName =
            folderKey.replace(/\/$/, "").split("/").pop() ?? "folder";
          for (const obj of objects) {
            if (obj.key.endsWith("/")) continue;
            const rel = obj.key.slice(folderKey.length);
            if (!rel) continue;
            const dstKey = `${dstPrefix}${folderName}/${rel}`;
            if (
              dstConnId === srcConnectionId &&
              dstBucket === srcBucket &&
              dstKey === obj.key
            )
              continue;
            const name = rel.split("/").pop() ?? rel;
            enqueueCopy({
              srcConnectionId,
              srcBucket,
              srcKey: obj.key,
              dstConnectionId: dstConnId,
              dstBucket,
              dstKey,
              name,
              subtitle: `${srcBucket}/${obj.key}  →  ${dstBucket}/${dstKey}`,
            });
            queued++;
          }
        }
      }
    } catch (err) {
      toast.error(
        `Failed to expand folder: ${err instanceof Error ? err.message : String(err)}`,
      );
      setExpanding(false);
      return;
    }
    setExpanding(false);
    if (queued === 0) {
      toast.error(
        "Nothing to transfer — every item in the selection already exists at that destination.",
      );
      return;
    }
    if (mode === "move") {
      toast.success(
        `Queued ${queued} move transfer${queued === 1 ? "" : "s"} — sources will be removed once each copy completes.`,
      );
    } else {
      toast.success(`Queued ${queued} copy transfer${queued === 1 ? "" : "s"}`);
    }
    onCompleted?.();
    onClose();
  }

  const fileCount = keys.filter((k) => !k.endsWith("/")).length;
  const folderCount = keys.length - fileCount;
  const destinationLabel = selectedPrefix
    ? `${dstBucket}/${selectedPrefix}`
    : `${dstBucket}/`;

  function renderNode(prefix: string, depth: number): React.ReactNode {
    const node = tree[prefix];
    const isSelected = selectedPrefix === prefix;
    const isExpanded = !!node?.expanded;
    const isRoot = prefix === "";
    const label = isRoot
      ? dstBucket || "bucket"
      : (prefix.replace(/\/$/, "").split("/").pop() ?? prefix);

    const rows: React.ReactNode[] = [];
    rows.push(
      <li key={`row-${prefix || "__root__"}`}>
        <div
          className={cn(
            "group flex items-center gap-1 px-2 py-1 text-[13px] cursor-pointer rounded-md mx-1",
            isSelected
              ? "bg-[#007AFF]/15 text-[#007AFF]"
              : "hover:bg-black/5 dark:hover:bg-white/5",
          )}
          style={{ paddingLeft: `${depth * 16 + 6}px` }}
          onClick={() => selectDestination(prefix)}
          aria-selected={isSelected}
          data-testid={`copy-tree-row-${prefix || "__root__"}`}
        >
          {/* Disclosure triangle. The bucket-root row also gets one so
              the user can collapse the whole tree if the bucket has many
              top-level folders. */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleExpand(prefix);
            }}
            className={cn(
              "p-0.5 rounded hover:bg-black/8 dark:hover:bg-white/8 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-transform shrink-0",
              isExpanded && "rotate-90",
            )}
            aria-label={isExpanded ? `Collapse ${label}` : `Expand ${label}`}
            aria-expanded={isExpanded}
            data-testid={`copy-tree-disclosure-${prefix || "__root__"}`}
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
          {isRoot ? (
            <Home className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
          ) : (
            <FolderIcon className="w-3.5 h-3.5 text-yellow-500 shrink-0" />
          )}
          <span className="truncate">{label}</span>
          {isSelected && (
            <Check className="w-3.5 h-3.5 ml-auto text-[#007AFF] shrink-0" />
          )}
        </div>
      </li>,
    );

    if (isExpanded && node) {
      if (
        node.loading &&
        (node.children == null || node.children.length === 0)
      ) {
        rows.push(
          <li key={`load-${prefix}`}>
            <div
              className="flex items-center gap-2 px-2 py-1 text-xs text-neutral-500"
              style={{ paddingLeft: `${(depth + 1) * 16 + 6}px` }}
            >
              <Loader2 className="w-3 h-3 animate-spin" /> Loading…
            </div>
          </li>,
        );
      } else if (node.error) {
        rows.push(
          <li key={`err-${prefix}`}>
            <div
              className="px-2 py-1 text-xs text-red-500"
              style={{ paddingLeft: `${(depth + 1) * 16 + 6}px` }}
            >
              {node.error} <button type="button" onClick={() => void loadChildren(prefix)}>Retry</button>
            </div>
          </li>,
        );
      } else if (node.children && node.children.length === 0) {
        rows.push(
          <li key={`empty-${prefix}`}>
            <div
              className="px-2 py-1 text-xs text-neutral-400 italic"
              style={{ paddingLeft: `${(depth + 1) * 16 + 6}px` }}
            >
              No subfolders
            </div>
          </li>,
        );
      } else if (node.children) {
        // Filter child folders by the destination-tree search query. We
        // match on loaded descendants too (without fetching more nodes), so
        // typing a deep subfolder name still keeps its parent path visible.
        const q = treeFilter.trim().toLowerCase();
        const nodeHasMatch = (folderPrefix: string): boolean => {
          const name =
            folderPrefix.replace(/\/$/, "").split("/").pop()?.toLowerCase() ??
            "";
          if (!q || name.includes(q)) return true;
          const n = tree[folderPrefix];
          if (!n || n.loading || n.error || !n.children) return false;
          return n.children.some((childPrefix) => nodeHasMatch(childPrefix));
        };
        const matchedChildren = node.children.filter((child) => {
          if (!q) return true;
          return nodeHasMatch(child);
        });
        if (matchedChildren.length === 0 && q) {
          rows.push(
            <li key={`nomatch-${prefix}`}>
              <div
                className="px-2 py-1 text-xs text-neutral-400 italic"
                style={{ paddingLeft: `${(depth + 1) * 16 + 6}px` }}
              >
                No folders match “{treeFilter}”
              </div>
            </li>,
          );
        }
        for (const child of matchedChildren) {
          rows.push(renderNode(child, depth + 1));
        }
      }

      // Inline "New folder" input under the selected destination row.
      if (showNewFolderInput && isSelected) {
        rows.push(
          <li key={`new-${prefix}`}>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreateFolder();
              }}
              className="flex items-center gap-2 px-2 py-1"
              style={{ paddingLeft: `${(depth + 1) * 16 + 6}px` }}
            >
              <FolderIcon className="w-3.5 h-3.5 text-yellow-500 shrink-0" />
              <Input
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="New folder name"
                className="h-6 text-xs px-2"
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setShowNewFolderInput(false);
                    setNewFolderName("");
                  }
                }}
                data-testid="copy-new-folder-input"
              />
              <Button
                type="submit"
                size="sm"
                disabled={creatingFolder || !newFolderName.trim()}
              >
                Create
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowNewFolderInput(false);
                  setNewFolderName("");
                }}
              >
                Cancel
              </Button>
            </form>
          </li>,
        );
      }
    }

    return rows;
  }

  const verb = mode === "move" ? "Move" : "Copy";

  return (
    <Modal
      open={open}
      onClose={close}
      title={`${verb} ${keys.length} item${keys.length !== 1 ? "s" : ""} to…`}
      className="max-w-lg"
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          {fileCount} file{fileCount === 1 ? "" : "s"}
          {folderCount > 0 && (
            <>
              {", "}
              {folderCount} folder{folderCount === 1 ? "" : "s"} (contents
              expanded)
            </>
          )}
        </p>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>Connection</Label>
            <Select
              value={dstConnId}
              disabled={busy || !profilesCurrent}
              onChange={(e) => {
                resetDestination("");
                setDstBuckets(null);
                setBucketError(false);
                setLoadingBuckets(true);
                setDstConnId(e.target.value);
              }}
            >
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label>Bucket</Label>
            <Select
              value={dstBucket}
              onChange={(e) => resetDestination(e.target.value)}
              disabled={busy || !profilesCurrent || loadingBuckets || !dstBuckets?.length}
            >
              {loadingBuckets && <option>Loading…</option>}
              {!loadingBuckets && dstBuckets?.length === 0 && (
                <option value="">No buckets</option>
              )}
              {dstBuckets?.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
            </Select>
          </div>
        </div>

        {/* Tree picker — click ▶︎ to expand a folder, click the row body to
            choose it as the destination. The selected row gets the macOS
            accent tint and a check on the right. */}
        <div className="rounded-md border border-black/10 dark:border-white/10 bg-white/60 dark:bg-neutral-900/60 overflow-hidden">
          <div className="grid grid-cols-[auto_1fr_auto] items-center px-2.5 py-1.5 border-b border-black/8 dark:border-white/8 gap-2">
            <span className="text-[11px] uppercase tracking-wider text-neutral-500 dark:text-neutral-400 shrink-0">
              Destination
            </span>
            <div className="min-w-0 flex justify-center">
              <div className="relative w-40 max-w-[45vw] shrink-0">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-neutral-400 pointer-events-none" />
                <Input
                  value={treeFilter}
                  onChange={(e) => setTreeFilter(e.target.value)}
                  placeholder="Filter…"
                  className="pl-8 h-8 text-[13px]"
                  aria-label="Filter destination folders"
                  data-testid="copy-tree-filter"
                />
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setShowNewFolderInput(true);
                // Ensure the parent has a tree entry, is expanded, and its
                // children are loaded so the inline input renders under it.
                setTree((t) => {
                  const p = t[selectedPrefix];
                  return {
                    ...t,
                    [selectedPrefix]: p
                      ? { ...p, expanded: true }
                      : {
                          prefix: selectedPrefix,
                          children: null,
                          loading: false,
                          error: null,
                          expanded: true,
                        },
                  };
                });
                if (
                  !tree[selectedPrefix] ||
                  (tree[selectedPrefix].children == null &&
                    !tree[selectedPrefix].loading)
                ) {
                  void loadChildren(selectedPrefix);
                }
              }}
              disabled={!ready || busy}
              data-testid="copy-create-folder-button"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              New Folder
            </Button>
          </div>
          <ul
            className="h-56 min-h-40 max-h-[55vh] resize-y overflow-auto py-1 pane-scroll"
            aria-label="Destination folder tree"
          >
            {!profilesCurrent ? (
              <li className="p-3 text-xs">Connections changed. Reopen this dialog to continue.</li>
            ) : bucketError ? (
              <li className="p-3 text-xs">
                Could not load buckets.{" "}
                <button type="button" onClick={() => {
                  setBucketError(false);
                  setLoadingBuckets(true);
                  setAttempt((n) => n + 1);
                }}>Retry</button>
              </li>
            ) : dstBucket ? renderNode("", 0) : null}
          </ul>
        </div>

        <div className="flex items-center gap-2 px-1 text-xs text-neutral-600 dark:text-neutral-400">
          <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
          <span className="truncate">
            {verb === "Move" ? "Moving to" : "Copying to"}:{" "}
            <span
              className="font-mono text-neutral-900 dark:text-neutral-100"
              data-testid="copy-destination"
            >
              {dstBucket ? destinationLabel : "Choose a bucket"}
            </span>
          </span>
        </div>

        <div className="flex justify-end gap-2 mt-2">
          <Button variant="secondary" onClick={close}>Cancel</Button>
            <Button
              onClick={() => handleConfirm()}
              disabled={keys.length === 0 || !ready || busy}
              data-testid="copy-confirm-button"
            >
              {expanding ? "Checking…" : verb}
            </Button>
        </div>
      </div>
    </Modal>
  );
}
