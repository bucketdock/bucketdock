import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock @tauri-apps/api/core BEFORE importing the module under test so the
// `invoke` import is replaced. This lets us assert what command and what
// argument shape every wrapper sends to the backend — critical because a
// silent typo would let the frontend "delete" or "create" the wrong key.
const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import * as tauri from "./tauri";

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
});

it("tests the draft with an optional saved profile identifier", async () => {
  const input: tauri.ConnectionInput = {
    name: "Draft", provider: "aws", access_key_id: "key", secret_access_key: "",
    endpoint: null, region: "eu-west-1", bucket_filter: "photos",
  };
  await tauri.testConnection(input, "saved");
  expect(invokeMock).toHaveBeenLastCalledWith("test_connection", { input, id: "saved" });
  const fresh = { ...input, secret_access_key: "new" };
  await tauri.testConnection(fresh);
  expect(invokeMock).toHaveBeenLastCalledWith("test_connection", { input: fresh, id: null });
});

describe("delete / mutate commands target the correct backend", () => {
  it("only sends the reviewed keys and their ETags to the tracked delete command", async () => {
    const objects = [
      { key: "photos/", etag: "marker" },
      { key: "photos/a.jpg", etag: "image" },
    ];
    await tauri.deleteTracked("conn-1", "buck", objects, "tx-1");
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("delete_tracked", {
      connectionId: "conn-1",
      bucket: "buck",
      objects,
      transferId: "tx-1",
    });
  });

  it("checks implicit folders as well as exact destinations", async () => {
    await tauri.existingObjects("c1", "bucket", ["folder/file"], ["folder/"]);
    expect(invokeMock).toHaveBeenCalledWith("existing_objects", {
      connectionId: "c1", bucket: "bucket", keys: ["folder/file"], folders: ["folder/"],
    });
  });

  it("createFolder targets create_folder", async () => {
    await tauri.createFolder("conn", "b", "new/");
    expect(invokeMock).toHaveBeenCalledWith("create_folder", {
      connectionId: "conn",
      bucket: "b",
      prefix: "new/",
    });
  });

  it("sends the original metadata snapshot alongside the requested changes", async () => {
    const original: tauri.ObjectMetadata = {
      version_id: "v1", etag: "original", size: 12, last_modified: null,
      expires: null, redirect: "/other", metadata: { owner: "team" },
      content_type: "text/plain", cache_control: null, content_disposition: null,
      content_encoding: null, content_language: null,
    };
    const metadata = { ...original, cache_control: "no-store" };
    await tauri.updateObjectMetadata("c", "bucket", "notes", original, metadata);
    expect(invokeMock).toHaveBeenCalledWith("update_object_metadata", {
      connectionId: "c", bucket: "bucket", key: "notes", original, metadata,
    });
  });

  it("renameObject and renamePrefix don't get swapped", async () => {
    await tauri.renameObject("c", "b", "old.txt", "new.txt", "v1");
    expect(invokeMock).toHaveBeenLastCalledWith("rename_object", {
      connectionId: "c",
      bucket: "b",
      oldKey: "old.txt",
      newKey: "new.txt",
      expectedEtag: "v1",
    });
    await tauri.renamePrefix("c", "b", "old/", "new/");
    expect(invokeMock).toHaveBeenLastCalledWith("rename_prefix", {
      connectionId: "c",
      bucket: "b",
      oldPrefix: "old/",
      newPrefix: "new/",
    });
  });

  it("tracked transfers carry a dedicated transferId", async () => {
    await tauri.uploadFileTracked("c", "b", "k", "/tmp/x", "tx-1");
    expect(invokeMock).toHaveBeenLastCalledWith("upload_file_tracked", {
      connectionId: "c",
      bucket: "b",
      key: "k",
      localPath: "/tmp/x",
      transferId: "tx-1",
    });
    await tauri.downloadFileTracked("c", "b", "k", "folder/k", "tx-3", "/tmp/dst");
    expect(invokeMock).toHaveBeenLastCalledWith("download_file_tracked", {
      connectionId: "c",
      bucket: "b",
      key: "k",
      localPath: "folder/k",
      transferId: "tx-3",
      downloadRoot: "/tmp/dst",
    });
    const objects = [{ srcKey: "k1", dstKey: "k2", etag: "v1" }];
    await tauri.transferObjectsTracked("c1", "b1", "c2", "b2", objects, true, "tx-2");
    expect(invokeMock).toHaveBeenLastCalledWith("transfer_objects_tracked", {
      srcConnectionId: "c1",
      srcBucket: "b1",
      objects,
      dstConnectionId: "c2",
      dstBucket: "b2",
      moveSource: true,
      transferId: "tx-2",
    });
    await tauri.cancelTransfer("tx-2");
    expect(invokeMock).toHaveBeenLastCalledWith("cancel_transfer", {
      transferId: "tx-2",
    });
  });

  it("passes the approved Save snapshot through the download command", async () => {
    invokeMock.mockResolvedValueOnce("original");
    const snapshot = await tauri.snapshotDownloadTarget("/tmp/file");
    expect(invokeMock).toHaveBeenLastCalledWith("snapshot_download_target", { localPath: "/tmp/file" });
    await tauri.downloadFileTracked("c", "b", "key", "/tmp/file", "tx", undefined, snapshot);
    expect(invokeMock).toHaveBeenLastCalledWith("download_file_tracked", {
      connectionId: "c", bucket: "b", key: "key", localPath: "/tmp/file",
      transferId: "tx", downloadRoot: null, saveSnapshot: "original",
    });
  });

  it("retries cleanup by receipt without sending a new manifest", async () => {
    const result = { status: "failed", error: "Access denied", loaded: 0, total: 0, cleanupId: "retry" };
    invokeMock.mockResolvedValueOnce(result);
    await expect(tauri.retryMoveCleanupTracked("receipt", "tx")).resolves.toEqual(result);
    expect(invokeMock).toHaveBeenLastCalledWith("retry_move_cleanup_tracked", {
      cleanupId: "receipt", transferId: "tx",
    });
    await tauri.discardMoveCleanup("retry");
    expect(invokeMock).toHaveBeenLastCalledWith("discard_move_cleanup", { cleanupId: "retry" });
  });

  it("listObjects sends null continuationToken when omitted", async () => {
    await tauri.listObjects("c", "b", "p/");
    expect(invokeMock).toHaveBeenLastCalledWith("list_objects", {
      connectionId: "c",
      bucket: "b",
      prefix: "p/",
      continuationToken: null,
    });
  });

  it("round trips opaque listing tokens without interpreting them as paths", async () => {
    const page = { folders: ["p/dir/"], files: [], next_continuation_token: "next+token==" };
    invokeMock.mockResolvedValueOnce(page);
    await expect(tauri.listObjects("c", "b", "p/", "abc/xyz+=")).resolves.toEqual(page);
    expect(invokeMock).toHaveBeenLastCalledWith("list_objects", {
      connectionId: "c", bucket: "b", prefix: "p/", continuationToken: "abc/xyz+=",
    });
  });

  it("keeps the search scope, query and opaque cursor separate", async () => {
    const page = { files: [], scanned: 1000, next_continuation_token: "more==" };
    invokeMock.mockResolvedValueOnce(page);
    await expect(tauri.searchObjects("c", "b", "p/", "a+b/", "abc/xyz+=")).resolves.toEqual(page);
    expect(invokeMock).toHaveBeenLastCalledWith("search_objects", {
      connectionId: "c", bucket: "b", prefix: "p/", query: "a+b/", continuationToken: "abc/xyz+=",
    });
  });

  it("getPresignedUrl defaults expiresSecs to 3600", async () => {
    await tauri.getPresignedUrl("c", "b", "k");
    expect(invokeMock).toHaveBeenLastCalledWith("get_presigned_url", {
      connectionId: "c",
      bucket: "b",
      key: "k",
      expiresSecs: 3600,
    });
  });

  it("getPresignedUrl forwards explicit expiry", async () => {
    await tauri.getPresignedUrl("c", "b", "k", 42);
    expect(invokeMock).toHaveBeenLastCalledWith("get_presigned_url", {
      connectionId: "c",
      bucket: "b",
      key: "k",
      expiresSecs: 42,
    });
  });

  it("walkLocalFiles and headObjectContentTypes route to the right backend commands", async () => {
    await tauri.walkLocalFiles("/tmp/tree");
    expect(invokeMock).toHaveBeenLastCalledWith("walk_local_files", {
      localDir: "/tmp/tree",
    });

    await tauri.headObjectContentTypes("c", "b", ["a", "b/c"]);
    expect(invokeMock).toHaveBeenLastCalledWith("head_object_content_types", {
      connectionId: "c",
      bucket: "b",
      keys: ["a", "b/c"],
    });
  });
});

