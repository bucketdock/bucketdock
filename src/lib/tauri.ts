import { invoke } from "@tauri-apps/api/core";

// ── Types ────────────────────────────────────────────────────────────────────

export type Provider = "aws" | "r2" | "hetzner" | "custom";

export interface Connection {
  id: string;
  name: string;
  provider: Provider;
  endpoint: string | null;
  region: string;
  access_key_id: string;
  bucket_filter: string | null;
}

export interface ConnectionInput {
  name: string;
  provider: Provider;
  endpoint: string | null;
  region: string;
  access_key_id: string;
  secret_access_key: string;
  bucket_filter: string | null;
}

export interface BucketInfo {
  name: string;
  creation_date: string | null;
}

export interface ObjectInfo {
  key: string;
  size: number;
  last_modified: string | null;
  etag: string | null;
  storage_class: string | null;
}

export interface ListPage {
  folders: string[];
  files: ObjectInfo[];
  next_continuation_token: string | null;
}

export interface SearchPage {
  files: ObjectInfo[];
  scanned: number;
  next_continuation_token: string | null;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function call<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    // Tauri commands serialize Rust errors as { kind, message }.
    // Unwrap to a real Error so toasts/UI show a useful string.
    if (err && typeof err === "object") {
      const obj = err as { message?: unknown; kind?: unknown };
      if (typeof obj.message === "string" && obj.message.length > 0) {
        const e = new Error(obj.message);
        if (typeof obj.kind === "string")
          (e as Error & { kind?: string }).kind = obj.kind;
        throw e;
      }
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

// ── Connection commands ───────────────────────────────────────────────────────

export function listConnections(): Promise<Connection[]> {
  return call("list_connections");
}

export function addConnection(input: ConnectionInput): Promise<Connection> {
  return call("add_connection", { input });
}

export function updateConnection(
  id: string,
  input: ConnectionInput,
): Promise<Connection> {
  return call("update_connection", { id, input });
}

export function deleteConnection(id: string): Promise<void> {
  return call("delete_connection", { id });
}

export type ConnectionTest =
  | { count: number }
  | { buckets: { name: string; error: string | null }[] };

export function testConnection(input: ConnectionInput, id?: string): Promise<ConnectionTest> {
  return call("test_connection", { input, id: id ?? null });
}

// ── Bucket commands ───────────────────────────────────────────────────────────

export function listBuckets(connectionId: string): Promise<BucketInfo[]> {
  return call("list_buckets", { connectionId });
}

// ── Object commands ───────────────────────────────────────────────────────────

export function listObjects(
  connectionId: string,
  bucket: string,
  prefix: string,
  continuationToken?: string | null,
): Promise<ListPage> {
  return call("list_objects", {
    connectionId,
    bucket,
    prefix,
    continuationToken: continuationToken ?? null,
  });
}

export function searchObjects(
  connectionId: string,
  bucket: string,
  prefix: string,
  query: string,
  continuationToken: string | null,
): Promise<SearchPage> {
  return call("search_objects", { connectionId, bucket, prefix, query, continuationToken });
}

export function createFolder(
  connectionId: string,
  bucket: string,
  prefix: string,
): Promise<void> {
  return call("create_folder", { connectionId, bucket, prefix });
}

export function renameObject(
  connectionId: string,
  bucket: string,
  oldKey: string,
  newKey: string,
  expectedEtag: string | null,
): Promise<void> {
  return call("rename_object", { connectionId, bucket, oldKey, newKey, expectedEtag });
}

export function getPresignedUrl(
  connectionId: string,
  bucket: string,
  key: string,
  expiresSecs?: number,
): Promise<string> {
  return call("get_presigned_url", {
    connectionId,
    bucket,
    key,
    expiresSecs: expiresSecs ?? 3600,
  });
}

/**
 * Recursively enumerate every regular file under a local directory. Used by
 * the folder upload flow to fan out into the per-file transfer queue so each
 * file gets its own progress row.
 */
export interface LocalFileEntry {
  absolute_path: string;
  relative_path: string;
  size: number;
}
export function walkLocalFiles(localDir: string): Promise<LocalFileEntry[]> {
  return call("walk_local_files", { localDir });
}
export function renamePrefix(
  connectionId: string,
  bucket: string,
  oldPrefix: string,
  newPrefix: string,
): Promise<number> {
  return call("rename_prefix", {
    connectionId,
    bucket,
    oldPrefix,
    newPrefix,
  });
}

export function listKeysUnder(
  connectionId: string,
  bucket: string,
  prefix: string,
): Promise<ObjectInfo[]> {
  return call("list_keys_under", { connectionId, bucket, prefix });
}

export interface ObjectPreview {
  content_type: string | null;
  size: number;
  complete: boolean;
  body_b64: string;
}

export function readObjectPreview(
  connectionId: string,
  bucket: string,
  key: string,
  maxBytes: number,
): Promise<ObjectPreview> {
  return call("read_object_preview", {
    connectionId,
    bucket,
    key,
    maxBytes,
  });
}

/**
 * HEAD a batch of object keys in parallel and return a `key -> Content-Type`
 * map. Keys with no stored Content-Type (or that fail to HEAD) are returned
 * with a `null` value so the caller can distinguish "checked but unknown"
 * from "not yet fetched".
 */
export function headObjectContentTypes(
  connectionId: string,
  bucket: string,
  keys: string[],
): Promise<Record<string, string | null>> {
  return call("head_object_content_types", { connectionId, bucket, keys });
}

export interface ObjectMetadata {
  version_id: string | null;
  expires: string | null;
  redirect: string | null;
  content_type: string | null;
  cache_control: string | null;
  content_disposition: string | null;
  content_encoding: string | null;
  content_language: string | null;
  metadata: Record<string, string>;
  size: number;
  last_modified: string | null;
  etag: string | null;
}

export function getObjectMetadata(
  connectionId: string,
  bucket: string,
  key: string,
): Promise<ObjectMetadata> {
  return call("get_object_metadata", { connectionId, bucket, key });
}

export function updateObjectMetadata(
  connectionId: string,
  bucket: string,
  key: string,
  original: ObjectMetadata,
  metadata: ObjectMetadata,
): Promise<void> {
  return call("update_object_metadata", {
    connectionId,
    bucket,
    key,
    original,
    metadata,
  });
}

// ── Tracked transfer commands ────────────────────────────────────────────────

export function uploadFileTracked(
  connectionId: string,
  bucket: string,
  key: string,
  localPath: string,
  transferId: string,
): Promise<TransferOutcome> {
  return call("upload_file_tracked", {
    connectionId,
    bucket,
    key,
    localPath,
    transferId,
  });
}

export function snapshotDownloadTarget(localPath: string): Promise<string> {
  return call("snapshot_download_target", { localPath });
}

export function downloadFileTracked(
  connectionId: string,
  bucket: string,
  key: string,
  localPath: string,
  transferId: string,
  downloadRoot?: string,
  saveSnapshot?: string,
): Promise<TransferOutcome> {
  return call("download_file_tracked", {
    connectionId,
    bucket,
    key,
    localPath,
    transferId,
    downloadRoot: downloadRoot ?? null,
    saveSnapshot,
  });
}

export interface ObjectTransfer {
  srcKey: string;
  dstKey: string;
  etag?: string | null;
  sourceFolder?: string;
}

export function existingObjects(
  connectionId: string,
  bucket: string,
  keys: string[],
  folders: string[] = [],
): Promise<string[]> {
  return call("existing_objects", { connectionId, bucket, keys, folders });
}

export function transferObjectsTracked(
  srcConnectionId: string,
  srcBucket: string,
  dstConnectionId: string,
  dstBucket: string,
  objects: ObjectTransfer[],
  moveSource: boolean,
  transferId: string,
): Promise<TransferOutcome> {
  return call("transfer_objects_tracked", {
    srcConnectionId,
    srcBucket,
    dstConnectionId,
    dstBucket,
    objects,
    moveSource,
    transferId,
  });
}

export function retryMoveCleanupTracked(cleanupId: string, transferId: string): Promise<TransferOutcome> {
  return call("retry_move_cleanup_tracked", { cleanupId, transferId });
}

export function discardMoveCleanup(cleanupId: string): Promise<void> {
  return call("discard_move_cleanup", { cleanupId });
}

export function cancelTransfer(transferId: string): Promise<void> {
  return call("cancel_transfer", { transferId });
}

export type ReviewedObject = Pick<ObjectInfo, "key" | "etag">;

/** Carry the reviewed version of every key, including folder markers. */
export function deleteTracked(
  connectionId: string,
  bucket: string,
  objects: ReviewedObject[],
  transferId: string,
): Promise<TransferOutcome> {
  return call("delete_tracked", {
    connectionId,
    bucket,
    objects,
    transferId,
  });
}

export interface TransferProgressEvent {
  id: string;
  loaded: number;
  total: number;
}

/** The command result is authoritative even when progress events are missed. */
export interface TransferOutcome {
  status: "done" | "failed" | "cancelled";
  loaded: number;
  total: number;
  error?: string | null;
  cleanupId?: string | null;
  savedPath?: string;
}
