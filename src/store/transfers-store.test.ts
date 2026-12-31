import { describe, it, expect, vi, beforeEach } from "vitest";
import { toast } from "sonner";
import { useAppStore } from "./app-store";
import { save } from "@tauri-apps/plugin-dialog";
import { useTransfersStore } from "@/store/transfers-store";
import * as ipc from "@/lib/tauri";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@/lib/tauri", () => ({
  snapshotDownloadTarget: vi.fn(),
  discardMoveCleanup: vi.fn().mockResolvedValue(undefined),
  retryMoveCleanupTracked: vi.fn(),
  cancelTransfer: vi.fn().mockResolvedValue(undefined),
  uploadFileTracked: vi.fn(() => new Promise(() => {})),
  downloadFileTracked: vi.fn(() => new Promise(() => {})),
  transferObjectsTracked: vi.fn(() => new Promise(() => {})),
  deleteTracked: vi.fn(() => new Promise(() => {})),
}));

const store = useTransfersStore.getState;
const move = {
  srcConnectionId: "c1", srcBucket: "src",
  dstConnectionId: "c2", dstBucket: "dst",
  name: "photos/",
  objects: [
    { srcKey: "photos/", dstKey: "photos/", etag: "v1" },
    { srcKey: "photos/a.jpg", dstKey: "photos/a.jpg", etag: "v2" },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({
    connections: ["c1", "c2"].map((id) => ({
      id, name: id, endpoint: null, region: "us-east-1", provider: "aws" as const,
      access_key_id: "example", bucket_filter: null,
    })),
  });
  useTransfersStore.setState({ items: [], open: false, lastFinished: null });
});

describe("move transfers", () => {
  it("sends a fixed manifest and never deletes in response to progress", () => {
    const id = store().enqueueMove(move);
    expect(ipc.transferObjectsTracked).toHaveBeenCalledWith(
      "c1", "src", "c2", "dst", move.objects, true, id,
    );
    store().applyProgress(id, 100, 100, "done");
    store().applyProgress(id, 0, 0, "running");
    store().applyProgress(id, 100, 100, "done");
    expect(store().items[0].status).toBe("done");
    expect(ipc.deleteTracked).not.toHaveBeenCalled();
  });

  it("rejects an empty plan without touching either location", () => {
    expect(() => store().enqueueMove({ ...move, objects: [] })).toThrow(/no objects/i);
    expect(store().items).toHaveLength(0);
    expect(ipc.transferObjectsTracked).not.toHaveBeenCalled();
    expect(ipc.deleteTracked).not.toHaveBeenCalled();
  });

  it("waits for cancellation acknowledgement and ignores late completion", () => {
    const id = store().enqueueMove(move);
    store().cancel(id);
    expect(ipc.cancelTransfer).toHaveBeenCalledWith(id);
    expect(store().items[0]).toMatchObject({ status: "queued", cancelRequested: true });
    store().applyProgress(id, 0, 0, "running");
    expect(ipc.cancelTransfer).toHaveBeenCalledTimes(2);
    expect(store().items[0]).toMatchObject({ status: "running", cancelRequested: true });
    store().applyProgress(id, 20, 100, "cancelled");
    store().applyProgress(id, 100, 100, "done");
    expect(store().items[0].status).toBe("cancelled");
    expect(ipc.deleteTracked).not.toHaveBeenCalled();
  });

  it("requires a fresh review after a failed move", () => {
    const id = store().enqueueMove(move);
    store().applyProgress(id, 0, 0, "failed", { error: "Source changed" });
    store().retry(id);
    expect(ipc.transferObjectsTracked).toHaveBeenCalledTimes(1);
    expect(store().items[0].error).toBe("Source changed");
  });
});

it("sends only reviewed keys for deletion, including folder markers", () => {
  const objects = ["a.txt", "photos/", "photos/a.jpg"].map((key, i) => ({ key, etag: `v${i}` }));
  const id = store().enqueueDelete({
    connectionId: "c1", bucket: "b", objects, name: "Delete 3 items",
  });
  expect(ipc.deleteTracked).toHaveBeenCalledWith("c1", "b", objects, id);
  store().applyProgress(id, 1, 3, "failed");
  store().retry(id);
  expect(ipc.deleteTracked).toHaveBeenCalledTimes(1);
});