describe("error normalization", () => {
  it("unwraps Tauri's {kind, message} into a real Error", async () => {
    invokeMock.mockRejectedValueOnce({ kind: "S3", message: "AccessDenied" });
    await expect(tauri.listBuckets("c")).rejects.toThrow("AccessDenied");
  });

  it("preserves the kind discriminator on the thrown error", async () => {
    invokeMock.mockRejectedValueOnce({
      kind: "Keyring",
      message: "missing secret",
    });
    try {
      await tauri.listBuckets("c");
      throw new Error("expected to throw");
    } catch (err) {
      const e = err as Error & { kind?: string };
      expect(e.message).toBe("missing secret");
      expect(e.kind).toBe("Keyring");
    }
  });

  it("falls back to stringifying truly opaque errors", async () => {
    invokeMock.mockRejectedValueOnce("plain string error");
    await expect(tauri.listBuckets("c")).rejects.toThrow("plain string error");
  });

  it("falls back to stringifying object-shaped errors without a message", async () => {
    invokeMock.mockRejectedValueOnce({ detail: "opaque" });
    await expect(tauri.listBuckets("c")).rejects.toThrow("[object Object]");
  });
});

describe("isTauri environment check", () => {
  it("returns false when Tauri internals are absent", () => {
    expect(tauri.isTauri()).toBe(false);
  });

  it("returns true when __TAURI_INTERNALS__ is present on window", () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
    });

    expect(tauri.isTauri()).toBe(true);

    // Cleanup avoids leaking globals between tests.
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  });
});
