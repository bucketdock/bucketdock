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

describe("delete / mutate commands target the correct backend", () => {
  it("deleteObject sends connectionId/bucket/key — never another bucket", async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    await tauri.deleteObject("conn-1", "buck", "path/to/file.txt");
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("delete_object", {
      connectionId: "conn-1",
      bucket: "buck",
      key: "path/to/file.txt",
    });
  });

  it("deleteObjects forwards the exact key list (no truncation, no merging)", async () => {
    const keys = ["a", "b/c.txt", "d/e/f.bin"];
    await tauri.deleteObjects("conn-1", "buck", keys);
    expect(invokeMock).toHaveBeenCalledWith("delete_objects", {
      connectionId: "conn-1",
      bucket: "buck",
      keys,
    });
    // The wrapper must not mutate the caller's array.
    expect(keys).toEqual(["a", "b/c.txt", "d/e/f.bin"]);
  });

  it("deletePrefix is a separate command from deleteObject", async () => {
    await tauri.deletePrefix("conn-1", "buck", "subdir/");
    expect(invokeMock).toHaveBeenCalledWith("delete_prefix", {
      connectionId: "conn-1",
      bucket: "buck",
      prefix: "subdir/",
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

  it("renameObject and renamePrefix don't get swapped", async () => {
    await tauri.renameObject("c", "b", "old.txt", "new.txt");
    expect(invokeMock).toHaveBeenLastCalledWith("rename_object", {
      connectionId: "c",
      bucket: "b",
      oldKey: "old.txt",
      newKey: "new.txt",
    });
    await tauri.renamePrefix("c", "b", "old/", "new/");
    expect(invokeMock).toHaveBeenLastCalledWith("rename_prefix", {
      connectionId: "c",
      bucket: "b",
      oldPrefix: "old/",
      newPrefix: "new/",
    });
  });

  it("uploadFile and downloadFile keep the local path argument distinct", async () => {
    await tauri.uploadFile("c", "b", "k", "/tmp/local");
    expect(invokeMock).toHaveBeenLastCalledWith("upload_file", {
      connectionId: "c",
      bucket: "b",
      key: "k",
      localPath: "/tmp/local",
    });
    await tauri.downloadFile("c", "b", "k", "/tmp/dst");
    expect(invokeMock).toHaveBeenLastCalledWith("download_file", {
      connectionId: "c",
      bucket: "b",
      key: "k",
      localPath: "/tmp/dst",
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

  it("listObjects sends null continuationToken when omitted", async () => {
    await tauri.listObjects("c", "b", "p/");
    expect(invokeMock).toHaveBeenLastCalledWith("list_objects", {
      connectionId: "c",
      bucket: "b",
      prefix: "p/",
      continuationToken: null,
    });
  });

  it("getPresignedUrl defaults expiresInSecs to 3600", async () => {
    await tauri.getPresignedUrl("c", "b", "k");
    expect(invokeMock).toHaveBeenLastCalledWith("get_presigned_url", {
      connectionId: "c",
      bucket: "b",
      key: "k",
      expiresInSecs: 3600,
    });
  });

  it("getPresignedUrl forwards explicit expiry", async () => {
    await tauri.getPresignedUrl("c", "b", "k", 42);
    expect(invokeMock).toHaveBeenLastCalledWith("get_presigned_url", {
      connectionId: "c",
      bucket: "b",
      key: "k",
      expiresInSecs: 42,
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