it("keeps the approved download root separate from an object path", () => {
  const id = store().enqueueDownload({
    connectionId: "c1", bucket: "b", key: "photos/a.jpg",
    localPath: "photos/a.jpg", downloadRoot: "/tmp/example", name: "a.jpg",
  });
  expect(ipc.downloadFileTracked).toHaveBeenCalledWith(
    "c1", "b", "photos/a.jpg", "photos/a.jpg", id, "/tmp/example", undefined,
  );
});

it.each([null, " * ", '"*"', " "])("blocks an unverified delete with ETag %j even if the dialog is bypassed", (etag) => {
  expect(() => store().enqueueDelete({
    connectionId: "c1", bucket: "b", objects: [{ key: "new", etag }], name: "Delete",
  })).toThrow(/reviewed/);
  expect(ipc.deleteTracked).not.toHaveBeenCalled();
});

const file = {
  connectionId: "c1", bucket: "b", key: "key", localPath: "/tmp/first", name: "key",
};

it("requires fresh Save approval before retrying a failed replacement", async () => {
  const id = store().enqueueDownload(file);
  store().applyProgress(id, 0, 0, "failed");
  vi.mocked(save).mockResolvedValueOnce(null).mockResolvedValueOnce("/tmp/second");
  await store().retry(id);
  expect(ipc.downloadFileTracked).toHaveBeenCalledTimes(1);
  await store().retry(id);
  expect(ipc.downloadFileTracked).toHaveBeenLastCalledWith(
    "c1", "b", "key", "/tmp/second", expect.any(String), undefined, undefined,
  );
});

it("does not retry uploads or copies after editing the destination in place", async () => {
  const upload = store().enqueueUpload(file);
  const copy = store().enqueueCopy({
    srcConnectionId: "c2", srcBucket: "other", srcKey: "a",
    dstConnectionId: "c1", dstBucket: "b", dstKey: "a", name: "a",
  });
  const state = useAppStore.getState();
  state.updateConnectionLocal({ ...state.connections[0], endpoint: "https://other.invalid" });
  for (const id of [upload, copy]) {
    store().applyProgress(id, 0, 0, "failed");
    await store().retry(id);
  }
  expect(ipc.uploadFileTracked).toHaveBeenCalledTimes(1);
  expect(ipc.transferObjectsTracked).toHaveBeenCalledTimes(1);
});

it("repeats an early cancellation once when deletion is registered", () => {
  const id = store().enqueueDelete({
    connectionId: "c1", bucket: "b", objects: [{ key: "key", etag: "v1" }], name: "Delete",
  });
  store().cancel(id);
  store().applyProgress(id, 0, 1, "running");
  store().applyProgress(id, 0, 1, "running");
  expect(ipc.cancelTransfer).toHaveBeenCalledTimes(2);
  store().applyProgress(id, 0, 1, "cancelled");
  expect(store().items[0].status).toBe("cancelled");
});

it("limits 100 uploads to four workers and dispatches waiting files in order", () => {
  const ids = Array.from({ length: 100 }, (_, i) =>
    store().enqueueUpload({ ...file, key: String(i), batchId: "batch" }),
  );
  expect(ipc.uploadFileTracked).toHaveBeenCalledTimes(4);
  ids.forEach((id, i) => {
    expect(vi.mocked(ipc.uploadFileTracked).mock.calls[i][2]).toBe(String(i));
    store().applyProgress(id, 1, 1, "done");
    expect(ipc.uploadFileTracked).toHaveBeenCalledTimes(Math.min(5 + i, 100));
  });
  expect(store().items.every((item) => item.status === "done")).toBe(true);
});

it("drains the queue from IPC results even if every progress event is missed", async () => {
  const mock = vi.mocked(ipc.uploadFileTracked);
  mock.mockRejectedValueOnce(new Error("offline"));
  for (let i = 0; i < 9; i++) mock.mockResolvedValueOnce({ status: "done", loaded: 4, total: 4 });
  for (let i = 0; i < 10; i++) store().enqueueUpload({ ...file, batchId: "album" });
  await vi.waitFor(() => expect(store().items.filter((t) => t.status === "done")).toHaveLength(9));
  store().clearFinished();
  expect(store().items).toHaveLength(1);
  expect(store().items[0]).toMatchObject({ error: "offline", status: "failed" });
  const old = store().items[0].id;
  store().retryFailed("album");
  expect(mock).toHaveBeenCalledTimes(11);
  store().applyProgress(old, 4, 4, "done");
  expect(store().items[0]).toMatchObject({ status: "queued", batchId: "album" });
});

