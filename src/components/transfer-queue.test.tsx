import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import * as ipc from "@/lib/tauri";
import { useAppStore } from "@/store/app-store";
import { useTransfersStore } from "@/store/transfers-store";
import TransferQueue from "./transfer-queue";

vi.mock("@/lib/tauri", () => ({
  isTauri: () => false,
  transferObjectsTracked: vi.fn(),
  retryMoveCleanupTracked: vi.fn(),
  deleteTracked: vi.fn(),
  uploadFileTracked: vi.fn(),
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
