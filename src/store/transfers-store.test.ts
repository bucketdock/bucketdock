import { describe, it, expect, vi, beforeEach } from "vitest";
import { useAppStore } from "./app-store";
import { save } from "@tauri-apps/plugin-dialog";
import { useTransfersStore } from "@/store/transfers-store";
import * as ipc from "@/lib/tauri";

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@/lib/tauri", () => ({
  cancelTransfer: vi.fn().mockResolvedValue(undefined),
  uploadFileTracked: vi.fn().mockResolvedValue(undefined),
  downloadFileTracked: vi.fn().mockResolvedValue(undefined),
  transferObjectsTracked: vi.fn().mockResolvedValue(undefined),
  deleteTracked: vi.fn().mockResolvedValue(undefined),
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
  useTransfersStore.setState({ items: [], open: false });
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
    store().applyProgress(id, 0, 0, "failed", "Source changed");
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
    "c1", "b", "photos/a.jpg", "photos/a.jpg", id, "/tmp/example",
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
    "c1", "b", "key", "/tmp/second", expect.any(String), undefined,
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
