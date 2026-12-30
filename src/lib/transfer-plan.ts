import { selfCopyReason, targetKey, numberedName, type CopyTarget } from "./copy-targets";
import { getObjectMetadata, listKeysUnder, type ObjectTransfer } from "./tauri";

export function newTransferId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `tx-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function newBatchId(count: number) {
  return count > 1 ? newTransferId() : undefined;
}

export interface TransferGroup {
  source: string;
  target: string;
  objects: ObjectTransfer[];
}

export function checkedObjects(t: CopyTarget, groups: TransferGroup[]) {
  const sources = new Set<string>();
  const targets = new Set<string>();
  const objects = groups.flatMap((group) => group.objects);
  for (const { srcKey, dstKey } of objects) {
    if (!srcKey || !dstKey || sources.has(srcKey) || targets.has(dstKey)) {
      throw new Error("Overlapping selections. Choose each object only once.");
    }
    sources.add(srcKey);
    targets.add(dstKey);
  }
  if (t.dstConnectionId === t.srcConnectionId && t.dstBucket === t.srcBucket) {
    for (const key of targets) {
      if (sources.has(key)) throw new Error("A destination would overwrite a source.");
    }
    for (const folder of t.selectedKeys.filter((k) => k.endsWith("/"))) {
      if (groups.some(({ target }) => target.startsWith(folder) ||
          (target.endsWith("/") && folder.startsWith(target)))) {
        throw new Error("The destination overlaps a selected folder.");
      }
    }
  }
  return objects;
}

/** A wildcard authorizes any version, so it cannot identify a reviewed object. */
export function usableEtag(value?: string | null) {
  const etag = value?.trim().replace(/^"+|"+$/g, "").trim();
  return etag && etag !== "*" && !/["\r\n]/.test(etag) ? etag : null;
}

export async function planTransfer(
  t: CopyTarget,
  active: () => boolean,
  sourceEtags?: ReadonlyMap<string, string | null | undefined>,
  mode: "copy" | "move" = "copy",
) {
  const reason = selfCopyReason(t);
  if (reason) throw new Error(reason);
  const groups: TransferGroup[] = [];
  for (const source of t.selectedKeys) {
    const target = targetKey(t, source);
    const entries = source.endsWith("/")
      ? await listKeysUnder(t.srcConnectionId, t.srcBucket, source)
      : [{ key: source, etag: sourceEtags?.get(source) ?? null }];
    if (!active()) return [];
    if (!entries.length) {
      throw new Error(`The folder “${source}” contains no objects. Refresh the selection.`);
    }
    const objects: ObjectTransfer[] = [];
    for (const { key, etag } of entries) {
      if (!key.startsWith(source)) throw new Error("Unexpected object outside the selected folder.");
      let expected = usableEtag(etag);
      if (!expected && mode === "move") {
        const metadata = await getObjectMetadata(t.srcConnectionId, t.srcBucket, key);
        if (!active()) return [];
        expected = usableEtag(metadata.etag);
        if (!expected) throw new Error(`Cannot verify “${key}”. The provider returned no ETag.`);
      }
      // Folder markers, including empty nested folders, are real objects.
      objects.push({
        srcKey: key,
        dstKey: target + key.slice(source.length),
        etag: expected,
        sourceFolder: source.endsWith("/") ? source : undefined,
      });
    }
    groups.push({ source, target, objects });
  }
  return groups;
}

export function hasConflict(group: TransferGroup, existing: ReadonlySet<string>) {
  return existing.has(group.target) || group.objects.some(({ dstKey }) => existing.has(dstKey));
}

/** Resolve conflicts against the same manifest the user saw. Never split a
 * folder move into a mix of skipped and deleted originals. */
export function resolveConflicts(
  groups: TransferGroup[],
  existing: Set<string>,
  choice: "skip" | "keep",
  t: CopyTarget,
): TransferGroup[] {
  if (choice === "skip") return groups.filter((group) => !hasConflict(group, existing));

  // Reserve implicit folders too. A numbered folder must never merge with
  // a different group, even when their children have unrelated names.
  const reserved = new Set<string>();
  function reserve(key: string) {
    reserved.add(key);
    for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1)) {
      reserved.add(key.slice(0, i + 1));
    }
  }
  for (const group of groups) reserve(group.target);
  for (const key of existing) reserve(key);
  if (t.srcConnectionId === t.dstConnectionId && t.srcBucket === t.dstBucket) {
    for (const key of t.selectedKeys) reserve(key);
  }
  return groups.map((group) => {
    if (!hasConflict(group, existing)) return group;
    let n = 2;
    let target = numberedName(group.target, n);
    while (reserved.has(target)) target = numberedName(group.target, ++n);
    reserve(target);
    const objects = group.objects.map((o) => ({
      ...o, dstKey: target + o.dstKey.slice(group.target.length),
    }));
    return { ...group, target, objects };
  });
}
