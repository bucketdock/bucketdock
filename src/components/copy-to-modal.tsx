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
import { useTransfersStore } from "@/store/transfers-store";
import {
  listBuckets,
  listObjects,
  existingObjects,
  createFolder,
  type BucketInfo,
  type ObjectTransfer,
} from "@/lib/tauri";
import { endpointIdentity, targetKey, type CopyTarget } from "@/lib/copy-targets";
import {
  checkedObjects,
  hasConflict,
  planTransfer,
  resolveConflicts,
  type TransferGroup,
} from "@/lib/transfer-plan";

export interface CopyToModalProps {
  open: boolean;
  onClose: () => void;
  /** Source connection */
  srcConnectionId: string;
  srcBucket: string;
  /** Object keys to copy. Folders (keys ending in '/') are expanded recursively. */
  keys: string[];
  sourceEtags?: ReadonlyMap<string, string | null>;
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
  sourceEtags,
  mode = "copy",
  onCompleted,
}: CopyToModalProps) {
  const connections = useAppStore((s) => s.connections);
  const enqueueCopy = useTransfersStore((s) => s.enqueueCopy);
  const enqueueMove = useTransfersStore((s) => s.enqueueMove);
  const [srcPrefix] = React.useState(() => useAppStore.getState().prefix);

  const [dstConnId, setDstConnId] = React.useState<string>(srcConnectionId);
  const [dstBuckets, setDstBuckets] = React.useState<BucketInfo[] | null>(null);
  const [dstBucket, setDstBucket] = React.useState("");
  const [selectedPrefix, setSelectedPrefix] = React.useState("");
  const [tree, setTree] = React.useState(emptyTree);
  const [conflicts, setConflicts] = React.useState<{
    groups: TransferGroup[];
    existing: Set<string>;
  } | null>(null);
  const generation = React.useRef(0);
  const requests = React.useRef(new Map<string, symbol>());
  const [profiles] = React.useState(connections);
  const [snapshot] = React.useState(() =>
    new Map(keys.map((key) => [key, sourceEtags?.get(key)])),
  );
  const profilesCurrent = profiles === connections;
  const locationCurrent = useAppStore((s) => s.prefix === srcPrefix &&
    s.selectedConnectionId === srcConnectionId && s.selectedBucket === srcBucket);
  const sourceCurrent = locationCurrent && keys.every((key) =>
    key.endsWith("/") || sourceEtags?.get(key) === snapshot.get(key));
  // Returning to a previous location or ETag must not reactivate an old plan.
  const [revoked, setRevoked] = React.useState(false);
  if (!revoked && (!profilesCurrent || !sourceCurrent)) setRevoked(true);
  const current = !revoked && profilesCurrent && sourceCurrent;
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
  const ready = current && !!dstBucket &&
    !!dstBuckets?.some((b) => b.name === dstBucket) &&
    !!node && node.children !== null && !node.loading && !node.error;

  function close() {
    generation.current++;
    onClose();
  }

  React.useLayoutEffect(() => {
    const invalidate = () => { generation.current++; };
    return invalidate;
  }, [current]);

  function resetDestination(bucket: string) {
    generation.current++;
    setDstBucket(bucket);
    setTree(emptyTree());
    setTreeFilter("");
    setSelectedPrefix("");
    setNewFolderName("");
    setShowNewFolderInput(false);
    setConflicts(null);
  }

  React.useEffect(() => {
    if (!dstConnId || !current) return;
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
  }, [dstConnId, srcBucket, attempt, current]);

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
    if (!dstBucket || !current) return;
    void loadChildren("");
  }, [dstBucket, loadChildren, current]);

  function selectDestination(prefix: string) {
    if (busy) return;
    setSelectedPrefix(prefix);
    setConflicts(null);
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
      setConflicts(null);
      await loadChildren(fullPrefix);
    } catch (err) {
      if (session === generation.current) {
        toast.error(`Failed to create folder: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setCreatingFolder(false);
    }
  }

  const src = connections.find((c) => c.id === srcConnectionId);
  const dst = connections.find((c) => c.id === dstConnId);
  const alias = src && dst && endpointIdentity(src.endpoint) === endpointIdentity(dst.endpoint);
  const target: CopyTarget = {
    srcConnectionId, srcBucket, srcPrefix, selectedKeys: keys,
    dstConnectionId: alias ? srcConnectionId : dstConnId,
    dstBucket, dstPrefixRaw: selectedPrefix,
  };

  async function handleConfirm(choice?: "skip" | "keep") {
    if (busy || !ready || !src || !dst || !keys.length) return;
    const session = generation.current;
    const active = () => session === generation.current &&
      profiles === useAppStore.getState().connections &&
      srcPrefix === useAppStore.getState().prefix &&
      srcConnectionId === useAppStore.getState().selectedConnectionId &&
      srcBucket === useAppStore.getState().selectedBucket;
    if (!active()) return;
    setExpanding(true);
    try {
      const original = choice && conflicts
        ? conflicts.groups
        : await planTransfer(target, active, snapshot, mode);
      if (!active()) return;
      const reviewed = conflicts?.existing ?? new Set<string>();
      const taken = new Set(reviewed);
      let groups = original;
      let objects: ObjectTransfer[];
      for (let attempt = 0; ; attempt++) {
        if (choice) groups = resolveConflicts(original, taken, choice, target);
        objects = checkedObjects(target, groups);
        if (!objects.length) {
          toast.error("All items skipped. No changes were made.");
          setConflicts(null);
          return;
        }
        const outputKeys = objects.map((o) => o.dstKey);
        const folders = groups.map((group) => group.target).filter((key) => key.endsWith("/"));
        const occupied = await existingObjects(dstConnId, dstBucket, outputKeys, folders);
        if (!active()) return;
        if (!occupied.length) break;
        for (const key of occupied) taken.add(key);
        // Only retry numbered alternatives automatically. A newly occupied
        // original destination needs a fresh decision.
        if (choice !== "keep" || attempt >= 9 || original.some((group) =>
          hasConflict(group, taken) && !hasConflict(group, reviewed)
        )) {
          setConflicts({ groups: original, existing: taken });
          return;
        }
      }
      const location = { srcConnectionId, srcBucket, dstConnectionId: dstConnId, dstBucket };
      if (mode === "move") {
        enqueueMove({
          ...location, objects,
          name: groups.length === 1 ? groups[0].source : `${objects.length} objects`,
          subtitle: `${srcBucket} → ${dstBucket}/${groups.length === 1 ? groups[0].target : selectedPrefix}`,
        });
      } else {
        for (const { srcKey, dstKey, etag, sourceFolder } of objects) {
          enqueueCopy({
            ...location, srcKey, dstKey, etag, sourceFolder,
            name: srcKey.split("/").filter(Boolean).pop() ?? srcKey,
            subtitle: `${srcBucket}/${srcKey} → ${dstBucket}/${dstKey}`,
          });
        }
      }
      toast.success(`Queued ${objects.length} object${objects.length === 1 ? "" : "s"} to ${mode}.`);
      onCompleted?.();
      close();
    } catch (err) {
      if (active()) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (active()) setExpanding(false);
    }
  }

  const fileCount = keys.filter((k) => !k.endsWith("/")).length;
  const folderCount = keys.length - fileCount;
  const destinationLabel = selectedPrefix
    ? `${dstBucket}/${selectedPrefix}`
    : `${dstBucket}/`;

  const preview = keys.length === 1 && keys[0].startsWith(srcPrefix) && keys[0] !== srcPrefix
    ? targetKey(target, keys[0])
    : null;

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
  const occupied = conflicts?.groups.filter((group) => hasConflict(group, conflicts.existing)) ?? [];

  return (
    <Modal
      open={open}
      onClose={close}
      title={`${verb} ${keys.length} item${keys.length !== 1 ? "s" : ""} to…`}
      className="max-w-lg max-h-[calc(100dvh-1.5rem)] overflow-y-auto"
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
              disabled={busy || !current}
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
              disabled={busy || !current || loadingBuckets || !dstBuckets?.length}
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
            className="h-56 min-h-24 max-h-[clamp(6rem,calc(100dvh-28rem),55vh)] resize-y overflow-auto py-1 pane-scroll"
            aria-label="Destination folder tree"
          >
            {!profilesCurrent ? (
              <li className="p-3 text-xs">Connections changed. Reopen this dialog to continue.</li>
            ) : !current ? (
              <li className="p-3 text-xs">Source changed. Reopen this dialog to continue.</li>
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

        {ready && preview && !conflicts && (
          <p className="text-xs break-all max-h-12 overflow-y-auto">Final path <code>{dstBucket}/{preview}</code></p>
        )}
        {keys.length > 1 && <p className="text-xs">Keep folders · Paths are relative to the current folder.</p>}
        {current && conflicts && (
          <div role="alert" className="text-xs space-y-1">
            <p className="font-medium">
              {occupied.length === 1 ? "One destination already exists" : `${occupied.length} destinations already exist`}
            </p>
            <ul className="max-h-12 overflow-y-auto font-mono break-all">
              {occupied.map(({ target }) => <li key={target}>{dstBucket}/{target}</li>)}
            </ul>
            <p>Keep both adds a number to each name. Skip leaves these items at the source, including entire folders.</p>
          </div>
        )}
        <div className="flex justify-end gap-2 mt-2">
          <Button variant="secondary" onClick={close}>Cancel</Button>
          {conflicts ? (
            <>
              <Button variant="secondary" disabled={!ready || busy} onClick={() => handleConfirm("skip")}>Skip</Button>
              <Button disabled={!ready || busy} onClick={() => handleConfirm("keep")}>Keep both</Button>
            </>
          ) : (
            <Button
              onClick={() => handleConfirm()}
              disabled={keys.length === 0 || !ready || busy}
              data-testid="copy-confirm-button"
            >
              {expanding ? "Checking…" : verb}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
