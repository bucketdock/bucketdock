/**
 * Pure helpers used by the bucket-to-bucket copy modal. Extracted here so
 * the validation logic (especially the "would overwrite the source" guard)
 * can be unit-tested without rendering the UI.
 */

export interface CopyTarget {
  srcConnectionId: string;
  srcBucket: string;
  /** Current folder the user is browsing (the source location). */
  srcPrefix: string;
  /** Selected source keys; folders end with "/". */
  selectedKeys: string[];

  dstConnectionId: string;
  dstBucket: string;
  /** Raw text the user typed (or empty). */
  dstPrefixRaw: string;
}

/** Normalize a user-typed destination prefix (trim + ensure trailing slash). */
export function normalizeDstPrefix(raw: string): string {
  const p = raw.trim();
  if (p === "") return "";
  return p.endsWith("/") ? p : p + "/";
}

/** A saved profile ID is not a storage identity. URL handles host case and
 * default ports while preserving the case of endpoint-specific base paths. */
export function endpointIdentity(endpoint: string | null): string {
  const raw = endpoint?.trim() ?? "";
  if (!raw) return "";
  try {
    const url = new URL(raw);
    url.hostname = url.hostname.replace(/\.$/, "");
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

/** A single expanded row is relative to its own parent. Multiple rows
 * retain their directory structure relative to the browser. */
export function targetKey(t: CopyTarget, key: string): string {
  const parent = t.selectedKeys.length === 1 ? browseUp(key) : t.srcPrefix;
  if (!key.startsWith(t.srcPrefix) || key === t.srcPrefix || !key.startsWith(parent) || key === parent) {
    throw new Error("Selection changed. Select the objects again.");
  }
  return enterFolderPrefix(t.dstPrefixRaw) + key.slice(parent.length);
}

export function selfCopyReason(t: CopyTarget): string | null {
  const sources = new Set(t.selectedKeys);
  if (sources.size !== t.selectedKeys.length) return "Choose each object only once.";
  for (const key of sources) {
    for (let i = key.indexOf("/"); i >= 0 && i < key.length - 1; i = key.indexOf("/", i + 1)) {
      if (sources.has(key.slice(0, i + 1))) {
        return "Choose either a folder or items inside it.";
      }
    }
  }
  if (t.dstConnectionId !== t.srcConnectionId || t.dstBucket !== t.srcBucket) {
    return null;
  }
  const folders = t.selectedKeys.filter((key) => key.endsWith("/"));
  for (const key of sources) {
    const target = targetKey(t, key);
    if (sources.has(target)) {
      return "Pick a different destination. This would overwrite the source.";
    }
    for (const folder of folders) {
      if (target.startsWith(folder) || (target.endsWith("/") && folder.startsWith(target))) {
        return `The destination overlaps the selected folder "${folder}".`;
      }
    }
  }
  return null;
}

export function numberedName(key: string, n: number): string {
  const parent = browseUp(key);
  const folder = key.endsWith("/");
  const name = key.slice(parent.length, folder ? -1 : undefined);
  const dot = folder ? -1 : name.lastIndexOf(".");
  const split = dot > 0 ? dot : name.length;
  return `${parent}${name.slice(0, split)} (${n})${name.slice(split)}${folder ? "/" : ""}`;
}

// ── Folder-browser navigation helpers ────────────────────────────────────────
//
// The destination folder picker inside the copy modal is essentially a tiny
// Finder column — these pure helpers keep the navigation rules unit-testable
// without rendering the modal. The previous implementation accidentally
// concatenated the listing prefix on top of itself when drilling deeper,
// because `listObjects` returns full S3 keys (already containing the parent
// prefix) — see `enterFolderPrefix`.

/** Walk the current browse prefix up by one level. Returns "" at the root. */
export function browseUp(currentPrefix: string): string {
  if (!currentPrefix) return "";
  const trimmed = currentPrefix.replace(/\/$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx === -1) return "";
  return trimmed.slice(0, idx + 1);
}

/**
 * Compute the new browse prefix when the user clicks a folder row.
 *
 * `folderKey` is the full S3 key as returned by `listObjects` (e.g.
 * "photos/2024/" when browsing under "photos/"). The new prefix IS the
 * folder key — we must not concatenate it onto the current prefix, or
 * drilling into a sub-folder would produce "photos/photos/2024/" and the
 * next listing would be empty.
 */
export function enterFolderPrefix(folderKey: string): string {
  if (!folderKey) return "";
  return folderKey.endsWith("/") ? folderKey : folderKey + "/";
}

/** Display label for a folder row inside the browser. */
export function folderRowLabel(
  folderKey: string,
  currentBrowsePrefix: string,
): string {
  const slice = folderKey.startsWith(currentBrowsePrefix)
    ? folderKey.slice(currentBrowsePrefix.length)
    : folderKey;
  return slice.replace(/\/$/, "");
}

export interface BrowseCrumb {
  /** Visible label, e.g. the bucket name or a single folder segment. */
  label: string;
  /** Prefix to navigate to when this crumb is clicked (root = ""). */
  prefix: string;
}

/**
 * Build breadcrumbs for the current browse prefix. The first crumb is always
 * the bucket (which navigates back to the root prefix). Each subsequent
 * crumb represents one folder segment and navigates to that depth.
 */
export function browseBreadcrumbs(
  bucket: string,
  currentPrefix: string,
): BrowseCrumb[] {
  const crumbs: BrowseCrumb[] = [{ label: bucket, prefix: "" }];
  if (!currentPrefix) return crumbs;
  const segments = currentPrefix.replace(/\/$/, "").split("/").filter(Boolean);
  let acc = "";
  for (const seg of segments) {
    acc += seg + "/";
    crumbs.push({ label: seg, prefix: acc });
  }
  return crumbs;
}
