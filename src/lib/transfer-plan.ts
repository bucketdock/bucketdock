import { selfCopyReason, targetKey, numberedName, type CopyTarget } from "./copy-targets";
import { listKeysUnder, type ObjectTransfer } from "./tauri";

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

export async function planTransfer(
  t: CopyTarget,
  active: () => boolean,
  sourceEtags?: ReadonlyMap<string, string | null>,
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
    const objects = entries.map(({ key, etag }) => {
      if (!key.startsWith(source)) throw new Error("Unexpected object outside the selected folder.");
      // Folder markers, including empty nested folders, are real objects.
      return {
        srcKey: key,
        dstKey: target + key.slice(source.length),
        etag,
        sourceFolder: source.endsWith("/") ? source : undefined,
      };
    });
    groups.push({ source, target, objects });
  }
  return groups;
}

/** Resolve conflicts against the same manifest the user saw. Never split a
 * folder move into a mix of skipped and deleted originals. */
export function resolveConflicts(
  groups: TransferGroup[],
  existing: Set<string>,
  choice: "skip" | "keep",
): TransferGroup[] {
  const reserved = new Set(groups.flatMap((g) => g.objects.map((o) => o.dstKey)));
  const result: TransferGroup[] = [];
  for (const group of groups) {
    if (!group.objects.some((o) => existing.has(o.dstKey))) {
      result.push(group);
      continue;
    }
    if (choice === "skip") continue;
    let n = 2;
    for (;;) {
      const target = numberedName(group.target, n++);
      const objects = group.objects.map((o) => ({
        ...o, dstKey: target + o.dstKey.slice(group.target.length),
      }));
      if (objects.some((o) => reserved.has(o.dstKey) || existing.has(o.dstKey))) continue;
      for (const o of objects) reserved.add(o.dstKey);
      result.push({ ...group, target, objects });
      break;
    }
  }
  return result;
}
