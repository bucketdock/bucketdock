import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import * as ipc from "@/lib/tauri";
import { useAppStore } from "@/store/app-store";
import { useTransfersStore } from "@/store/transfers-store";
import TransferQueue from "./transfer-queue";

vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/lib/tauri", () => ({
  isTauri: () => false,
  transferObjectsTracked: vi.fn(),
  retryMoveCleanupTracked: vi.fn(),
  deleteTracked: vi.fn(),
  uploadFileTracked: vi.fn(),
  downloadFileTracked: vi.fn(),
  cancelTransfer: vi.fn().mockResolvedValue(undefined),
}));

const store = useTransfersStore.getState;

beforeEach(() => {
  vi.clearAllMocks();
  useTransfersStore.setState({ items: [], lastFinished: null, open: false });
  useAppStore.setState({ connections: [{
    id: "c", name: "Team", provider: "aws", region: "us-east-1",
    access_key_id: "example", endpoint: null, bucket_filter: null,
  }] });
});

const file = { connectionId: "c", bucket: "bucket", key: "photos/tree.jpg", name: "tree.jpg" };

it("reveals the actual numbered destination of a completed batch download", async () => {
  const savedPath = "/My Downloads/photos/tree (2).jpg";
  vi.mocked(ipc.downloadFileTracked).mockResolvedValueOnce({
    status: "done", loaded: 4, total: 4, savedPath,
  });
  store().enqueueDownload({ ...file, localPath: file.key, downloadRoot: "/My Downloads" });
  render(<TransferQueue />);
  expect(screen.queryByRole("button", { name: "Reveal in Finder" })).toBeNull();
  const reveal = await screen.findByRole("button", { name: "Reveal in Finder" });
  expect(screen.getByText("tree (2).jpg")).toHaveAttribute("title", savedPath);
  expect(reveal).toHaveAccessibleDescription(savedPath);
  fireEvent.click(reveal);
  await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith(savedPath));
  expect(toast.error).not.toHaveBeenCalled();
});

it("distinguishes copies of the same object saved to different folders", async () => {
  const paths = ["/Downloads/tree.jpg", "/Documents/tree.jpg"];
  for (const savedPath of paths) {
    vi.mocked(ipc.downloadFileTracked).mockResolvedValueOnce({
      status: "done", loaded: 4, total: 4, savedPath,
    });
    store().enqueueDownload({ ...file, localPath: savedPath });
  }
  render(<TransferQueue />);
  for (const path of paths) {
    const reveal = await screen.findByRole("button", { name: "Reveal in Finder", description: path });
    fireEvent.click(reveal);
    await waitFor(() => expect(revealItemInDir).toHaveBeenLastCalledWith(path));
  }
});

it("keeps a single download complete if Finder cannot locate the saved file", async () => {
  const savedPath = "/Downloads/renamed.jpg";
  vi.mocked(ipc.downloadFileTracked).mockResolvedValueOnce({
    status: "done", loaded: 4, total: 4, savedPath,
  });
  vi.mocked(revealItemInDir).mockRejectedValueOnce(new Error("Missing file"));
  store().enqueueDownload({ ...file, localPath: savedPath });
  render(<TransferQueue />);
  expect(await screen.findByText("renamed.jpg")).toHaveAttribute("title", savedPath);
  fireEvent.click(await screen.findByRole("button", { name: "Reveal in Finder" }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Finder")));
  expect(revealItemInDir).toHaveBeenCalledWith(savedPath);
  expect(store().items[0].status).toBe("done");
});

it("only offers Finder for completed downloads with a confirmed path", async () => {
  vi.mocked(ipc.uploadFileTracked).mockResolvedValueOnce({ status: "done", loaded: 4, total: 4 });
  vi.mocked(ipc.downloadFileTracked)
    .mockResolvedValueOnce({ status: "failed", loaded: 0, total: 4 })
    .mockResolvedValueOnce({ status: "cancelled", loaded: 1, total: 4 })
    .mockResolvedValueOnce({ status: "done", loaded: 4, total: 4 });
  store().enqueueUpload({ ...file, localPath: "/original.jpg" });
  store().enqueueDownload({ ...file, localPath: "/failed.jpg" });
  store().enqueueDownload({ ...file, localPath: "/cancelled.jpg" });
  store().enqueueDownload({ ...file, localPath: "/unconfirmed.jpg" });
  render(<TransferQueue />);
  await waitFor(() => {
    expect(store().items.map((item) => item.status)).toEqual(["done", "cancelled", "failed", "done"]);
  });
  expect(screen.queryByRole("button", { name: "Reveal in Finder" })).toBeNull();
});

it("shows the worker limit and cancels waiting files before they reach storage", () => {
  vi.mocked(ipc.uploadFileTracked).mockImplementation(() => new Promise(() => {}));
  for (let i = 0; i < 6; i++) {
    const name = "file-" + i;
    store().enqueueUpload({
      name, key: name, connectionId: "c", bucket: "bucket", localPath: "/" + name, batchId: "batch",
    });
  }
  render(<TransferQueue />);
  expect(screen.getByRole("button", { name: /4 running.*2 queued/ })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Cancel batch" }));
  expect(screen.getAllByText("Cancelling…")).toHaveLength(4);
  expect(screen.getAllByText("cancelled")).toHaveLength(2);
  expect(ipc.cancelTransfer).toHaveBeenCalledTimes(4);
  expect(ipc.uploadFileTracked).toHaveBeenCalledTimes(4);
});

it("keeps partial errors visible and only allows retrying verified move cleanup", async () => {
  vi.mocked(ipc.deleteTracked).mockResolvedValueOnce({
    status: "failed", loaded: 1, total: 2, error: "Source changed",
  });
  vi.mocked(ipc.transferObjectsTracked).mockResolvedValueOnce({
    status: "failed", loaded: 4, total: 4, error: "Cleanup stopped", cleanupId: "receipt",
  });
  vi.mocked(ipc.retryMoveCleanupTracked).mockResolvedValueOnce({ status: "done", loaded: 4, total: 4 });
  store().enqueueDelete({
    connectionId: "c", bucket: "from", name: "Delete pair",
    objects: [{ key: "a", etag: "v1" }, { key: "b", etag: "v2" }],
  });
  store().enqueueMove({
    srcConnectionId: "c", dstConnectionId: "c", srcBucket: "from", dstBucket: "to",
    objects: [{ srcKey: "photo", dstKey: "photo", etag: "v3" }], name: "photo",
  });
  render(<TransferQueue />);
  expect(await screen.findByText("Cleanup stopped")).toBeVisible();
  const clear = screen.getByRole("button", { name: "Clear finished" });
  fireEvent.click(clear);
  expect(screen.getByText(/1 of 2 deletions confirmed/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
  await waitFor(() => expect(store().items[0].status).toBe("done"));
  expect(ipc.retryMoveCleanupTracked).toHaveBeenCalledWith("receipt", expect.any(String));
  expect(ipc.transferObjectsTracked).toHaveBeenCalledTimes(1);
  expect(ipc.deleteTracked).toHaveBeenCalledTimes(1);
  fireEvent.click(clear);
  expect(screen.getByText("Source changed")).toBeVisible();
  expect(screen.queryByText("Move photo")).toBeNull();
});
