import * as React from "react";
import { preferences } from "@/lib/preferences";

export const CHECKBOX_COL_WIDTH = 44;
export const ACTIONS_COL_WIDTH = 36;

const COLUMNS = [
  { key: "name", label: "Name", align: "left" },
  { key: "type", label: "Type", align: "left" },
  { key: "storage", label: "Storage", align: "left" },
  { key: "size", label: "Size", align: "right" },
  { key: "modified", label: "Modified", align: "right" },
] as const;
export type SortKey = (typeof COLUMNS)[number]["key"];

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
  name: Infinity, // Name can already fill all available space before a drag.
  type: 420,
  storage: 420,
  size: 260,
  modified: 320,
};

function storageKey(key: SortKey) {
  return `bucketdock.objectBrowser.${key}ColWidth`;
}

function clampColumnWidth(col: SortKey, n: number): number {
  return Math.min(COLUMN_WIDTH_MAX[col], Math.max(COLUMN_WIDTH_MIN[col], n));
}

type ColumnPreferences = Partial<Record<SortKey, number>>;

function readStoredColumnWidths(): ColumnPreferences {
  const widths: ColumnPreferences = {};

  for (const { key: col } of COLUMNS) {
    const raw = preferences.getItem(storageKey(col));
    const n = raw ? Number.parseInt(raw, 10) : NaN;
    if (Number.isFinite(n)) widths[col] = clampColumnWidth(col, n);
  }
  return widths;
}

// Name absorbs spare space by default. If it was manually sized, let the
// untouched columns beside it flex first, preserving the user's preferences.
function fitColumns(
  paneWidth: number,
  columns: readonly (typeof COLUMNS)[number][],
  preferred: ColumnPreferences,
) {
  const widths = { ...COLUMN_WIDTH_DEFAULTS, ...preferred };
  if (!paneWidth) return widths;
  let spare = paneWidth - CHECKBOX_COL_WIDTH - ACTIONS_COL_WIDTH
    - columns.reduce((total, { key }) => total + widths[key], 0);
  function adjust(key: SortKey) {
    const before = widths[key];
    widths[key] = clampColumnWidth(key, before + spare);
    spare -= widths[key] - before;
  }
  if (preferred.name !== undefined) {
    for (const { key } of columns) {
      if (preferred[key] === undefined) adjust(key);
    }
  }
  // Preferences from a wider window must never push the actions offscreen.
  for (const { key } of columns) {
    if (spare >= 0) break;
    adjust(key);
  }
  if (spare > 0) widths.name += spare;
  return widths;
}

export function useObjectColumns() {
  const [paneWidth, setPaneWidth] = React.useState(0);
  const measurePane = React.useCallback((pane: HTMLDivElement | null) => {
    if (!pane) return;
    const measure = () => setPaneWidth(pane.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  // Keep about 200px for names as the pane narrows. Fixed breakpoints keep
  // columns from disappearing under the pointer during a manual resize.
  const showType = !paneWidth || paneWidth >= 700;
  const showStorage = !paneWidth || paneWidth >= 840;
  const showModified = !paneWidth || paneWidth >= 520;
  const columns = COLUMNS.filter(({ key }) =>
    (key !== "type" || showType) && (key !== "storage" || showStorage) &&
    (key !== "modified" || showModified),
  );

  const [preferredWidths, setPreferredWidths] = React.useState(readStoredColumnWidths);
  const columnWidths = fitColumns(paneWidth, columns, preferredWidths);

  function resizeColumn(e: React.MouseEvent, index: number) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const col = columns[index].key;
    const startWidth = columnWidths[col];
    let changes: ColumnPreferences = {};
    const onMove = (ev: MouseEvent) => {
      // Take space from the right so the dragged divider follows the pointer.
      const width = clampColumnWidth(col, startWidth + ev.clientX - startX);
      let remaining = width - startWidth;
      changes = {};
      for (const { key } of columns.slice(index + 1)) {
        if (!remaining) break;
        const next = clampColumnWidth(key, columnWidths[key] - remaining);
        // Even a column at its limit may have a larger saved preference.
        // Keep its displayed width when moving the next divider.
        changes[key] = next;
        remaining -= columnWidths[key] - next;
      }
      const appliedWidth = width - remaining;
      if (appliedWidth === startWidth) changes = {};
      else changes[col] = appliedWidth;
      setPreferredWidths({ ...preferredWidths, ...changes });
    };
    const onUp = () => {
      for (const { key } of columns) {
        if (changes[key] !== undefined) {
          preferences.setItem(storageKey(key), String(changes[key]));
        }
      }
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }

  return { measurePane, paneWidth, columns, columnWidths, resizeColumn, showType, showStorage, showModified };
}
