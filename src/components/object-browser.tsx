"use client";

import * as React from "react";
import {
  RotateCw,
  FolderPlus,
  Download,
  Copy,
  Link2,
  Trash2,
  Folder,
  File as FileIcon,
  ChevronRight,
  ChevronLeft,
  Pencil,
  ExternalLink,
  Info,
  ArrowRightLeft,
  MoveRight,
  Search,
  ListFilter,
  MoreHorizontal,
  Eye,
  Tag,
  ArrowUp,
  ArrowDown,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import { format, formatDistanceToNow, isThisYear } from "date-fns";

import {
  getObjectMetadata,
  createFolder,
  renameObject,
  renamePrefix,
  isTauri,
  listKeysUnder,
  walkLocalFiles,
  type ObjectInfo,
  type ReviewedObject,
  type ListPage,
} from "@/lib/tauri";
import { useAppStore } from "@/store/app-store";
import { useTransfersStore } from "@/store/transfers-store";
import { newBatchId, usableEtag } from "@/lib/transfer-plan";
import { useObjectListings, useTransferRefresh, type ListingState } from "./use-object-listings";
import { SearchEmptyState, SearchStatus, useBucketSearch } from "./bucket-search";
import { useVisibleTypes } from "./use-visible-types";
import ConnectionFormModal from "./connection-form-modal";
import CopyToModal from "@/components/copy-to-modal";
import { DeleteObjectsDialog } from "@/components/delete-objects-dialog";
import BucketsPane from "@/components/buckets-pane";
import { UploadSplitButton } from "@/components/upload-split-button";
import { Button } from "@/components/ui/button";
import {
  OverflowToolbar,
  type OverflowItem,
} from "@/components/ui/overflow-toolbar";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import {
  ContextMenu,
  type ContextMenuItem,
} from "@/components/ui/context-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { ObjectInfoModal } from "@/components/object-info-modal";
import { FilePreviewModal } from "@/components/file-preview-modal";

// ── Helpers ──────────────────────────────────────────────────────────────────

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${(bytes / 1024 ** 4).toFixed(1)} TB`;
}

function fileBasename(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

async function copyToClipboard(text: string, success: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(success);
  } catch {
    toast.error("Could not copy to the clipboard.");
  }
}

function renameTarget(key: string, value: string) {
  const name = value.trim().replace(/\/+$/, "");
  if (!name) return "";
  const source = key.replace(/\/$/, "");
  const parent = source.slice(0, source.lastIndexOf("/") + 1);
  return parent + name + (key.endsWith("/") ? "/" : "");
}

// Check aliases and file-vs-directory conflicts before starting any jobs.
function reserveDownloadPath(relative: string, paths: Map<string, "file" | "folder">) {
  const segments = relative.split("/");
  let path = "";
  for (const [index, segment] of segments.entries()) {
    if (!segment || segment === "." || segment === ".." ||
        segment.includes("\\") || segment.includes("\0") || /^[a-z]:/i.test(segment)) {
      throw new Error(`Unsafe local path “${relative}”.`);
    }
    const name = segment.normalize("NFC").toLowerCase();
    path = path ? `${path}/${name}` : name;
    const kind = index === segments.length - 1 ? "file" : "folder";
    const existing = paths.get(path);
    if (existing === "file" || (existing && kind === "file")) {
      throw new Error(`Conflicting local paths at “${relative}”. Download separately.`);
    }
    paths.set(path, kind);
  }
}

function shortDate(d: Date): string {
  // Keep it tight in the table cell; full timestamp is in the tooltip.
  return isThisYear(d) ? format(d, "MMM d, HH:mm") : format(d, "yyyy-MM-dd");
}

/**
 * Folder display name (no trailing slash) relative to a parent prefix.
 * Used by both the path bar and the folder rows so they stay in sync.
 */
export function folderDisplayName(
  folderKey: string,
  parentPrefix: string,
): string {
  return folderKey.slice(parentPrefix.length).replace(/\/$/, "");
}

// ── Table column resizing ────────────────────────────────────────────────────
// Persisted widths (pixels) for sortable table columns. We keep one user-wide
// value per column so the object browser remembers layout adjustments.
const CHECKBOX_COL_WIDTH = 44;
const ACTIONS_COL_WIDTH = 36;

const COLUMN_WIDTH_DEFAULTS: Record<SortKey, number> = {
  name: 360,
  type: 140,
  storage: 140,
  size: 110,
  modified: 170,
};

const COLUMN_WIDTH_MIN: Record<SortKey, number> = {
  name: 160,
  type: 90,
  storage: 96,
  size: 84,
  modified: 120,
};

const COLUMN_WIDTH_MAX: Record<SortKey, number> = {
  name: 900,
  type: 420,
  storage: 420,
  size: 260,
  modified: 320,
};

const COLUMN_WIDTH_STORAGE_KEYS: Record<SortKey, string> = {
  name: "bucketdock.objectBrowser.nameColWidth",
  type: "bucketdock.objectBrowser.typeColWidth",
  storage: "bucketdock.objectBrowser.storageColWidth",
  size: "bucketdock.objectBrowser.sizeColWidth",
  modified: "bucketdock.objectBrowser.modifiedColWidth",
};

function clampColumnWidth(col: SortKey, n: number): number {
  return Math.min(COLUMN_WIDTH_MAX[col], Math.max(COLUMN_WIDTH_MIN[col], n));
}

function readStoredColumnWidths(): Record<SortKey, number> {
  const fallback = { ...COLUMN_WIDTH_DEFAULTS };
  if (typeof window === "undefined") return fallback;

  const cols: SortKey[] = ["name", "type", "storage", "size", "modified"];
  for (const col of cols) {
    const raw = window.localStorage.getItem(COLUMN_WIDTH_STORAGE_KEYS[col]);
    const n = raw ? Number.parseInt(raw, 10) : NaN;
    fallback[col] = Number.isFinite(n)
      ? clampColumnWidth(col, n)
      : COLUMN_WIDTH_DEFAULTS[col];
  }
  return fallback;
}

/**
 * Renders a single-line name that truncates with an ellipsis when it overflows
 * its cell, and reveals the full value in an app-themed tooltip on hover —
 * only when truncation is actually happening, so short names stay quiet.
 */
function TruncatedName({ children }: { children: string }) {
  const ref = React.useRef<HTMLSpanElement>(null);
  const [show, setShow] = React.useState(false);
  const [truncated, setTruncated] = React.useState(false);
  return (
    <span
      className="relative block min-w-0 flex-1"
      onMouseEnter={() => {
        const el = ref.current;
        setTruncated(!!el && el.scrollWidth > el.clientWidth + 1);
        setShow(true);
      }}
      onMouseLeave={() => setShow(false)}
    >
      <span ref={ref} className="block truncate">
        {children}
      </span>
      {show && truncated && (
        <span
          role="tooltip"
          className="absolute z-50 left-0 top-full mt-1 max-w-120 rounded-md bg-neutral-900 dark:bg-neutral-100 px-2 py-1 text-xs text-white dark:text-neutral-900 shadow-lg pointer-events-none break-all whitespace-normal"
        >
          {children}
        </span>
      )}
    </span>
  );
}

// ── Types ─────────────────────────────────────────────────────────────────────

type ModalState =
  | { type: "delete"; selected: Pick<ObjectInfo, "key" | "size" | "etag">[] }
  | { type: "rename"; key: string; isFolder: boolean; etag: string | null }
  | { type: "newFolder" }
  | { type: "editConnection" }
  | { type: "copyTo"; keys: string[]; mode: "copy" | "move" }
  | null;

type SortKey = "name" | "type" | "storage" | "size" | "modified";
type SortDir = "asc" | "desc";

interface ContextMenuInfo {
  position: { x: number; y: number };
  key: string;
  isFolder: boolean;
  etag: string | null;
}

// ── SortableHeader ────────────────────────────────────────────────────────────

function SortableHeader({
  label,
  col,
  sortKey,
  sortDir,
  onSort,
  align,
  width,
  style,
  onResizeStart,
}: {
  label: string;
  col: SortKey;
  sortKey: SortKey;
  sortDir: SortDir;
  onSort: (k: SortKey) => void;
  align: "left" | "right";
  width?: string;
  style?: React.CSSProperties;
  onResizeStart?: (e: React.MouseEvent) => void;
}) {
  const active = sortKey === col;
  return (
    <th
      className={cn(
        "relative px-3 py-2 font-medium text-neutral-500 text-xs cursor-pointer select-none",
        align === "left" ? "text-left" : "text-right",
        width,
      )}
      style={style}
      onClick={() => onSort(col)}
    >
      <span
        className={cn(
          "inline-flex items-center gap-1 hover:text-neutral-700 dark:hover:text-neutral-300",
          align === "right" && "flex-row-reverse",
        )}
      >
        {label}
        {active &&
          (sortDir === "asc" ? (
            <ArrowUp className="w-3 h-3" />
          ) : (
            <ArrowDown className="w-3 h-3" />
          ))}
      </span>
      {onResizeStart && (
        <span
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize ${label} column`}
          onMouseDown={onResizeStart}
          onClick={(e) => e.stopPropagation()}
          className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize select-none hover:bg-blue-500/40 active:bg-blue-500/60"
        />
      )}
    </th>
  );
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function ObjectBrowser() {
  const {
    connections,
    selectedConnectionId: connId,
    selectedBucket,
    buckets,
    prefix,
    setPrefix,
    navigateInto,
    navigateToBreadcrumb,
    back,
    forward,
    goBack,
    goForward,
  } = useAppStore();

  const connection = connections.find((c) => c.id === connId);
  // Persisted navigation is only a hint. Let the bucket pane authenticate
  // and validate it before exposing objects or accepting file drops.
  const bucket = connId && buckets[connId]?.some((b) => b.name === selectedBucket)
    ? selectedBucket
    : null;
  const isCurrentLocation = React.useCallback(() => {
    const current = useAppStore.getState();
    return !!connection && !!bucket && current.connections.includes(connection) &&
      current.buckets[connection.id]?.some((b) => b.name === bucket) &&
      current.selectedConnectionId === connId &&
      current.selectedBucket === bucket && current.prefix === prefix;
  }, [connection, connId, bucket, prefix]);

  const containerRef = React.useRef<HTMLDivElement>(null);
  const { listing, expanded, toggleExpand, load, refresh } =
    useObjectListings(connId, bucket, prefix, isCurrentLocation);
  // A file checked before a background refresh must not select its replacement.
  const [selection, setSelection] = React.useState<Map<string, string | null>>(new Map());
  const selectedKeys = [...selection.keys()];
  const [lastSelected, setLastSelected] = React.useState<string | null>(null);
  const [contextMenu, setContextMenu] = React.useState<ContextMenuInfo | null>(
    null,
  );
  const [modal, setModal] = React.useState<ModalState>(null);
  const [isDragOver, setIsDragOver] = React.useState(false);
  const [renameValue, setRenameValue] = React.useState("");
  const [newFolderValue, setNewFolderValue] = React.useState("");
  const [infoKey, setInfoKey] = React.useState<string | null>(null);
  const [editHeadersKey, setEditHeadersKey] = React.useState<string | null>(
    null,
  );
  const [previewKey, setPreviewKey] = React.useState<string | null>(null);
  const [filter, setFilter] = React.useState("");
  const searchInput = React.useRef<HTMLInputElement>(null);
  const bucketSearch = useBucketSearch(connId, bucket, prefix, isCurrentLocation);
  const { state: search, invalidate: invalidateSearch } = bucketSearch;
  const searchFiles = search?.files;
  const fileGroups = React.useMemo(
    () => searchFiles ? [searchFiles] : Object.values(expanded).map((page) => page.files),
    [expanded, searchFiles],
  );
  const [sortKey, setSortKey] = React.useState<SortKey>("name");
  const [sortDir, setSortDir] = React.useState<SortDir>("asc");
  const { typeLabel, invalidate: invalidateTypes } = useVisibleTypes(
    containerRef, connId, bucket, fileGroups, filter, isCurrentLocation,
  );

  // ── Folder size state ─────────────────────────────────────────────────────
  // Computed on demand from the context menu. `loading` keeps the spinner /
  // optimistic state visible while we walk the prefix; on success we show
  // total bytes + object count in the Size cell. Reset on context change so
  // stale numbers never leak between buckets / prefixes.
  type FolderSize =
    | { state: "loading" }
    | { state: "done"; bytes: number; count: number }
    | { state: "error" };
  const [folderSizes, setFolderSizes] = React.useState<
    Record<string, FolderSize>
  >({});

  // ── Column widths ─────────────────────────────────────────────────────────
  const [columnWidths, setColumnWidths] = React.useState<
    Record<SortKey, number>
  >(() => readStoredColumnWidths());
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const cols: SortKey[] = ["name", "type", "storage", "size", "modified"];
    for (const col of cols) {
      window.localStorage.setItem(
        COLUMN_WIDTH_STORAGE_KEYS[col],
        String(columnWidths[col]),
      );
    }
  }, [columnWidths]);
  const resizeStateRef = React.useRef<{
    col: SortKey;
    startX: number;
    startW: number;
  } | null>(null);
  const onColumnResizeStart = React.useCallback(
    (col: SortKey) => (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      resizeStateRef.current = {
        col,
        startX: e.clientX,
        startW: columnWidths[col],
      };
      const onMove = (ev: MouseEvent) => {
        const st = resizeStateRef.current;
        if (!st) return;
        const next = clampColumnWidth(
          st.col,
          st.startW + (ev.clientX - st.startX),
        );
        setColumnWidths((prev) => ({ ...prev, [st.col]: next }));
      };
      const onUp = () => {
        resizeStateRef.current = null;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    [columnWidths],
  );

  const listingContext = JSON.stringify([connId, bucket, prefix]);
  const [previousContext, setPreviousContext] = React.useState<string | null>(null);
  const [previousConnection, setPreviousConnection] = React.useState(connection);
  const locationChanged = previousContext !== listingContext || previousConnection !== connection;
  if (locationChanged) {
    // Reset before rendering children so rows from the previous location
    // cannot briefly appear under the new bucket or prefix.
    setPreviousContext(listingContext);
    setPreviousConnection(connection);
    setLastSelected(null);
    setContextMenu(null);
    setModal(null);
    setInfoKey(null);
    setEditHeadersKey(null);
    setPreviewKey(null);
    setFilter("");
    bucketSearch.resetForNavigation();
    setFolderSizes({});
    setSelection(new Map());
  }

  function clearSelection() {
    setSelection(new Map());
    setLastSelected(null);
    setContextMenu(null);
  }

  function submitSearch() {
    clearSelection();
    bucketSearch.start(search?.query ?? filter);
    searchInput.current?.focus();
  }

  function handleSearchProgress() {
    if (search?.status === "running") bucketSearch.cancel();
    else void bucketSearch.resume();
    // The progress button can disappear when a page finishes.
    searchInput.current?.focus();
  }

  function closeSearch() {
    clearSelection();
    bucketSearch.close();
    searchInput.current?.focus();
  }

  const refreshDisabled = search?.status === "running" || search?.status === "ready";

  function hardRefresh() {
    if (refreshDisabled || !isCurrentLocation()) return;
    clearSelection();
    setFolderSizes({});
    invalidateTypes();
    if (search) return bucketSearch.start(search.query);
    for (const path of new Set([prefix, ...Object.keys(expanded)])) void load(path);
  }

  const softRefresh = React.useCallback((keys: string[]) => {
    if (!isCurrentLocation()) return;
    setContextMenu(null);
    invalidateTypes(keys);
    invalidateSearch(keys);
    setFolderSizes((sizes) => Object.fromEntries(
      Object.entries(sizes).filter(([folder]) => !keys.some((key) => key.startsWith(folder))),
    ));
    refresh(keys);
  }, [invalidateSearch, invalidateTypes, isCurrentLocation, refresh]);
  useTransferRefresh(connId, bucket, prefix, softRefresh);

  // ── Derived ────────────────────────────────────────────────────────────────

  const filtering = !!search || filter.trim().length > 0;
  const { visibleFolders, visibleFiles, visibleChildren, allKeys, rangeKeys, visibleSizes, visibleEtags } = React.useMemo(() => {
    const q = filter.trim().toLowerCase();
    const matches = (key: string) => key.slice(prefix.length).toLowerCase().includes(q);
    const visibleChildren = new Map<string, ListPage>();
    const dir = sortDir === "asc" ? 1 : -1;
    const cmpName = (a: string, b: string) => a.localeCompare(b) * dir;

    function compareFiles(a: ObjectInfo, b: ObjectInfo) {
      switch (sortKey) {
        case "size":
          return (a.size - b.size) * dir;
        case "modified": {
          const at = a.last_modified ? Date.parse(a.last_modified) : 0;
          const bt = b.last_modified ? Date.parse(b.last_modified) : 0;
          return (at - bt) * dir;
        }
        case "type":
          return typeLabel(a).localeCompare(typeLabel(b)) * dir;
        case "storage":
          return (
            (a.storage_class ?? "").localeCompare(b.storage_class ?? "") * dir
          );
        case "name":
        default:
          if (searchFiles) {
            const byName = cmpName(fileBasename(a.key), fileBasename(b.key));
            if (byName) return byName;
          }
          return cmpName(
            a.key.slice(prefix.length),
            b.key.slice(prefix.length),
          );
      }
    }

    function filterRows(page: ListPage): ListPage {
      const folders = page.folders.filter((folder) => {
        const child = expanded[folder];
        if (!child) return matches(folder);
        const rows = filterRows(child);
        visibleChildren.set(folder, rows);
        // Keep Load more reachable even when every loaded child is filtered out.
        return matches(folder) || child.next_continuation_token || child.error ||
          rows.folders.length > 0 || rows.files.length > 0;
      }).sort(cmpName);
      const files = page.files.filter((file) => matches(file.key)).sort(compareFiles);
      return { folders, files, next_continuation_token: page.next_continuation_token };
    }
    // Recursive results are already matched by the backend. The local filter
    // and expanded tree stay intact for when the user closes search.
    const { folders, files } = searchFiles
      ? { folders: [], files: [...searchFiles].sort(compareFiles) }
      : filterRows(listing);

    // A folder shown for context may contain thousands of non-matches.
    // Filtered bulk actions can select loaded matching files, never a prefix.
    const rangeKeys: string[] = [];
    const visibleSizes = new Map<string, number>();
    const visibleEtags = new Map<string, string | null>();
    function collectRows(rows: ListPage) {
      for (const folder of rows.folders) {
        if (!q) rangeKeys.push(folder);
        visibleSizes.set(folder, 0);
        // null means a visible row without a tag. Missing means the row left the listing.
        visibleEtags.set(folder, null);
        const child = visibleChildren.get(folder);
        if (child) collectRows(child);
      }
      for (const file of rows.files) {
        rangeKeys.push(file.key);
        visibleSizes.set(file.key, file.size);
        visibleEtags.set(file.key, file.etag ?? null);
      }
    }
    collectRows({ ...listing, folders, files });
    return {
      visibleFolders: folders,
      visibleFiles: files,
      visibleChildren,
      visibleSizes,
      visibleEtags,
      rangeKeys,
      allKeys: q ? rangeKeys : [...folders, ...files.map((f) => f.key)],
    };
  }, [expanded, listing, prefix, filter, searchFiles, sortKey, sortDir, typeLabel]);

  // Drop hidden and replaced rows permanently, even if they later reappear.
  const retained = [...selection].filter(([key, etag]) => visibleEtags.get(key) === etag);
  if (!locationChanged && retained.length !== selection.size) {
    setSelection(new Map(retained));
    setLastSelected(null);
  }
  if (contextMenu && visibleEtags.get(contextMenu.key) !== contextMenu.etag) {
    setContextMenu(null);
  }
  if (modal?.type === "rename" && !visibleEtags.has(modal.key)) {
    setModal(null);
  }

  function selectAll(checked: boolean) {
    setSelection(new Map(checked ? allKeys.map((key) => [key, visibleEtags.get(key) ?? null]) : []));
    setLastSelected(null);
  }

  function reviewDelete(keys: string[]) {
    if (!isCurrentLocation() || !keys.length || keys.some((key) =>
      !visibleSizes.has(key) || !key.startsWith(prefix) || (filtering && key.endsWith("/"))
    )) return;
    setModal({
      type: "delete",
      selected: keys.map((key) => ({
        key, size: visibleSizes.get(key)!, etag: visibleEtags.get(key) ?? null,
      })),
    });
  }

  const queueFiles = React.useCallback((paths: string[]) => {
    if (!connId || !bucket || !isCurrentLocation()) return;
    const { enqueueUpload } = useTransfersStore.getState();
    const batchId = newBatchId(paths.length);
    for (const localPath of paths) {
      const name = fileBasename(localPath);
      enqueueUpload({
        batchId,
        connectionId: connId,
        bucket,
        key: prefix + name,
        localPath,
        name,
        subtitle: `${bucket}/${prefix}${name}`,
      });
    }
  }, [connId, bucket, prefix, isCurrentLocation]);

  // ── Drag & drop ────────────────────────────────────────────────────────────

  React.useEffect(() => {
    if (!isTauri()) return;

    let unlistenEnter: (() => void) | null = null;
    let unlistenLeave: (() => void) | null = null;
    let unlistenDrop: (() => void) | null = null;
    let mounted = true;

    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      if (!mounted) return;

      unlistenEnter = await listen("tauri://drag-enter", () =>
        setIsDragOver(true),
      );
      if (!mounted) return unlistenEnter();
      unlistenLeave = await listen("tauri://drag-leave", () =>
        setIsDragOver(false),
      );
      if (!mounted) return unlistenLeave();
      unlistenDrop = await listen<{
        paths: string[];
        position: { x: number; y: number };
      }>("tauri://drag-drop", (event) => {
        setIsDragOver(false);
        if (!mounted || document.querySelector('[role="dialog"]')) return;
        queueFiles(event.payload.paths);
      });
      if (!mounted) unlistenDrop();
    })();

    return () => {
      mounted = false;
      unlistenEnter?.();
      unlistenLeave?.();
      unlistenDrop?.();
    };
  }, [queueFiles]);

  // ── Selection helpers ──────────────────────────────────────────────────────
  //
  // Selection is driven exclusively by the checkboxes (and the header
  // "select all" checkbox / Cmd+A). Clicking elsewhere on a row never
  // toggles a checkbox — rows still respond to double-click (navigate /
  // preview) and right-click (context menu).

  const handleCheckboxClick = (key: string, e: React.MouseEvent) => {
    // Shift-click extends the selection from the last-clicked checkbox to
    // the one just clicked (Finder-style range select).
    if (e.shiftKey && lastSelected) {
      const fromIdx = rangeKeys.indexOf(lastSelected);
      const toIdx = rangeKeys.indexOf(key);
      if (fromIdx !== -1 && toIdx !== -1) {
        const [lo, hi] = fromIdx < toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
        setSelection((s) => {
          const next = new Map(s);
          for (const rangeKey of rangeKeys.slice(lo, hi + 1)) {
            addSelectionWithHierarchy(next, rangeKey);
          }
          return next;
        });
        setLastSelected(key);
        return;
      }
    }
    setSelection((s) => {
      const next = new Map(s);
      if (s.has(key)) next.delete(key);
      else addSelectionWithHierarchy(next, key);
      return next;
    });
    setLastSelected(key);
  };

  // Rows rendered from expanded children are folders too, but they are not
  // part of the top-level `listing.folders` array. Treat trailing-slash keys
  // as folders so subfolders get the same behavior as top-level folders.
  const isFolderKey = React.useCallback((key: string) => key.endsWith("/"), []);

  function addSelectionWithHierarchy(next: Map<string, string | null>, key: string) {
    // A folder and its descendants cannot both be operation targets.
    for (const selected of next.keys()) {
      if ((isFolderKey(selected) && key.startsWith(selected)) ||
          (isFolderKey(key) && selected.startsWith(key))) {
        next.delete(selected);
      }
    }
    next.set(key, visibleEtags.get(key) ?? null);
  }

  const openRowContextMenu = React.useCallback(
    (
      position: { x: number; y: number },
      key: string,
      isFolder: boolean,
      opts?: { toggleIfSame?: boolean },
    ) => {
      // Row context menu acts on one row, so clear checkbox multi-selection.
      setSelection(new Map());
      setLastSelected(null);
      setContextMenu((current) => {
        if (
          opts?.toggleIfSame &&
          current &&
          current.key === key &&
          current.isFolder === isFolder
        ) {
          return null;
        }
        return { position, key, isFolder, etag: visibleEtags.get(key) ?? null };
      });
    },
    [visibleEtags],
  );

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (e.nativeEvent.isComposing || modal || infoKey || editHeadersKey || previewKey ||
        target.closest('[role="dialog"]')) return;
    if (e.key === "Escape" && search) {
      if (contextMenu || e.currentTarget.querySelector('[role="menu"]')) return;
      e.preventDefault();
      closeSearch();
      return;
    }
    if (target.closest('textarea, select, input:not([type="checkbox"])')) return;

    if (e.key === "Delete" || (e.key === "Backspace" && selection.size > 0)) {
      e.preventDefault();
      if (selection.size > 0)
        reviewDelete(selectedKeys);
    } else if (e.key === "Enter" && selection.size === 1 && !target.closest("button")) {
      const key = selectedKeys[0];
      if (isFolderKey(key)) navigateInto(key.slice(prefix.length));
    } else if ((e.metaKey || e.ctrlKey) && e.key === "a") {
      e.preventDefault();
      selectAll(true);
    } else if ((e.metaKey || e.ctrlKey) && e.key === "[") {
      // macOS Finder: ⌘[ goes back in history.
      e.preventDefault();
      if (back.length > 0) goBack();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "]") {
      // macOS Finder: ⌘] goes forward in history.
      e.preventDefault();
      if (forward.length > 0) goForward();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "i") {
      e.preventDefault();
      if (selectedKeys.length === 1 && !isFolderKey(selectedKeys[0])) {
        setInfoKey(selectedKeys[0]);
      }
    }
  };

  // ── Operations ─────────────────────────────────────────────────────────────

  const handleUpload = async () => {
    if (!connId || !bucket) return;
    const { open: dialogOpen } = await import("@tauri-apps/plugin-dialog");
    const result = await dialogOpen({ multiple: true });
    if (result) queueFiles(Array.isArray(result) ? result : [result]);
  };

  const handleUploadFolder = async () => {
    if (!connId || !bucket) return;
    const { open: dialogOpen } = await import("@tauri-apps/plugin-dialog");
    const dir = await dialogOpen({ directory: true });
    if (!dir || Array.isArray(dir) || !isCurrentLocation()) return;
    const dirPath = dir as string;
    const folderName = dirPath.split("/").pop() ?? "folder";
    const folderPrefix = prefix + folderName + "/";

    // Walk the folder so each file becomes its own queued upload with
    // per-file progress, instead of a single opaque "uploading folder…"
    // toast that hides what's happening.
    let entries;
    try {
      entries = await walkLocalFiles(dirPath);
    } catch (err) {
      toast.error(`Could not read folder: ${err}`);
      return;
    }
    if (!isCurrentLocation()) {
      toast.message("Upload stopped because the destination changed.");
      return;
    }
    if (entries.length === 0) {
      toast.message(`"${folderName}" has no files to upload`);
      return;
    }
    const enqueueUpload = useTransfersStore.getState().enqueueUpload;
    const batchId = newBatchId(entries.length);
    for (const entry of entries) {
      const key = folderPrefix + entry.relative_path;
      enqueueUpload({
        batchId,
        connectionId: connId,
        bucket,
        key,
        localPath: entry.absolute_path,
        name: entry.relative_path || folderName,
        subtitle: `${bucket}/${key}`,
        total: entry.size,
      });
    }
    toast.success(
      `Queued ${entries.length} file${entries.length === 1 ? "" : "s"} from "${folderName}"`,
    );
  };

  // ── Native menu actions ────────────────────────────────────────────────────
  // Keep refs to the latest handlers so the listener doesn't churn on every
  // render. The Rust side emits "menu://action" with the menu item id.
  const menuHandlersRef = React.useRef<{
    refresh: () => void;
    upload: () => void;
    uploadFolder: () => void;
    newFolder: () => void;
    getInfo: () => void;
  }>({
    refresh: () => {},
    upload: () => {},
    uploadFolder: () => {},
    newFolder: () => {},
    getInfo: () => {},
  });
  React.useEffect(() => {
    menuHandlersRef.current = {
      refresh: hardRefresh,
      upload: handleUpload,
      uploadFolder: handleUploadFolder,
      newFolder: () => {
        setNewFolderValue("");
        setModal({ type: "newFolder" });
      },
      getInfo: () => {
        if (selection.size === 1) {
          const k = selectedKeys[0];
          if (!k.endsWith("/")) setInfoKey(k);
        }
      },
    };
  });

  React.useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let mounted = true;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      if (!mounted) return;
      unlisten = await listen<string>("menu://action", (event) => {
        if (!mounted || document.querySelector('[role="dialog"]')) return;
        const id = event.payload;
        const h = menuHandlersRef.current;
        switch (id) {
          case "file:refresh":
            h.refresh();
            break;
          case "file:upload_files":
            h.upload();
            break;
          case "file:upload_folder":
            h.uploadFolder();
            break;
          case "file:new_folder":
            h.newFolder();
            break;
          case "file:get_info":
            h.getInfo();
            break;
          // file:new_connection handled by ConnectionsSidebar
          // edit:find handled here by focusing the search input
          case "edit:find": {
            const el = searchInput.current;
            el?.focus();
            el?.select();
            break;
          }
        }
      });
    })();
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  const handleDownload = async (keys: string[]) => {
    if (!connId || !bucket || !keys.length || !isCurrentLocation()) return;
    if (keys.some((key) => !visibleSizes.has(key) || !key.startsWith(prefix))) return;

    try {
      const dialog = await import("@tauri-apps/plugin-dialog");
      if (!isCurrentLocation()) return;
      const enqueue = useTransfersStore.getState().enqueueDownload;
      if (keys.length === 1 && !isFolderKey(keys[0])) {
        // Only a native Save dialog can authorize replacing an existing file.
        const key = keys[0];
        const name = fileBasename(key);
        const localPath = await dialog.save({ defaultPath: name });
        if (!localPath || !isCurrentLocation()) return;
        enqueue({
          connectionId: connId,
          bucket,
          key,
          localPath,
          name,
          subtitle: `${bucket}/${key}`,
          total: visibleSizes.get(key),
        });
        return;
      }

      const downloadRoot = await dialog.open({
        directory: true,
        title: "Choose a destination. Existing files are kept and new copies get numbered names.",
      });
      if (!downloadRoot || Array.isArray(downloadRoot) || !isCurrentLocation()) return;
      // Preserve the selected folder itself. For mixed selections keep the
      // full path below the current view, including inline-expanded parents.
      const offset = keys.length === 1
        ? keys[0].slice(0, -1).lastIndexOf("/") + 1
        : prefix.length;
      const files: Array<{ key: string; localPath: string; total: number }> = [];
      const paths = new Map<string, "file" | "folder">();
      const toastId = toast.loading("Preparing downloads…");
      try {
        for (const selected of keys) {
          const objects = isFolderKey(selected)
            ? await listKeysUnder(connId, bucket, selected)
            : [{ key: selected, size: visibleSizes.get(selected)! }];
          if (!isCurrentLocation()) return;
          for (const { key, size } of objects) {
            if (!key.startsWith(selected)) {
              throw new Error("The listing returned an object outside the selected folder.");
            }
            if (isFolderKey(key)) continue;
            const localPath = key.slice(offset);
            reserveDownloadPath(localPath, paths);
            files.push({ key, localPath, total: size });
          }
        }
      } finally {
        toast.dismiss(toastId);
      }
      if (!files.length) {
        toast.message("No files to download in the selected folders.");
        return;
      }
      // Queue only after the entire selection passes validation. Rust enforces
      // containment and an atomic no-overwrite check on the actual volume.
      const batchId = newBatchId(files.length);
      for (const file of files) {
        enqueue({
          batchId,
          ...file,
          connectionId: connId,
          bucket,
          downloadRoot,
          name: file.localPath,
          subtitle: `${bucket}/${file.key}`,
        });
      }
    } catch (error) {
      if (isCurrentLocation()) {
        toast.error(`Download failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  const handleDeleteConfirm = (objects: ReviewedObject[]) => {
    if (!connId || !bucket || !objects.length || !isCurrentLocation()) return;
    setModal(null);
    useTransfersStore.getState().enqueueDelete({
      connectionId: connId,
      bucket,
      objects,
      name: objects.length === 1 ? fileBasename(objects[0].key) : `Delete ${objects.length} objects`,
      subtitle: `${bucket}/${prefix}`,
    });
    setSelection(new Map());
    setLastSelected(null);
  };

  // If listing metadata is incomplete, obtain the source identity while the
  // dialog is open. A closed or replaced dialog must not receive the result.
  const checkingRename = modal?.type === "rename" && !modal.isFolder && !usableEtag(modal.etag);
  React.useEffect(() => {
    if (!checkingRename || modal?.type !== "rename" || !connId || !bucket) return;
    let active = true;
    getObjectMetadata(connId, bucket, modal.key)
      .then(({ etag }) => {
        if (!active || !isCurrentLocation()) return;
        if (!usableEtag(etag)) throw new Error("Missing ETag");
        setModal((current) => current === modal ? { ...modal, etag } : current);
      })
      .catch(() => {
        if (!active || !isCurrentLocation()) return;
        setModal((current) => current === modal ? null : current);
        toast.error("Could not verify the file. Refresh the listing before renaming it.");
      });
    return () => { active = false; };
  }, [modal, checkingRename, connId, bucket, isCurrentLocation]);

  const destination = modal?.type === "rename" ? renameTarget(modal.key, renameValue) : "";
  const handleRename = async () => {
    if (!connId || !bucket || !isCurrentLocation() || modal?.type !== "rename") return;
    const { key, isFolder } = modal;
    if (checkingRename || !destination || destination === key) return;
    setModal(null);
    const toastId = toast.loading(isFolder ? "Renaming folder…" : "Renaming…");
    try {
      if (isFolder) {
        await renamePrefix(connId, bucket, key, destination);
      } else {
        await renameObject(connId, bucket, key, destination, modal.etag);
      }
      toast.dismiss(toastId);
      toast.success("Renamed");
    } catch (err) {
      toast.dismiss(toastId);
      toast.error(`Rename failed: ${err}`);
    }
    softRefresh([key, destination]);
  };

  const handleNewFolder = async (name: string) => {
    if (!connId || !bucket || !name.trim() || !isCurrentLocation()) return;
    const folderKey = prefix + name.trim() + "/";
    setModal(null);
    setNewFolderValue("");
    const toastId = toast.loading("Creating folder…");
    try {
      await createFolder(connId, bucket, folderKey);
      toast.dismiss(toastId);
      toast.success(`Created "${name.trim()}"`);
    } catch (err) {
      toast.dismiss(toastId);
      toast.error(`Failed: ${err}`);
    }
    softRefresh([folderKey]);
  };

  // "Open in browser" was intentionally removed: the presigned-URL flow was
  // brittle across providers (some buckets returned 403 for the signed URL
  // even when the credentials had GetObject). Use Preview or Download from
  // the same context menu instead.

  // ── Context menu ───────────────────────────────────────────────────────────

  const calculateFolderSize = React.useCallback(
    async (folderKey: string) => {
      if (!connId || !bucket) return;
      const request: FolderSize = { state: "loading" };
      setFolderSizes((s) => ({ ...s, [folderKey]: request }));
      const resolve = (result: FolderSize) => setFolderSizes((s) =>
        s[folderKey] === request ? { ...s, [folderKey]: result } : s,
      );
      try {
        const objects = await listKeysUnder(connId, bucket, folderKey);
        const bytes = objects.reduce((acc, o) => acc + o.size, 0);
        const count = objects.length;
        resolve({ state: "done", bytes, count });
      } catch {
        resolve({ state: "error" });
      }
    },
    [connId, bucket],
  );

  const buildContextMenuItems = (info: ContextMenuInfo): ContextMenuItem[] => {
    const { key, isFolder } = info;

    const items: ContextMenuItem[] = [];

    if (isFolder) {
      items.push({
        label: "Open",
        icon: <ExternalLink className="w-3.5 h-3.5" />,
        onClick: () => navigateInto(key.slice(prefix.length)),
      });
    } else {
      items.push({
        label: "Preview",
        icon: <Eye className="w-3.5 h-3.5" />,
        onClick: () => setPreviewKey(key),
      });
      if (search) {
        items.push({
          label: "Open containing folder",
          icon: <Folder className="w-3.5 h-3.5" />,
          onClick: () => {
            bucketSearch.close();
            clearSelection();
            setFilter("");
            const parent = key.slice(0, key.lastIndexOf("/") + 1);
            if (parent === prefix) void load(parent);
            else setPrefix(parent);
          },
        });
      }
    }

    // Keep the full key verbatim, including folder slashes and literal percent signs.
    items.push(
      {
        label: "Copy Object Key",
        icon: <Copy className="w-3.5 h-3.5" />,
        onClick: () => void copyToClipboard(key, "Object key copied"),
      },
      {
        label: "Copy S3 URI",
        icon: <Link2 className="w-3.5 h-3.5" />,
        onClick: () => void copyToClipboard(`s3://${bucket}/${key}`, "S3 URI copied"),
      },
    );

    if (isFolder) {
      // Only offer actions that leave hidden descendants untouched while filtering.
      if (filtering) {
        items.push({
          label: "Clear filter",
          onClick: () => {
            setFilter("");
            clearSelection();
          },
        });
        return items;
      }
      items.push({
        label: "Folder Size",
        icon: <Info className="w-3.5 h-3.5" />,
        onClick: () => calculateFolderSize(key),
      });
    }

    items.push({
      label: "Download",
      icon: <Download className="w-3.5 h-3.5" />,
      onClick: () => void handleDownload([key]),
    });

    // Copy works for files and folders (folders are expanded server-side
    // by the copy modal via list_keys_under).
    items.push({
      label: "Copy to…",
      icon: <ArrowRightLeft className="w-3.5 h-3.5" />,
      onClick: () => setModal({ type: "copyTo", keys: [key], mode: "copy" }),
    });

    // Move = copy + delete-source on success. The CopyToModal handles the
    // distinction via its `mode` prop.
    items.push({
      label: "Move to…",
      icon: <MoveRight className="w-3.5 h-3.5" />,
      onClick: () => setModal({ type: "copyTo", keys: [key], mode: "move" }),
    });

    items.push({
      label: "Rename",
      icon: <Pencil className="w-3.5 h-3.5" />,
      onClick: () => {
        setRenameValue(fileBasename(key));
        setModal({ type: "rename", key, isFolder, etag: visibleEtags.get(key) ?? null });
      },
    });

    if (!isFolder) {
      items.push({
        label: "Get Info…",
        icon: <Info className="w-3.5 h-3.5" />,
        onClick: () => setInfoKey(key),
      });
      items.push({
        label: "Edit Headers…",
        icon: <Tag className="w-3.5 h-3.5" />,
        onClick: () => setEditHeadersKey(key),
      });
    }

    items.push({
      label: "Delete",
      icon: <Trash2 className="w-3.5 h-3.5" />,
      danger: true,
      onClick: () => reviewDelete([key]),
    });

    return items;
  };

  // ── Header download handler ────────────────────────────────────────────────

  const handleHeaderDownload = () => void handleDownload(selectedKeys);

  // ── Early returns for empty states ─────────────────────────────────────────

  if (!connId || !connection) {
    return (
      <div className="flex h-full items-center justify-center">
        <EmptyState
          title="Select a connection"
          description="Choose a connection from the sidebar to get started."
        />
      </div>
    );
  }

  if (!bucket) {
    return <BucketsPane connectionId={connId} />;
  }

  // ── Breadcrumbs ────────────────────────────────────────────────────────────

  const breadcrumbSegments = prefix ? prefix.replace(/\/$/, "").split("/") : [];
  const currentFolderName =
    breadcrumbSegments.length === 0
      ? bucket
      : breadcrumbSegments[breadcrumbSegments.length - 1];
  const hasSelection = selection.size > 0;
  const selectedFolderKeys = selectedKeys.filter((k) => isFolderKey(k));
  const hasSelectedFolders = selectedFolderKeys.length > 0;
  const bulkSelectedCount = allKeys.reduce(
    (count, key) => count + (selection.has(key) ? 1 : 0),
    0,
  );
  const allChecked =
    allKeys.length > 0 && bulkSelectedCount === allKeys.length;
  const someChecked =
    bulkSelectedCount > 0 && bulkSelectedCount < allKeys.length;
  const singleSelectedIsFile =
    selection.size === 1 && !isFolderKey(selectedKeys[0]);
  const canBack = back.length > 0;
  const canForward = forward.length > 0;

  // ── Row renderers ──────────────────────────────────────────────────────────
  // Both folder and file rows accept a `depth` so that the children of an
  // expanded folder can be rendered indented under their parent — matching
  // the disclosure-triangle behaviour of Finder's list view. Depth 0 is the
  // current `prefix`; each nested level adds 16px of name-cell indent.

  const indentPx = (depth: number) => ({ paddingLeft: `${depth * 16}px` });

  const renderFolderRow = (
    folder: string,
    parentPrefix: string,
    depth: number,
  ) => {
    const displayName = folderDisplayName(folder, parentPrefix);
    const isSelected = selection.has(folder);
    const child = expanded[folder];
    const isOpen = !!child;
    const childLoading = !!child?.loading;
    return (
      <React.Fragment key={folder}>
        <tr
          onDoubleClick={() => navigateInto(folder.slice(prefix.length))}
          onContextMenu={(e) => {
            e.preventDefault();
            openRowContextMenu({ x: e.clientX, y: e.clientY }, folder, true);
          }}
          className={cn(
            // Slightly lighter than the page background so rows pop in dark
            // mode and don't read as a flat dark-gray block.
            "border-b border-black/4 dark:border-white/6 dark:bg-white/3 cursor-pointer select-none",
            "hover:bg-black/4 dark:hover:bg-white/7",
            isSelected && "bg-blue-50 dark:bg-blue-500/15",
          )}
          data-testid={`folder-row-${folder}`}
        >
          <td
            className="py-1 text-center"
            style={{ width: CHECKBOX_COL_WIDTH }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <input
              type="checkbox"
              className="checkbox-mac"
              checked={isSelected}
              disabled={filtering}
              title={filtering ? "Clear the filter to select an entire folder" : undefined}
              onClick={(e) => {
                e.stopPropagation();
                handleCheckboxClick(folder, e);
              }}
              onChange={() => {
                /* handled by onClick so we can read modifier keys */
              }}
              aria-label={`Select ${displayName}`}
            />
          </td>
          <td className="px-3 py-1">
            <div className="flex items-center gap-1" style={indentPx(depth)}>
              {/*
                Disclosure triangle — Finder list-view style. Sits at the
                start of the Name cell (immediately after the checkbox
                column) so nested children align cleanly under their
                parent. Click toggles inline expansion without navigating.
              */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpand(folder);
                }}
                className={cn(
                  "p-0.5 rounded hover:bg-black/8 dark:hover:bg-white/8 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-transform shrink-0",
                  isOpen && "rotate-90",
                )}
                aria-label={
                  isOpen ? `Collapse ${displayName}` : `Expand ${displayName}`
                }
                aria-expanded={isOpen}
                title={isOpen ? "Collapse" : "Expand"}
                data-testid={`disclosure-${folder}`}
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
              <Folder className="w-4 h-4 text-yellow-500 shrink-0 ml-0.5" />
              <TruncatedName>{displayName}</TruncatedName>
              {childLoading && (
                <span className="flex min-w-0 items-center gap-1 text-neutral-500 shrink">
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span className="min-w-0 truncate text-xs">Loading…</span>
                </span>
              )}
            </div>
          </td>
          <td className="px-3 py-1 text-neutral-400 dark:text-neutral-500 whitespace-nowrap">
            Folder
          </td>
          <td className="px-3 py-1 text-neutral-400 whitespace-nowrap">—</td>
          <td
            className="px-3 py-1 text-right text-neutral-400 dark:text-neutral-500 tabular-nums whitespace-nowrap"
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {(() => {
              const fs = folderSizes[folder];
              if (fs?.state === "loading") {
                return (
                  <Loader2 className="w-3.5 h-3.5 animate-spin inline-block" />
                );
              }
              if (fs?.state === "done") return formatSize(fs.bytes);
              // Idle or error — clicking the dash kicks off (or retries)
              // recursive size calculation in place.
              return (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    calculateFolderSize(folder);
                  }}
                  className="px-1 -mx-1 rounded hover:bg-black/8 dark:hover:bg-white/8 hover:text-neutral-700 dark:hover:text-neutral-200"
                  title={
                    fs?.state === "error"
                      ? "Retry — calculate folder size"
                      : "Calculate folder size"
                  }
                  aria-label={`Calculate size of ${displayName}`}
                >
                  —
                </button>
              );
            })()}
          </td>
          <td className="px-3 py-1 text-right text-neutral-400 whitespace-nowrap">
            —
          </td>
          <td
            className="px-1.5 py-1 text-right"
            style={{ width: ACTIONS_COL_WIDTH }}
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                const r = (
                  e.currentTarget as HTMLElement
                ).getBoundingClientRect();
                openRowContextMenu({ x: r.right, y: r.bottom }, folder, true, {
                  toggleIfSame: true,
                });
              }}
              className="p-1 rounded hover:bg-black/8 dark:hover:bg-white/8 text-neutral-500"
              aria-label="Actions"
              title="Actions"
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
            </button>
          </td>
        </tr>
        {isOpen && child && renderChildren(folder, child, depth + 1)}
      </React.Fragment>
    );
  };

  const renderFileRow = (
    file: ObjectInfo,
    parentPrefix: string,
    depth: number,
  ) => {
    const displayName = file.key.slice(parentPrefix.length);
    const parent = search ? displayName.slice(0, displayName.lastIndexOf("/") + 1) : "";
    const isSelected = selection.has(file.key);
    const modDate = file.last_modified ? new Date(file.last_modified) : null;
    return (
      <tr
        key={file.key}
        data-file-key={file.key}
        onDoubleClick={() => setPreviewKey(file.key)}
        onContextMenu={(e) => {
          e.preventDefault();
          openRowContextMenu({ x: e.clientX, y: e.clientY }, file.key, false);
        }}
        className={cn(
          "border-b border-black/4 dark:border-white/6 dark:bg-white/3 cursor-pointer select-none",
          "hover:bg-black/4 dark:hover:bg-white/7",
          isSelected && "bg-blue-50 dark:bg-blue-500/15",
        )}
      >
        <td
          className="py-1 text-center"
          style={{ width: CHECKBOX_COL_WIDTH }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <input
            type="checkbox"
            className="checkbox-mac"
            checked={isSelected}
            onClick={(e) => {
              e.stopPropagation();
              handleCheckboxClick(file.key, e);
            }}
            onChange={() => {
              /* handled by onClick so we can read modifier keys */
            }}
            aria-label={`Select ${displayName}`}
          />
        </td>
        <td className="px-3 py-1">
          <div className="flex items-center gap-2" style={indentPx(depth)}>
            {/* Spacer keeps file names aligned with folder names that have
                a disclosure triangle to their left. */}
            <span className="w-4 shrink-0" aria-hidden="true" />
            <FileIcon className="w-4 h-4 text-neutral-400 shrink-0" />
            {parent ? (
              <div className="flex-1 min-w-0">
                <TruncatedName>{displayName.slice(parent.length)}</TruncatedName>
                <div className="text-[11px] text-neutral-500">
                  <TruncatedName>{parent}</TruncatedName>
                </div>
              </div>
            ) : <TruncatedName>{displayName}</TruncatedName>}
          </div>
        </td>
        <td className="px-3 py-1 text-neutral-400 dark:text-neutral-500 truncate whitespace-nowrap">
          {typeLabel(file)}
        </td>
        <td className="px-3 py-1 text-neutral-400 dark:text-neutral-500 truncate whitespace-nowrap">
          {file.storage_class ?? <span className="text-neutral-400">—</span>}
        </td>
        <td className="px-3 py-1 text-right text-neutral-400 dark:text-neutral-500 tabular-nums whitespace-nowrap">
          {formatSize(file.size)}
        </td>
        <td className="px-3 py-1 text-right text-neutral-400 dark:text-neutral-500 tabular-nums whitespace-nowrap">
          {modDate ? (
            <Tooltip
              content={`${format(modDate, "yyyy-MM-dd HH:mm:ss")} · ${formatDistanceToNow(modDate, { addSuffix: true })}`}
              side="left"
            >
              <span>{shortDate(modDate)}</span>
            </Tooltip>
          ) : (
            <span className="text-neutral-400">—</span>
          )}
        </td>
        <td
          className="px-1.5 py-1 text-right"
          style={{ width: ACTIONS_COL_WIDTH }}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const r = (
                e.currentTarget as HTMLElement
              ).getBoundingClientRect();
              openRowContextMenu({ x: r.right, y: r.bottom }, file.key, false, {
                toggleIfSame: true,
              });
            }}
            className="p-1 rounded hover:bg-black/8 dark:hover:bg-white/8 text-neutral-500"
            aria-label="Actions"
            title="Actions"
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>
        </td>
      </tr>
    );
  };

  function paging(path: string, page: ListingState) {
    const more = !!page.next_continuation_token;
    if (!more && !page.error && page.pages <= 1) return null;
    const count = page.files.length + page.folders.length;
    return (
      <div className="flex items-center flex-wrap gap-x-3 gap-y-1 text-xs text-neutral-500">
        {page.pages > 0 && <span>{count.toLocaleString()} loaded</span>}
        {page.error && <span role="alert" className="break-all text-red-500">{page.error}</span>}
        {(more || page.error) && (
          <Button
            variant="secondary"
            size="sm"
            disabled={page.loading}
            onClick={() => void load(path, more ? "more" : "refresh")}
          >
            {page.loading ? "Loading…" : page.error ? "Retry" : "Load more"}
          </Button>
        )}
        {more && <span>Sort, filter and Select all use loaded rows.</span>}
      </div>
    );
  }

  function renderChildren(parent: string, page: ListingState, depth: number): React.ReactNode {
    const rows = visibleChildren.get(parent);
    if (!rows || (page.loading && !page.pages)) return null;
    const controls = paging(parent, page);
    const empty = !rows.folders.length && !rows.files.length && !page.error;
    return (
      <>
        {rows.folders.map((folder) => renderFolderRow(folder, parent, depth))}
        {rows.files.map((file) => renderFileRow(file, parent, depth))}
        {(controls || empty) && (
          <tr>
            <td />
            <td colSpan={6} className="px-3 py-1 text-xs text-neutral-500">
              <div style={indentPx(depth)}>
                {empty && (filtering || page.next_continuation_token ? "No matches" : "Empty")}
                {controls}
              </div>
            </td>
          </tr>
        )}
      </>
    );
  }

  // ── Toolbar items ──────────────────────────────────────────────────────────
  // Defined declaratively so the OverflowToolbar can promote any of them
  // into the "…" overflow menu when the window is narrow. `priority`
  // controls drop order: lower = collapses first. The Filter input, the
  // primary Upload action, the selection-count badge and Refresh live
  // outside the OverflowToolbar entirely so they always stay visible.
  const singleSelectedKey = selection.size === 1 ? selectedKeys[0] : null;
  const toolbarItems: OverflowItem[] = [];
  if (hasSelection && selection.size === 1 && singleSelectedIsFile) {
    toolbarItems.push({
      key: "preview",
      priority: 30,
      render: () => (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setPreviewKey(selectedKeys[0])}
        >
          <Eye className="w-3.5 h-3.5" />
          Preview
        </Button>
      ),
      menu: {
        label: "Preview",
        icon: <Eye className="w-3.5 h-3.5" />,
        onClick: () => singleSelectedKey && setPreviewKey(singleSelectedKey),
      },
    });
  }
  toolbarItems.push({
    key: "download",
    priority: 50,
    render: () =>
      hasSelection ? (
        <Button variant="ghost" size="sm" onClick={handleHeaderDownload}>
          <Download className="w-3.5 h-3.5" />
          Download
        </Button>
      ) : null,
    menu: {
      label: "Download",
      icon: <Download className="w-3.5 h-3.5" />,
      alwaysVisible: true,
      disabled: !hasSelection,
      onClick: handleHeaderDownload,
    },
  });
  toolbarItems.push({
    key: "folder-size",
    priority: 65,
    render: () => null,
    menu: {
      label: hasSelectedFolders
        ? selectedFolderKeys.length === 1
          ? "Folder size"
          : `Folder size (${selectedFolderKeys.length})`
        : "Folder size",
      icon: <Info className="w-3.5 h-3.5" />,
      alwaysVisible: true,
      disabled: !hasSelectedFolders,
      onClick: () => {
        for (const folderKey of selectedFolderKeys) {
          void calculateFolderSize(folderKey);
        }
      },
    },
  });
  toolbarItems.push({
    key: "copy",
    priority: 40,
    render: () =>
      hasSelection ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            setModal({ type: "copyTo", keys: selectedKeys, mode: "copy" })
          }
          title="Copy to another bucket"
        >
          <ArrowRightLeft className="w-3.5 h-3.5" />
          Copy to…
        </Button>
      ) : null,
    menu: {
      label: "Copy to…",
      icon: <ArrowRightLeft className="w-3.5 h-3.5" />,
      alwaysVisible: true,
      disabled: !hasSelection,
      onClick: () =>
        setModal({ type: "copyTo", keys: selectedKeys, mode: "copy" }),
    },
  });
  toolbarItems.push({
    key: "move",
    priority: 35,
    render: () =>
      hasSelection ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            setModal({ type: "copyTo", keys: selectedKeys, mode: "move" })
          }
          title="Move to another bucket or folder"
        >
          <MoveRight className="w-3.5 h-3.5" />
          Move to…
        </Button>
      ) : null,
    menu: {
      label: "Move to…",
      icon: <MoveRight className="w-3.5 h-3.5" />,
      alwaysVisible: true,
      disabled: !hasSelection,
      onClick: () =>
        setModal({ type: "copyTo", keys: selectedKeys, mode: "move" }),
    },
  });
  if (hasSelection && selection.size === 1 && singleSelectedIsFile) {
    toolbarItems.push({
      key: "info",
      priority: 20,
      render: () => (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setInfoKey(selectedKeys[0])}
          title="Get info"
        >
          <Info className="w-3.5 h-3.5" />
          Info
        </Button>
      ),
      menu: {
        label: "Get Info…",
        icon: <Info className="w-3.5 h-3.5" />,
        onClick: () => singleSelectedKey && setInfoKey(singleSelectedKey),
      },
    });
    toolbarItems.push({
      key: "headers",
      priority: 10,
      render: () => (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setEditHeadersKey(selectedKeys[0])}
          title="Edit headers and user metadata"
        >
          <Tag className="w-3.5 h-3.5" />
          Headers
        </Button>
      ),
      menu: {
        label: "Edit Headers…",
        icon: <Tag className="w-3.5 h-3.5" />,
        onClick: () =>
          singleSelectedKey && setEditHeadersKey(singleSelectedKey),
      },
    });
  }
  toolbarItems.push({
    key: "new-folder",
    priority: 60,
    render: () => (
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          setNewFolderValue("");
          setModal({ type: "newFolder" });
        }}
      >
        <FolderPlus className="w-3.5 h-3.5" />
        New Folder
      </Button>
    ),
    menu: {
      label: "New Folder",
      icon: <FolderPlus className="w-3.5 h-3.5" />,
      onClick: () => {
        setNewFolderValue("");
        setModal({ type: "newFolder" });
      },
    },
  });
  toolbarItems.push({
    key: "delete-items",
    priority: 70,
    render: () => null,
    menu: {
      label: hasSelection
        ? selection.size === 1
          ? "Delete item"
          : `Delete items (${selection.size})`
        : "Delete items",
      icon: <Trash2 className="w-3.5 h-3.5" />,
      alwaysVisible: true,
      danger: true,
      disabled: !hasSelection,
      onClick: () => reviewDelete(selectedKeys),
    },
  });

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className={cn(
        "flex flex-col h-full outline-none transition-[box-shadow,background-color]",
        isDragOver &&
          "ring-2 ring-inset ring-[#007AFF] bg-blue-50/20 dark:bg-blue-950/20",
      )}
    >
      {/* ── Header ── */}
      {/*
        `relative z-20` here is important: the table header inside the body
        creates its own stacking context (sticky + backdrop-blur), so without
        an explicit z on the toolbar the Upload dropdown would be painted
        beneath the table head.
      */}
      <div className="@container relative z-20 flex flex-wrap items-center px-4 py-2 border-b border-black/8 dark:border-white/8 shrink-0 gap-x-3 gap-y-1 min-h-[44px]">
        {/*
          Finder-style navigation cluster: back/forward chevrons followed by
          the current folder name. The full breadcrumb path lives in the
          path bar at the bottom of the window, mirroring macOS Finder.
        */}
        <div className="flex flex-1 items-center gap-2 min-w-40 overflow-hidden">
          <div
            className="flex items-center gap-0.5 shrink-0"
            role="group"
            aria-label="History navigation"
          >
            <Button
              variant="ghost"
              size="icon"
              onClick={goBack}
              disabled={!canBack}
              aria-label="Back"
              title="Back (⌘[)"
            >
              <ChevronLeft className="w-4 h-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={goForward}
              disabled={!canForward}
              aria-label="Forward"
              title="Forward (⌘])"
            >
              <ChevronRight className="w-4 h-4" />
            </Button>
          </div>
          <h2
            className="text-[13px] font-semibold truncate"
            data-testid="current-folder-name"
            title={currentFolderName ?? ""}
          >
            {currentFolderName}
          </h2>
          {hasSelection && (
            <span
              className="ml-auto text-[11px] text-neutral-500 dark:text-neutral-400 select-none shrink-0"
              data-testid="selection-count"
            >
              {selection.size} selected
            </span>
          )}
        </div>

        <div className="ml-auto flex items-center gap-2">
          <div className="relative w-36 @max-[640px]:w-28 min-w-20">
            {!search && <ListFilter className="absolute left-2 top-1/2 -translate-y-1/2 size-3.5 text-neutral-400 pointer-events-none" />}
            <Input
              ref={searchInput}
              value={search?.query ?? filter}
              onChange={(e) => {
                clearSelection();
                if (search) bucketSearch.edit(e.target.value);
                else setFilter(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter" && search?.status !== "running") submitSearch();
              }}
              placeholder={search ? "Name or path…" : "Filter…"}
              className={cn("h-7 text-xs", !search && "pl-7")}
              aria-label={search ? "Search files" : "Filter"}
              title={search ? "Search file names and paths" : "Filter loaded rows. Press Enter to search subfolders."}
            />
          </div>
          <Button
            variant={search ? "default" : "ghost"}
            size="sm"
            className="shrink-0"
            title="Search this folder and all subfolders"
            disabled={!!search && (!search.query.trim() || search.status === "running")}
            onClick={submitSearch}
          >
            <Search className="size-3.5" />
            <span className="@max-[420px]:sr-only">Search</span>
          </Button>
          <UploadSplitButton
            onUploadFiles={handleUpload}
            onUploadFolder={handleUploadFolder}
          />
          {/*
            Secondary-actions overflow menu sits between Upload and Refresh
            so the primary upload action stays anchored. The right margin
            mirrors the visual width of the Refresh button below — without
            it the "…" and the refresh chevron read as a single chunky
            cluster, which made it hard to tell them apart at a glance.
          */}
          <OverflowToolbar
            items={toolbarItems}
            className="w-8 flex-none overflow-visible mr-2"
          />
          <Button
            variant="ghost"
            size="icon"
            onClick={hardRefresh}
            disabled={refreshDisabled}
            aria-label="Refresh"
            title="Refresh"
          >
            <RotateCw
              className={cn("w-3.5 h-3.5", !search && listing.loading && "animate-spin")}
            />
          </Button>
        </div>
      </div>

      {search && (
        <SearchStatus
          scope={`${bucket}/${prefix}`}
          search={search}
          onAction={handleSearchProgress}
          onClose={closeSearch}
        />
      )}

      {/* ── Body ── */}
      <div key={search ? "search" : "browse"} className="flex-1 min-h-0 overflow-auto">
        {/*
          Only show the skeleton when we don't have any rows to show yet —
          a refresh on top of an already-populated table keeps the existing
          rows on screen and shows progress through the spinning Refresh
          icon and the transfer queue. Without this guard every queued
          delete / upload / rename blanked the table for a frame, which
          read as the app flickering.
        */}
        {search && !search.files.length ? (
          <SearchEmptyState status={search.status} />
        ) : !search && listing.loading &&
        listing.folders.length === 0 &&
        listing.files.length === 0 ? (
          <table className="w-full table-fixed text-[13px]">
            <thead>
              <tr className="border-b border-black/8 dark:border-white/8">
                <th className="py-2" style={{ width: CHECKBOX_COL_WIDTH }} />
                <th
                  className="text-left px-3 py-2 font-medium text-neutral-500 text-xs"
                  style={{ width: columnWidths.name }}
                >
                  Name
                </th>
                <th
                  className="text-left px-3 py-2 font-medium text-neutral-500 text-xs"
                  style={{ width: columnWidths.type }}
                >
                  Type
                </th>
                <th
                  className="text-left px-3 py-2 font-medium text-neutral-500 text-xs"
                  style={{ width: columnWidths.storage }}
                >
                  Storage
                </th>
                <th
                  className="text-right px-3 py-2 font-medium text-neutral-500 text-xs"
                  style={{ width: columnWidths.size }}
                >
                  Size
                </th>
                <th
                  className="text-right px-3 py-2 font-medium text-neutral-500 text-xs"
                  style={{ width: columnWidths.modified }}
                >
                  Modified
                </th>
                <th style={{ width: ACTIONS_COL_WIDTH }} />
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: 6 }).map((_, i) => (
                <tr
                  key={i}
                  className="border-b border-black/4 dark:border-white/6"
                >
                  <td className="px-3 py-1">
                    <Skeleton className="w-4 h-4" />
                  </td>
                  <td className="px-3 py-1">
                    <Skeleton
                      className={cn("h-4", i % 2 === 0 ? "w-52" : "w-36")}
                    />
                  </td>
                  <td className="px-3 py-1">
                    <Skeleton className="h-4 w-10" />
                  </td>
                  <td className="px-3 py-1">
                    <Skeleton className="h-4 w-16" />
                  </td>
                  <td className="px-3 py-1 text-right">
                    <Skeleton className="h-4 w-16 ml-auto" />
                  </td>
                  <td className="px-3 py-1 text-right">
                    <Skeleton className="h-4 w-24 ml-auto" />
                  </td>
                  <td />
                </tr>
              ))}
            </tbody>
          </table>
        ) : !search && listing.error !== null && !listing.pages ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              title="Couldn’t load objects"
              description={<span role="alert" className="break-all">{listing.error}</span>}
              action={
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={hardRefresh}>Retry</Button>
                  <Button onClick={() => setModal({ type: "editConnection" })}>Edit connection</Button>
                </div>
              }
            />
          </div>
        ) : visibleSizes.size === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              title={
                !listing.next_continuation_token && listing.folders.length + listing.files.length === 0
                  ? "This folder is empty"
                  : "No matches"
              }
              description={
                !listing.next_continuation_token && listing.folders.length + listing.files.length === 0
                  ? "Upload files or create a folder to get started."
                  : listing.next_continuation_token ? "Load more rows or change the filter." : "Try a different filter."
              }
            />
          </div>
        ) : (
          <table className="w-full table-fixed text-[13px]">
            <thead className="sticky top-0 z-1 bg-white/80 dark:bg-neutral-900/80 backdrop-blur-sm">
              <tr className="border-b border-black/8 dark:border-white/8">
                <th
                  className="py-2 text-center"
                  style={{ width: CHECKBOX_COL_WIDTH }}
                >
                  <input
                    type="checkbox"
                    className="checkbox-mac"
                    checked={allChecked}
                    ref={(el) => {
                      if (el) el.indeterminate = someChecked;
                    }}
                    onChange={(e) => selectAll(e.target.checked)}
                    disabled={allKeys.length === 0}
                    aria-label={filtering ? "Select matching files" : "Select all"}
                    title={filtering ? "Select matching files in loaded rows" : "Select loaded items in this folder"}
                  />
                </th>
                <SortableHeader
                  label="Name"
                  col="name"
                  sortKey={sortKey}
                  sortDir={sortDir}
                  onSort={(k) => {
                    if (sortKey === k)
                      setSortDir(sortDir === "asc" ? "desc" : "asc");
                    else {
                      setSortKey(k);
                      setSortDir("asc");
                    }
                  }}
                  align="left"
                  style={{ width: columnWidths.name }}
                  onResizeStart={onColumnResizeStart("name")}
                />
                <SortableHeader
                  label="Type"
                  col="type"
                  sortKey={sortKey}
                  sortDir={sortDir}
                  onSort={(k) => {
                    if (sortKey === k)
                      setSortDir(sortDir === "asc" ? "desc" : "asc");
                    else {
                      setSortKey(k);
                      setSortDir("asc");
                    }
                  }}
                  align="left"
                  style={{ width: columnWidths.type }}
                  onResizeStart={onColumnResizeStart("type")}
                />
                <SortableHeader
                  label="Storage"
                  col="storage"
                  sortKey={sortKey}
                  sortDir={sortDir}
                  onSort={(k) => {
                    if (sortKey === k)
                      setSortDir(sortDir === "asc" ? "desc" : "asc");
                    else {
                      setSortKey(k);
                      setSortDir("asc");
                    }
                  }}
                  align="left"
                  style={{ width: columnWidths.storage }}
                  onResizeStart={onColumnResizeStart("storage")}
                />
                <SortableHeader
                  label="Size"
                  col="size"
                  sortKey={sortKey}
                  sortDir={sortDir}
                  onSort={(k) => {
                    if (sortKey === k)
                      setSortDir(sortDir === "asc" ? "desc" : "asc");
                    else {
                      setSortKey(k);
                      setSortDir("desc");
                    }
                  }}
                  align="right"
                  style={{ width: columnWidths.size }}
                  onResizeStart={onColumnResizeStart("size")}
                />
                <SortableHeader
                  label="Modified"
                  col="modified"
                  sortKey={sortKey}
                  sortDir={sortDir}
                  onSort={(k) => {
                    if (sortKey === k)
                      setSortDir(sortDir === "asc" ? "desc" : "asc");
                    else {
                      setSortKey(k);
                      setSortDir("desc");
                    }
                  }}
                  align="right"
                  style={{ width: columnWidths.modified }}
                  onResizeStart={onColumnResizeStart("modified")}
                />
                <th style={{ width: ACTIONS_COL_WIDTH }} />
              </tr>
            </thead>
            <tbody>
              {visibleFolders.map((folder) =>
                renderFolderRow(folder, prefix, 0),
              )}
              {visibleFiles.map((file) => renderFileRow(file, prefix, 0))}
            </tbody>
          </table>
        )}
      </div>

      {!search && (listing.next_continuation_token || listing.pages > 1) && (
        <div className="shrink-0 max-h-24 overflow-auto border-t border-black/8 dark:border-white/8 px-4 py-2">
          {paging(prefix, listing)}
        </div>
      )}

      {/* ── Path bar (Finder-style) ── */}
      {/*
        Finder shows the full hierarchy as a clickable breadcrumb pinned to
        the bottom of the window. We mirror that here so the top toolbar can
        focus on history navigation and actions while the path bar stays
        out of the way until it's needed.
      */}
      <nav
        className="shrink-0 flex items-center gap-0.5 px-3 py-1.5 border-t border-black/8 dark:border-white/8 bg-black/3 dark:bg-white/3 text-xs overflow-x-auto"
        aria-label="Path"
        data-testid="path-bar"
      >
        <button
          type="button"
          onClick={() => setPrefix("")}
          className={cn(
            "shrink-0 px-1.5 py-0.5 rounded hover:bg-black/8 dark:hover:bg-white/8 transition-colors truncate max-w-[200px]",
            breadcrumbSegments.length === 0
              ? "font-medium text-neutral-700 dark:text-neutral-200"
              : "text-neutral-500 dark:text-neutral-400",
          )}
        >
          {bucket}
        </button>
        {breadcrumbSegments.map((seg, idx) => (
          <React.Fragment key={idx}>
            <ChevronRight
              className="w-3 h-3 text-neutral-400 shrink-0"
              aria-hidden="true"
            />
            <button
              type="button"
              onClick={() => navigateToBreadcrumb(idx)}
              className={cn(
                "px-1.5 py-0.5 rounded hover:bg-black/8 dark:hover:bg-white/8 transition-colors truncate max-w-[140px]",
                idx === breadcrumbSegments.length - 1
                  ? "font-medium text-neutral-700 dark:text-neutral-200"
                  : "text-neutral-500 dark:text-neutral-400",
              )}
            >
              {seg}
            </button>
          </React.Fragment>
        ))}
      </nav>

      {/* ── Context Menu ── */}
      {contextMenu && (
        <ContextMenu
          position={contextMenu.position}
          items={buildContextMenuItems(contextMenu)}
          onClose={() => setContextMenu(null)}
        />
      )}

      {modal?.type === "editConnection" && (
        <ConnectionFormModal open initial={connection} onClose={() => setModal(null)} />
      )}

      {/* ── Delete Modal ── */}
      {modal?.type === "delete" && (
        <DeleteObjectsDialog
          connection={connection}
          bucket={bucket}
          selected={modal.selected}
          onClose={() => setModal(null)}
          onConfirm={handleDeleteConfirm}
        />
      )}

      {/* ── Rename Modal ── */}
      {modal?.type === "rename" && (
        <Modal
          open
          onClose={() => setModal(null)}
          title={modal.isFolder ? "Rename or move folder" : "Rename or move"}
          footer={
            <>
              <Button variant="secondary" onClick={() => setModal(null)}>
                Cancel
              </Button>
              <Button
                disabled={checkingRename || !destination || destination === modal.key}
                onClick={handleRename}
              >
                {checkingRename ? "Verifying…" : "Rename"}
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-4">
            <Input
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRename();
              }}
            />
            {destination && (
              <p className="text-xs max-h-24 overflow-auto break-all">
                Destination · <span className="font-mono">{bucket}/{destination}</span>
              </p>
            )}
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {modal.isFolder
                ? "All objects under this folder will be copied to the new prefix and the originals deleted. This may take a moment for large folders. Use a slash to move into a subfolder, e.g. archive/2024."
                : "Use a slash to move the file into a subfolder, e.g. images/photo.jpg."}
            </p>
          </div>
        </Modal>
      )}

      {/* ── New Folder Modal ── */}
      {modal?.type === "newFolder" && (
        <Modal
          open
          onClose={() => setModal(null)}
          title="New Folder"
          footer={
            <>
              <Button variant="secondary" onClick={() => setModal(null)}>
                Cancel
              </Button>
              <Button
                onClick={() => handleNewFolder(newFolderValue)}
                disabled={!newFolderValue.trim()}
              >
                Create
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-4">
            <Input
              placeholder="Folder name"
              value={newFolderValue}
              onChange={(e) => setNewFolderValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleNewFolder(newFolderValue);
              }}
            />
          </div>
        </Modal>
      )}

      {/* ── Object Info Modal ── */}
      {connId && bucket && (
        <ObjectInfoModal
          open={infoKey !== null}
          onClose={() => setInfoKey(null)}
          connectionId={connId}
          bucket={bucket}
          objectKey={infoKey ?? ""}
          mode="info"
        />
      )}

      {/* ── Edit Headers Modal ── */}
      {connId && bucket && (
        <ObjectInfoModal
          open={editHeadersKey !== null}
          onClose={() => setEditHeadersKey(null)}
          connectionId={connId}
          bucket={bucket}
          objectKey={editHeadersKey ?? ""}
          mode="edit"
          onSaved={() => softRefresh(editHeadersKey ? [editHeadersKey] : [])}
        />
      )}

      {/* ── File Preview Modal ── */}
      {connId && bucket && previewKey && (
        <FilePreviewModal
          open
          onClose={() => setPreviewKey(null)}
          connectionId={connId}
          bucket={bucket}
          objectKey={previewKey}
          onDownload={() => void handleDownload([previewKey])}
        />
      )}

      {/* ── Copy / Move Modal ── */}
      {connId && bucket && modal?.type === "copyTo" && (
        <CopyToModal
          open
          onClose={() => setModal(null)}
          srcConnectionId={connId}
          srcBucket={bucket}
          keys={modal.keys}
          sourceEtags={visibleEtags}
          mode={modal.mode}
        />
      )}
    </div>
  );
}
