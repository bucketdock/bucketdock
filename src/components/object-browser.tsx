"use client";

import * as React from "react";
import {
  RotateCw,
  FolderPlus,
  Download,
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
  listObjects,
  getObjectMetadata,
  createFolder,
  renameObject,
  renamePrefix,
  isTauri,
  headObjectContentTypes,
  listKeysUnder,
  walkLocalFiles,
  type ObjectInfo,
  type ReviewedObject,
  type ListPage,
} from "@/lib/tauri";
import { useAppStore } from "@/store/app-store";
import { useTransfersStore } from "@/store/transfers-store";
import { fileExtension, s3DefaultContentType } from "@/lib/mime";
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

interface ListingState {
  folders: string[];
  files: ObjectInfo[];
  loading: boolean;
  error: string | null;
}

type ModalState =
  | { type: "delete"; selected: Pick<ObjectInfo, "key" | "size" | "etag">[] }
  | { type: "rename"; key: string; isFolder: boolean; etag: string | null }
  | { type: "newFolder" }
  | { type: "copyTo"; keys: string[]; mode: "copy" | "move" }
  | null;

type SortKey = "name" | "type" | "storage" | "size" | "modified";
type SortDir = "asc" | "desc";

interface ContextMenuInfo {
  position: { x: number; y: number };
  key: string;
  isFolder: boolean;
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

  const [listing, setListing] = React.useState<ListingState>({
    folders: [],
    files: [],
    loading: false,
    error: null,
  });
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
  const [search, setSearch] = React.useState("");
  const [sortKey, setSortKey] = React.useState<SortKey>("name");
  const [sortDir, setSortDir] = React.useState<SortDir>("asc");
  // key -> Content-Type returned by HEAD. `null` means we asked but the
  // object had no stored type. `undefined` (absent) means we haven't asked
  // yet, so the table can show the S3 default placeholder until the value
  // lands. This map is reset on every fresh listing.
  const [contentTypes, setContentTypes] = React.useState<
    Record<string, string | null>
  >({});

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

  // ── Disclosure-triangle state ──────────────────────────────────────────────
  // Folder key (with trailing slash) -> child listing. Mirrors the Finder
  // list-view behaviour where clicking the disclosure triangle reveals the
  // folder's contents inline, indented under the row, without navigating.
  // Cleared whenever the bucket / prefix changes so we never display stale
  // children for a folder that no longer exists in the current view.
  type ChildListing = {
    folders: string[];
    files: ObjectInfo[];
    loading: boolean;
    error: string | null;
  };
  const [expanded, setExpanded] = React.useState<Record<string, ChildListing>>(
    {},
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
    setSearch("");
    setExpanded({});
    setFolderSizes({});
    setListing({ folders: [], files: [], loading: !!connId && !!bucket, error: null });
    setSelection(new Map());
    setContentTypes({});
  }

