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
import { TransferPreview } from "@/components/transfer-preview";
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
  newBatchId,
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
}

interface TreeNode {
  children: string[] | null;
  nextToken?: string | null;
  loading: boolean;
  error: string | null;
  expanded: boolean;
}

type ConflictChoice = "skip" | "keep";

interface Review {
  original: TransferGroup[];
  existing: Set<string>;
  // A null plan means the user still needs to choose how to handle conflicts.
  resolved: TransferGroup[] | null;
  choice?: ConflictChoice;
  changedSources?: Set<string>;
}

function emptyTree(): Record<string, TreeNode> {
  return {
    "": { children: null, loading: false, error: null, expanded: true },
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
  const [review, setReview] = React.useState<Review | null>(null);
  const generation = React.useRef(0);
  const requests = React.useRef(new Map<string, symbol>());
  const [profiles] = React.useState(connections);
  const [snapshot] = React.useState(() =>
    new Map(keys.map((key) => [key, sourceEtags?.get(key)])),
  );
  const profilesCurrent = profiles === connections;
  const locationCurrent = useAppStore((s) => s.prefix === srcPrefix &&
    s.selectedConnectionId === srcConnectionId && s.selectedBucket === srcBucket);
  const sourceCurrent = locationCurrent && (!sourceEtags || keys.every((key) =>
    sourceEtags.has(key) && sourceEtags.get(key) === snapshot.get(key)));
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
  const selectedNode = tree[selectedPrefix];
  const ready = current && !!dstBucket &&
    !!dstBuckets?.some((b) => b.name === dstBucket) &&
    !!selectedNode && selectedNode.children !== null && !selectedNode.loading && !selectedNode.error;
  const canSubmit = ready && !busy && !showNewFolderInput && keys.length > 0;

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
    setReview(null);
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
    async (prefix: string, options: { expand?: boolean; token?: string; created?: string } = {}) => {
      const { expand, token, created } = options;
      const session = generation.current;
      const request = Symbol();
      requests.current.set(prefix, request);
      const active = () => generation.current === session &&
        requests.current.get(prefix) === request;
      setTree((t) => ({
        ...t,
        [prefix]: {
          children: t[prefix]?.children ?? null,
          nextToken: token,
          loading: true,
          error: null,
          expanded: expand || !!t[prefix]?.expanded,
        },
      }));
      try {
        const page = token
          ? await listObjects(dstConnId, dstBucket, prefix, token)
          : await listObjects(dstConnId, dstBucket, prefix);
        if (!active()) return false;
        setTree((t) => {
          const children = new Set(token ? t[prefix].children : []);
          for (const folder of page.folders) children.add(folder);
          // A newly created path may sort beyond page one.
          if (created) children.add(created);
          return {
            ...t,
            [prefix]: {
              ...t[prefix], children: [...children], nextToken: page.next_continuation_token,
              loading: false, error: null,
            },
          };
        });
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
    setReview(null);
    setNewFolderName("");
    setShowNewFolderInput(false);
    if (!tree[prefix]?.children && !tree[prefix]?.loading) void loadChildren(prefix);
  }

  function toggleExpand(prefix: string) {
    if (busy) return;
    const node = tree[prefix];
    const isExpanded = node?.expanded ?? false;
    if (!isExpanded && node?.children == null && !node?.loading) {
      void loadChildren(prefix);
    }
    setTree((t) => {
      const n = t[prefix] ?? {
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
    const fullPrefix = selectedPrefix + name + "/";
    try {
      await createFolder(dstConnId, dstBucket, fullPrefix);
      if (session !== generation.current) return;
      toast.success(`Created "${name}"`);
      setShowNewFolderInput(false);
      setNewFolderName("");

      setSelectedPrefix(fullPrefix);
      setReview(null);
      setTreeFilter("");
      setTree((tree) => Object.fromEntries(Object.entries(tree).map(([path, node]) =>
        [path, selectedPrefix.startsWith(path) ? { ...node, expanded: true } : node],
      )));
      // Creating "new/album" writes one marker. Load each parent so the
      // selected row and its inline folder editor are both reachable.
      let path = selectedPrefix;
      for (const segment of name.split("/")) {
        const created = path + segment + "/";
        if (!(await loadChildren(path, { expand: true, created })) || session !== generation.current) return;
        path = created;
      }
      await loadChildren(fullPrefix, { expand: true });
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

  const needsPreview = keys.length > 1 || keys[0]?.endsWith("/");

  async function handleConfirm(choice?: ConflictChoice) {
    if (!canSubmit || !src || !dst) return;
    const session = generation.current;
    const active = () => {
      const state = useAppStore.getState();
      return session === generation.current &&
        profiles === state.connections && srcPrefix === state.prefix &&
        srcConnectionId === state.selectedConnectionId && srcBucket === state.selectedBucket;
    };
    if (!active()) return;
    setExpanding(true);
    try {
      // Pin the original listing and ETags across decisions and confirmation.
      const original = review?.original ?? await planTransfer(target, active, snapshot, mode);
      if (!active()) return;
      const reviewed = review?.existing ?? new Set<string>();
      let groups = choice
        ? resolveConflicts(original, reviewed, choice, target)
        : review?.resolved ?? original;

      // Skip only removes groups. Recheck the remaining paths on confirmation.
      if (choice === "skip") {
        setReview({ original, existing: reviewed, resolved: groups, choice });
        return;
      }

      const taken = new Set(reviewed);
      const changedSources = new Set<string>();
      const resolution = choice ?? review?.choice;
      let needsConfirmation = !review?.resolved && (needsPreview || choice === "keep");
      let objects: ObjectTransfer[];
      for (let attempt = 0; ; attempt++) {
        objects = checkedObjects(target, groups);
        if (!objects.length) return;
        const outputKeys = objects.map((o) => o.dstKey);
        const folders = groups.map((group) => group.target).filter((key) => key.endsWith("/"));
        const occupied = await existingObjects(dstConnId, dstBucket, outputKeys, folders);
        if (!active()) return;
        if (!occupied.length) break;
        for (const key of occupied) taken.add(key);
        if (review) {
          for (const group of groups) {
            if (hasConflict(group, taken)) changedSources.add(group.source);
          }
        }
        // Only retry numbered alternatives automatically. A newly occupied
        // original destination needs a fresh decision.
        if (resolution !== "keep" || attempt >= 9 || original.some((group) =>
          hasConflict(group, taken) && !hasConflict(group, reviewed)
        )) {
          setReview({ original, existing: taken, resolved: null, changedSources });
          return;
        }
        groups = resolveConflicts(original, taken, "keep", target);
        // Never queue a replacement path until the user has seen and confirmed it.
        needsConfirmation = true;
      }

      if (needsConfirmation) {
        setReview({
          original, existing: taken, resolved: groups,
          choice: resolution, changedSources: review?.resolved ? changedSources : undefined,
        });
        return;
      }

      const location = { srcConnectionId, srcBucket, dstConnectionId: dstConnId, dstBucket };
      if (mode === "move") {
        enqueueMove({
          ...location, objects,
          name: groups.length === 1 ? groups[0].source : `${objects.length} objects`,
          subtitle: `${srcBucket} → ${dstBucket}/${groups.length === 1 ? groups[0].target : selectedPrefix}`,
        });
      } else {
        const batchId = newBatchId(objects.length);
        for (const { srcKey, dstKey, etag, sourceFolder } of objects) {
          enqueueCopy({
            batchId,
            ...location, srcKey, dstKey, etag, sourceFolder,
            name: srcKey.split("/").filter(Boolean).pop() ?? srcKey,
            subtitle: `${srcBucket}/${srcKey} → ${dstBucket}/${dstKey}`,
          });
        }
      }
      toast.success(`Queued ${objects.length} object${objects.length === 1 ? "" : "s"} to ${mode}.`);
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

  const singleTarget = keys.length === 1 && keys[0].startsWith(srcPrefix) && keys[0] !== srcPrefix
    ? targetKey(target, keys[0])
    : null;

  // Keep the inline editor and Retry reachable even if their parent is filtered or collapsed.
  const revealSelection = (prefix: string) =>
    (showNewFolderInput || !!selectedNode?.error) && selectedPrefix.startsWith(prefix);

  function renderNode(prefix: string, depth: number): React.ReactNode {
    const node = tree[prefix];
    const isSelected = selectedPrefix === prefix;
    const isExpanded = revealSelection(prefix) || !!node?.expanded;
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
            disabled={revealSelection(prefix)}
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
        node.loading && !node.nextToken && node.children == null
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
      } else if (node.error && !node.nextToken) {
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
      } else if (node.children?.length === 0 && !node.nextToken) {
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
          if (revealSelection(folderPrefix) || name.includes(q)) return true;
          const n = tree[folderPrefix];
          if (n?.expanded && (n.nextToken || n.error)) return true;
          if (!n || n.loading || n.error || !n.children) return false;
          return n.children.some((childPrefix) => nodeHasMatch(childPrefix));
        };
        const matchedChildren = q ? node.children.filter(nodeHasMatch) : node.children;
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

      // ListObjectsV2 counts files towards the page limit even though this
      // picker only displays folders. A page with zero folders may have more.
      const token = node.nextToken;
      if (token) {
        rows.push(
          <li key={`more-${prefix}`} className="flex items-center gap-2 text-xs py-1"
            style={{ paddingLeft: `${(depth + 1) * 16 + 6}px` }}>
            <span>{node.children?.length ?? 0} folders loaded</span>
            {node.error && <span role="alert" className="text-red-500 break-all">{node.error}</span>}
            <Button type="button" size="sm" variant="secondary"
              onClick={() => void loadChildren(prefix, { token })}
              disabled={busy || node.loading}>
              {node.loading ? "Loading…" : node.error ? "Retry" : "Load more"}
            </Button>
          </li>,
        );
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
                disabled={creatingFolder}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="New folder name"
                className="h-6 text-xs px-2"
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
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
                disabled={creatingFolder}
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
  if (current && review?.resolved && src && dst) {
    return (
      <TransferPreview
        key={review.existing.size}
        mode={mode}
        source={{ connection: src.name, bucket: srcBucket }}
        destination={{ connection: dst.name, bucket: dstBucket }}
        original={review.original}
        resolved={review.resolved}
        changedSources={review.changedSources}
        checking={expanding}
        onBack={() => setReview(review.existing.size
          ? { original: review.original, existing: review.existing, resolved: null }
          : null)}
        onCancel={close}
        onConfirm={() => handleConfirm()}
      />
    );
  }

  const conflicts = review?.resolved === null ? review : null;
  const occupied = conflicts?.original.filter((group) => hasConflict(group, conflicts.existing)) ?? [];

  return (
    <Modal
      open={open}
      onClose={close}
      busy={creatingFolder}
      title={`${verb} ${keys.length} item${keys.length !== 1 ? "s" : ""} to…`}
      className="max-w-lg"
      footer={
        <>
          <Button variant="secondary" disabled={creatingFolder} onClick={close}>Cancel</Button>
          {conflicts ? (
            <>
              <Button variant="secondary" disabled={!canSubmit} onClick={() => handleConfirm("skip")}>Skip</Button>
              <Button disabled={!canSubmit} onClick={() => handleConfirm("keep")}>Keep both</Button>
            </>
          ) : (
            <Button
              onClick={() => handleConfirm()}
              disabled={!canSubmit}
              data-testid="copy-confirm-button"
            >
              {expanding ? "Checking…" : needsPreview ? `Review ${mode}` : verb}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {current && conflicts ? (
          <div role="alert" className="space-y-1 rounded-md bg-amber-500/10 px-3 py-2 text-xs">
            {!!conflicts.changedSources?.size && <p>Destinations changed. Choose how to handle the conflicts again.</p>}
            <p className="font-medium">
              {occupied.length === 1 ? "One destination already exists" : `${occupied.length} destinations already exist`}
            </p>
            <ul tabIndex={0} className="max-h-16 overflow-y-auto font-mono wrap-anywhere whitespace-pre-wrap">
              {occupied.map(({ target }) => <li key={target}>{dstBucket}/{target}</li>)}
            </ul>
            <p>Keep both adds a number to each conflicting name. Skip leaves these items at the source, including entire folders.</p>
          </div>
        ) : (
          <div className="space-y-1 text-xs text-neutral-500 dark:text-neutral-400">
            <p>
              {fileCount} file{fileCount === 1 ? "" : "s"}
              {folderCount > 0 && `, ${folderCount} folder${folderCount === 1 ? "" : "s"} (including contents)`}
            </p>
            <p>Copies preserve standard content headers and user metadata. Destination permissions and bucket settings may differ.</p>
          </div>
        )}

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
              onClick={() => setShowNewFolderInput(true)}
              disabled={!ready || busy || showNewFolderInput}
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

        {ready && singleTarget && !review && (
          <p className="text-xs wrap-anywhere whitespace-pre-wrap max-h-12 overflow-y-auto">Final path <code>{dstBucket}/{singleTarget}</code></p>
        )}
        {keys.length > 1 && !review && <p className="text-xs">Keep folders · Paths are relative to the current folder.</p>}
      </div>
    </Modal>
  );
}