it("cancels a whole batch without dispatching waiting rows or cancelling another action", () => {
  const ids = Array.from({ length: 10 }, () => store().enqueueUpload({ ...file, batchId: "first" }));
  const next = store().enqueueUpload({ ...file, batchId: "second" });
  store().cancelBatch("first");
  expect(ipc.cancelTransfer).toHaveBeenCalledTimes(4);
  expect(store().items.filter((t) => t.status === "cancelled")).toHaveLength(6);
  expect(store().lastFinished).toBeNull();
  ids.slice(0, 4).forEach((id) => store().applyProgress(id, 0, 0, "cancelled"));
  expect(ipc.uploadFileTracked).toHaveBeenCalledTimes(5);
  expect(ipc.uploadFileTracked).toHaveBeenLastCalledWith("c1", "b", "key", file.localPath, next);
});

it("blocks a waiting delete after the profile is edited", () => {
  const [first] = Array.from({ length: 4 }, () => store().enqueueUpload(file));
  store().enqueueDelete({
    connectionId: "c1", bucket: "b", objects: [{ key: "key", etag: "v1" }], name: "Delete",
  });
  const state = useAppStore.getState();
  state.updateConnectionLocal({ ...state.connections[0] });
  store().applyProgress(first, 1, 1, "done");
  expect(ipc.deleteTracked).not.toHaveBeenCalled();
  expect(store().items[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/changed/) });
});

it("snapshots Save approval before the queued download can begin", async () => {
  const [first] = Array.from({ length: 4 }, () => store().enqueueUpload(file));
  vi.mocked(ipc.snapshotDownloadTarget).mockResolvedValueOnce("original");
  const id = store().enqueueDownload(file);
  expect(ipc.snapshotDownloadTarget).toHaveBeenCalledWith(file.localPath);
  expect(ipc.downloadFileTracked).not.toHaveBeenCalled();
  store().applyProgress(first, 1, 1, "done");
  await vi.waitFor(() => expect(ipc.downloadFileTracked).toHaveBeenCalledWith(
    "c1", "b", "key", file.localPath, id, undefined, "original",
  ));
});

it("retries only pending native cleanup and discards receipts on removal", async () => {
  const id = store().enqueueMove(move);
  store().applyProgress(id, 4, 4, "failed", { error: "1 original retained", cleanupId: "receipt" });
  vi.mocked(ipc.retryMoveCleanupTracked).mockResolvedValueOnce({
    status: "failed", loaded: 4, total: 4, cleanupId: "second", error: "Access denied",
  });
  await store().retry(id);
  expect(ipc.retryMoveCleanupTracked).toHaveBeenCalledWith("receipt", expect.any(String));
  expect(ipc.transferObjectsTracked).toHaveBeenCalledTimes(1);
  store().clearFinished();
  expect(store().items[0]).toMatchObject({ status: "failed", cleanupId: "second" });
  store().remove(store().items[0].id);
  expect(ipc.discardMoveCleanup).toHaveBeenCalledWith("second");
});

it("ignores an obsolete cancellation failure after a native result", async () => {
  vi.mocked(ipc.cancelTransfer).mockRejectedValueOnce(new Error("late response"));
  const id = store().enqueueUpload(file);
  store().cancel(id);
  store().applyProgress(id, 1, 1, "done");
  await Promise.resolve();
  expect(toast.error).not.toHaveBeenCalled();
  expect(store().items[0]).toMatchObject({ status: "done", cancelRequested: false });
});

it("allows a second cancel after the current request fails", async () => {
  vi.mocked(ipc.cancelTransfer).mockRejectedValueOnce(new Error("cancel failed"));
  const id = store().enqueueUpload(file);
  store().applyProgress(id, 1, 10, "running");
  store().cancel(id);
  await Promise.resolve();
  expect(store().items[0].cancelRequested).toBe(false);
  expect(toast.error).toHaveBeenCalledOnce();
  store().cancel(id);
  expect(ipc.cancelTransfer).toHaveBeenCalledTimes(2);
});

it("a late Save snapshot cannot restart a cancelled download", async () => {
  const [first] = Array.from({ length: 4 }, () => store().enqueueUpload(file));
  vi.mocked(ipc.snapshotDownloadTarget).mockResolvedValueOnce("original");
  const download = store().enqueueDownload(file);
  store().cancel(download);
  store().applyProgress(first, 1, 1, "done");
  await Promise.resolve();
  expect(ipc.downloadFileTracked).not.toHaveBeenCalled();
  expect(store().items[0].status).toBe("cancelled");
});