  const toggleExpand = React.useCallback(
    async (folderKey: string) => {
      if (!connId || !bucket) return;
      // Collapse if already open.
      if (expanded[folderKey]) {
        setExpanded((prev) => {
          const next = { ...prev };
          for (const key of Object.keys(next)) {
            if (key.startsWith(folderKey)) delete next[key];
          }
          return next;
        });
        return;
      }
      const request: ChildListing = { folders: [], files: [], loading: true, error: null };
      setExpanded((prev) => ({ ...prev, [folderKey]: request }));
      try {
        const page = await listObjects(connId, bucket, folderKey);
        setExpanded((prev) => {
          // A new bucket or a re-opened row may have the same key.
          // Only the exact request that owns this slot can populate it.
          if (prev[folderKey] !== request) return prev;
          return {
            ...prev,
            [folderKey]: {
              folders: page.folders,
              files: page.files,
              loading: false,
              error: null,
            },
          };
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setExpanded((prev) => {
          if (prev[folderKey] !== request) return prev;
          return {
            ...prev,
            [folderKey]: {
              folders: [],
              files: [],
              loading: false,
              error: msg,
            },
          };
        });
      }
    },
    [connId, bucket, expanded],
  );

  const containerRef = React.useRef<HTMLDivElement>(null);

  // Stable refs so async callbacks always see current values
  const connIdRef = React.useRef(connId);
  const bucketRef = React.useRef(bucket);
  const prefixRef = React.useRef(prefix);
  React.useEffect(() => {
    connIdRef.current = connId;
  }, [connId]);
  React.useEffect(() => {
    bucketRef.current = bucket;
  }, [bucket]);
  React.useEffect(() => {
    prefixRef.current = prefix;
  }, [prefix]);

  // ── Listing ────────────────────────────────────────────────────────────────

  // Unique request token used to discard out-of-date listing
  // responses. When the user switches connection / bucket / prefix or hits
  // refresh, we replace this; any in-flight `listObjects` whose response lands
  // *after* a newer fetch has started is ignored. Without this guard a slow
  // failed listing for connection A can clobber a successful listing for
  // connection B that the user just switched to — which manifested as the
  // browser appearing to "remember" the broken connection until you clicked
  // away and back.
  const fetchTokenRef = React.useRef<symbol | null>(null);

  const loadListing = React.useCallback(
    () => {
      if (!connId || !bucket || !isCurrentLocation()) return;
      const token = Symbol();
      fetchTokenRef.current = token;
      return listObjects(connId, bucket, prefix).then((page) => {
        if (token !== fetchTokenRef.current || !isCurrentLocation()) return;
        setListing({
          folders: page.folders,
          files: page.files,
          loading: false,
          error: null,
        });
        // Fan out HEAD requests in the background so the Type column can show
        // real Content-Type values instead of the S3 default placeholder.
        // Errors are swallowed: the column gracefully falls back to the
        // placeholder when a value never arrives.
        const fileKeys = page.files.map((f) => f.key);
        if (fileKeys.length > 0 && isTauri()) {
          headObjectContentTypes(connId, bucket, fileKeys)
            .then((map) => {
              if (token !== fetchTokenRef.current || !isCurrentLocation()) return;
              // Merge so values for keys that are still present survive a
              // background refresh, instead of flashing the placeholder.
              setContentTypes((prev) => ({ ...prev, ...map }));
            })
            .catch(() => {
              /* leave placeholder */
            });
        }
      }).catch((err) => {
        if (token !== fetchTokenRef.current || !isCurrentLocation()) return;
        const msg = err instanceof Error ? err.message : String(err);
        setListing({ folders: [], files: [], loading: false, error: msg });
        setExpanded({});
        setFolderSizes({});
        setContentTypes({});
        setContextMenu(null);
        setLastSelected(null);
      });
    },
    [connId, bucket, prefix, isCurrentLocation],
  );

  // User-triggered reloads clear selection; transfer updates keep it intact.
  const hardRefresh = React.useCallback(() => {
    if (!isCurrentLocation()) return;
    setListing((s) => ({ ...s, loading: true, error: null }));
    setSelection(new Map());
    setLastSelected(null);
    setContextMenu(null);
    setContentTypes({});
    setExpanded({});
    setFolderSizes({});
    return loadListing();
  }, [isCurrentLocation, loadListing]);
  const softRefresh = React.useCallback((changedKeys: string[] = []) => {
    if (!isCurrentLocation()) return;
    // A changed descendant invalidates its cached branch, including nested
    // expansions and outstanding size requests. Keep unrelated branches.
    if (changedKeys.length) {
      const branch = (key: string) => {
        const slash = key.indexOf("/", prefix.length);
        return slash === -1 ? key : key.slice(0, slash + 1);
      };
      const branches = new Set(changedKeys.map(branch));
      const keep = ([key]: [string, unknown]) => !branches.has(branch(key));
      setSelection((prev) => new Map([...prev].filter(keep)));
      setExpanded((prev) => Object.fromEntries(Object.entries(prev).filter(keep)));
      setFolderSizes((prev) => Object.fromEntries(Object.entries(prev).filter(keep)));
      setContextMenu(null);
    }
    setListing((s) => ({ ...s, loading: true, error: null }));
    return loadListing();
  }, [isCurrentLocation, loadListing, prefix]);

  React.useEffect(() => {
    void loadListing();
    return () => { fetchTokenRef.current = null; };
  }, [loadListing]);

  // Auto-refresh the listing whenever an upload or copy that lands inside
  // the currently-open bucket+prefix finishes. Without this, dropping a file
  // or queueing a copy in this folder would leave the table stale until the
  // user manually clicked refresh.
  React.useEffect(() => {
    if (!connId || !bucket) return;
    let lastSeenDone = new Set(
      useTransfersStore
        .getState()
        .items.filter((t) => t.status !== "running" && t.status !== "queued")
        .map((t) => t.id),
    );
    const unsub = useTransfersStore.subscribe((state) => {
      const c = connIdRef.current;
      const b = bucketRef.current;
      const p = prefixRef.current;
      if (!c || !b) return;
      const changedKeys: string[] = [];
      const nextSeen = new Set<string>();
      for (const t of state.items) {
        if (t.status === "running" || t.status === "queued") continue;
        nextSeen.add(t.id);
        if (lastSeenDone.has(t.id)) continue;
        const params = t.params;
        if (t.kind === "move") {
          const source = params.srcConnectionId === c && params.srcBucket === b;
          const destination = params.dstConnectionId === c && params.dstBucket === b;
          for (const item of params.moveObjects ?? []) {
            if (source && item.srcKey.startsWith(p)) changedKeys.push(item.srcKey);
            if (destination && item.dstKey.startsWith(p)) changedKeys.push(item.dstKey);
          }
        } else if (t.kind === "delete" && params.connectionId === c && params.bucket === b) {
          // A cancelled or failed batch can still have deleted earlier keys.
          for (const { key } of params.deleteObjects ?? []) {
            if (key.startsWith(p)) changedKeys.push(key);
          }
        } else if (t.status === "done") {
          if (t.kind === "upload" && params.connectionId === c &&
              params.bucket === b && params.key?.startsWith(p)) {
            changedKeys.push(params.key);
          }
          if (t.kind === "copy" && params.dstConnectionId === c &&
              params.dstBucket === b && params.dstKey?.startsWith(p)) {
            changedKeys.push(params.dstKey);
          }
        }
      }
      lastSeenDone = nextSeen;
      if (changedKeys.length) softRefresh(changedKeys);
    });
    return unsub;
  }, [connId, bucket, softRefresh]);

  // ── Derived ────────────────────────────────────────────────────────────────

  const filtering = search.trim().length > 0;
  const { visibleFolders, visibleFiles, visibleChildren, allKeys, rangeKeys, visibleSizes, visibleEtags } = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    const matches = (key: string) => key.slice(prefix.length).toLowerCase().includes(q);
    const visibleChildren = new Map<string, ListPage>();
    function filterRows(page: ChildListing): ListPage {
      const folders = page.folders.filter((folder) => {
        const child = expanded[folder];
        if (!child) return matches(folder);
        const rows = filterRows(child);
        visibleChildren.set(folder, rows);
        return matches(folder) || rows.folders.length > 0 || rows.files.length > 0;
      });
      return { folders, files: page.files.filter((file) => matches(file.key)) };
    }
    const { folders, files } = filterRows(listing);

    const dir = sortDir === "asc" ? 1 : -1;
    const cmpName = (a: string, b: string) => a.localeCompare(b) * dir;

    folders.sort((a, b) =>
      cmpName(a.slice(prefix.length), b.slice(prefix.length)),
    );

    files.sort((a, b) => {
      switch (sortKey) {
        case "size":
          return (a.size - b.size) * dir;
        case "modified": {
          const at = a.last_modified ? Date.parse(a.last_modified) : 0;
          const bt = b.last_modified ? Date.parse(b.last_modified) : 0;
          return (at - bt) * dir;
        }
        case "type":
          return fileExtension(a.key).localeCompare(fileExtension(b.key)) * dir;
        case "storage":
          return (
            (a.storage_class ?? "").localeCompare(b.storage_class ?? "") * dir
          );
        case "name":
        default:
          return cmpName(
            a.key.slice(prefix.length),
            b.key.slice(prefix.length),
          );
      }
    });

    // A folder shown for context may contain thousands of non-matches.
    // Filtered bulk actions can select loaded matching files, never a prefix.
    const rangeKeys: string[] = [];
    const visibleSizes = new Map<string, number>();
    const visibleEtags = new Map<string, string | null>();
    function collectRows(rows: ListPage) {
      for (const folder of rows.folders) {
        if (!q) rangeKeys.push(folder);
        visibleSizes.set(folder, 0);
        const child = visibleChildren.get(folder);
        if (child) collectRows(child);
      }
      for (const file of rows.files) {
        rangeKeys.push(file.key);
        visibleSizes.set(file.key, file.size);
        visibleEtags.set(file.key, file.etag);
      }
    }
    collectRows({ folders, files });
    return {
      visibleFolders: folders,
      visibleFiles: files,
      visibleChildren,
      visibleSizes,
      visibleEtags,
      rangeKeys,
      allKeys: q ? rangeKeys : [...folders, ...files.map((f) => f.key)],
    };
  }, [expanded, listing, prefix, search, sortKey, sortDir]);

  // Drop hidden and replaced rows permanently, even if they later reappear.
  const retained = [...selection].filter(([key, etag]) =>
    visibleSizes.has(key) && etag === (visibleEtags.get(key) ?? null),
  );
  if (!locationChanged && retained.length !== selection.size) {
    setSelection(new Map(retained));
    setLastSelected(null);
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
      }>("tauri://drag-drop", async (event) => {
        setIsDragOver(false);
        if (!mounted || !isCurrentLocation() || document.querySelector('[role="dialog"]')) return;
        const cid = connIdRef.current;
        const bkt = bucketRef.current;
        const pfx = prefixRef.current;
        if (!cid || !bkt) return;

        const enqueueUpload = useTransfersStore.getState().enqueueUpload;
        for (const filePath of event.payload.paths) {
          const name = fileBasename(filePath);
          enqueueUpload({
            connectionId: cid,
            bucket: bkt,
            key: pfx + name,
            localPath: filePath,
            name,
            subtitle: `${bkt}/${pfx}${name}`,
          });
        }
        // Listing reflects new uploads on next refresh; user can refresh manually.
        softRefresh();
      });
      if (!mounted) unlistenDrop();
    })();

    return () => {
      mounted = false;
      unlistenEnter?.();
      unlistenLeave?.();
      unlistenDrop?.();
    };
  }, [isCurrentLocation, softRefresh]);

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
        return { position, key, isFolder };
      });
    },
    [],
  );

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (modal || infoKey || editHeadersKey || previewKey ||
        target.closest('[role="dialog"], textarea, select, input:not([type="checkbox"])')) return;

    if (e.key === "Delete" || (e.key === "Backspace" && selection.size > 0)) {
      e.preventDefault();
      if (selection.size > 0)
        reviewDelete(selectedKeys);
    } else if (e.key === "Enter" && selection.size === 1) {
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
    if (!result || !isCurrentLocation()) return;
    const paths = Array.isArray(result) ? result : [result];
    const enqueueUpload = useTransfersStore.getState().enqueueUpload;
    for (const filePath of paths) {
      const name = fileBasename(filePath);
      enqueueUpload({
        connectionId: connId,
        bucket,
        key: prefix + name,
        localPath: filePath,
        name,
        subtitle: `${bucket}/${prefix}${name}`,
      });
    }
    softRefresh();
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
    for (const entry of entries) {
      const key = folderPrefix + entry.relative_path;
      enqueueUpload({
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
    softRefresh();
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
            const el = document.querySelector<HTMLInputElement>(
              'input[aria-label="Filter"]',
            );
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
      for (const file of files) {
        enqueue({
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
  const checkingRename = modal?.type === "rename" && !modal.isFolder &&
    (!modal.etag?.trim() || modal.etag.trim() === "*");
  React.useEffect(() => {
    if (!checkingRename || modal?.type !== "rename" || !connId || !bucket) return;
    let active = true;
    getObjectMetadata(connId, bucket, modal.key)
      .then(({ etag }) => {
        if (!active || !isCurrentLocation()) return;
        if (!etag?.trim() || etag.trim() === "*") throw new Error("Missing ETag");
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
      // While filtering, a folder can be visible solely to show a matching
      // descendant. Its context menu must respect the same scope as Select all.
      if (filtering) {
        items.push({
          label: "Clear filter",
          onClick: () => {
            setSearch("");
            setSelection(new Map());
            setLastSelected(null);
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

    if (!isFolder) {
      items.push({
        label: "Preview",
        icon: <Eye className="w-3.5 h-3.5" />,
        onClick: () => setPreviewKey(key),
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
    const isSelected = selection.has(file.key);
    const modDate = file.last_modified ? new Date(file.last_modified) : null;
    const ctEntry = contentTypes[file.key];
    const typeLabel =
      ctEntry === undefined
        ? s3DefaultContentType(file.key)
        : (ctEntry ?? s3DefaultContentType(file.key));
    return (
      <tr
        key={file.key}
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
            <TruncatedName>{displayName}</TruncatedName>
          </div>
        </td>
        <td className="px-3 py-1 text-neutral-400 dark:text-neutral-500 truncate whitespace-nowrap">
          {typeLabel}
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

  /**
   * Renders the rows for a folder's expanded children. Mirrors the parent
   * layout (folders first, then files) and propagates the depth so deeper
   * nesting compounds the indentation. Errors and loading states each get
   * a single placeholder row that occupies the table width.
   */
  const renderChildren = (
    parentFolder: string,
    listing: ChildListing,
    depth: number,
  ): React.ReactNode => {
    if (listing.loading) {
      return null;
    }
    if (listing.error) {
      return (
        <tr key={`${parentFolder}-error`}>
          <td className="px-3 py-1" />
          <td className="px-3 py-1 text-xs text-red-500" colSpan={6}>
            <div style={indentPx(depth)}>{listing.error}</div>
          </td>
        </tr>
      );
    }
    if (listing.folders.length === 0 && listing.files.length === 0) {
      return (
        <tr key={`${parentFolder}-empty`}>
          <td className="px-3 py-1" />
          <td className="px-3 py-1 text-xs text-neutral-400 italic" colSpan={6}>
            <div style={indentPx(depth)}>Empty</div>
          </td>
        </tr>
      );
    }

    const rows = visibleChildren.get(parentFolder);
    if (!rows) return null;
    const { folders: filteredFolders, files: filteredFiles } = rows;

    if (filteredFolders.length === 0 && filteredFiles.length === 0 && filtering) {
      return (
        <tr key={`${parentFolder}-nomatch`}>
          <td className="px-3 py-1" />
          <td className="px-3 py-1 text-xs text-neutral-400 italic" colSpan={6}>
            <div style={indentPx(depth)}>No matches</div>
          </td>
        </tr>
      );
    }

    return (
      <>
        {filteredFolders.map((f) => renderFolderRow(f, parentFolder, depth))}
        {filteredFiles.map((f) => renderFileRow(f, parentFolder, depth))}
      </>
    );
  };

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
      <div className="relative z-20 flex items-center px-4 py-2 border-b border-black/8 dark:border-white/8 shrink-0 gap-3 min-h-[44px] flex-nowrap overflow-visible">
        {/*
          Finder-style navigation cluster: back/forward chevrons followed by
          the current folder name. The full breadcrumb path lives in the
          path bar at the bottom of the window, mirroring macOS Finder.
        */}
        <div className="flex items-center gap-2 min-w-0 shrink overflow-hidden">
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
        </div>

        {/*
          Right cluster — keep only a few primary controls always visible:
            • Selection count
            • Overflow "…" menu for all secondary actions
            • Filter input
            • Upload
            • Refresh
        */}
        <div className="flex-1 min-w-0 flex items-center gap-2 flex-nowrap overflow-visible justify-end">
          {hasSelection && (
            <span
              className="text-[11px] text-neutral-500 dark:text-neutral-400 select-none shrink-0 mr-4"
              data-testid="selection-count"
            >
              {selection.size} selected
            </span>
          )}
          <div className="relative shrink-0">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-neutral-400 pointer-events-none" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setSelection(new Map());
                setLastSelected(null);
                setContextMenu(null);
              }}
              placeholder="Filter…"
              className="pl-7 h-7 w-36 text-xs"
              aria-label="Filter"
            />
          </div>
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
            aria-label="Refresh"
            title="Refresh"
          >
            <RotateCw
              className={cn("w-3.5 h-3.5", listing.loading && "animate-spin")}
            />
          </Button>
        </div>
      </div>

      {/* ── Body ── */}
      <div className="flex-1 min-h-0 overflow-auto">
        {/*
          Only show the skeleton when we don't have any rows to show yet —
          a refresh on top of an already-populated table keeps the existing
          rows on screen and shows progress through the spinning Refresh
          icon and the transfer queue. Without this guard every queued
          delete / upload / rename blanked the table for a frame, which
          read as the app flickering.
        */}
        {listing.loading &&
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
        ) : listing.error !== null ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              title="Couldn’t load objects"
              description={<span role="alert" className="break-all">{listing.error}</span>}
              action={<Button variant="secondary" onClick={hardRefresh}>Retry</Button>}
            />
          </div>
        ) : visibleSizes.size === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyState
              title={
                listing.folders.length + listing.files.length === 0
                  ? "This folder is empty"
                  : "No matches"
              }
              description={
                listing.folders.length + listing.files.length === 0
                  ? "Upload files or create a folder to get started."
                  : "Try a different filter."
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
                    title={filtering ? "Select matching files in loaded rows" : "Select all"}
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
        >
          <div className="flex flex-col gap-4">
            <Input
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRename();
              }}
              autoFocus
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
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setModal(null)}>
                Cancel
              </Button>
              <Button
                disabled={checkingRename || !destination || destination === modal.key}
                onClick={handleRename}
              >
                {checkingRename ? "Verifying…" : "Rename"}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ── New Folder Modal ── */}
      {modal?.type === "newFolder" && (
        <Modal open onClose={() => setModal(null)} title="New Folder">
          <div className="flex flex-col gap-4">
            <Input
              placeholder="Folder name"
              value={newFolderValue}
              onChange={(e) => setNewFolderValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleNewFolder(newFolderValue);
              }}
              autoFocus
            />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setModal(null)}>
                Cancel
              </Button>
              <Button
                onClick={() => handleNewFolder(newFolderValue)}
                disabled={!newFolderValue.trim()}
              >
                Create
              </Button>
            </div>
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
          onCompleted={() => softRefresh()}
        />
      )}
    </div>
  );
}
