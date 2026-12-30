import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ObjectMetadata } from "@/lib/tauri";

const { getMetadata, updateMetadata, showError } = vi.hoisted(() => ({
  getMetadata: vi.fn(), updateMetadata: vi.fn(), showError: vi.fn(),
}));
vi.mock("@/lib/tauri", () => ({
  getObjectMetadata: getMetadata,
  updateObjectMetadata: updateMetadata,
}));
vi.mock("sonner", () => ({ toast: { error: showError, success: vi.fn() } }));

import { ObjectInfoModal } from "./object-info-modal";

const metadata: ObjectMetadata = {
  version_id: "v1",
  expires: "Wed, 21 Oct 2015 07:28:00 GMT",
  redirect: "/latest",
  size: 123,
  last_modified: null,
  etag: "new-etag",
  content_type: "text/plain",
  cache_control: null,
  content_disposition: null,
  content_encoding: null,
  content_language: null,
  metadata: {},
};

beforeEach(() => {
  getMetadata.mockReset();
  updateMetadata.mockReset();
  showError.mockReset();
});

it("keeps actions outside a long header editor and blocks dismissal while saving", async () => {
  getMetadata.mockResolvedValueOnce({
    ...metadata,
    metadata: Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`field-${n}`, "value"])),
  });
  let finish!: () => void;
  updateMetadata.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
  const onClose = vi.fn();
  render(
    <ObjectInfoModal open mode="edit" onClose={onClose} connectionId="c1"
      bucket="bucket" objectKey={"long-name".repeat(40)} />,
  );
  const input = await screen.findByLabelText("Content-Type");
  expect(input).toHaveFocus();
  expect(screen.getByLabelText("Metadata key 10")).toHaveValue("field-9");
  const save = screen.getByRole("button", { name: "Save" });
  expect(save.closest("footer")?.parentElement).toBe(screen.getByRole("dialog"));
  fireEvent.click(save);
  expect(input).toBeDisabled();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(onClose).toHaveBeenCalledOnce();
});

it("keeps the original snapshot separate and leaves a rejected edit open", async () => {
  getMetadata.mockResolvedValueOnce(metadata);
  updateMetadata.mockRejectedValueOnce(new Error("Object changed"));
  const onClose = vi.fn();
  render(
    <ObjectInfoModal open mode="edit" onClose={onClose} connectionId="c1"
      bucket="bucket" objectKey="notes.txt" />,
  );
  const input = await screen.findByDisplayValue("text/plain");
  fireEvent.change(input, { target: { value: "text/html" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(showError).toHaveBeenCalledWith(expect.stringContaining("Object changed")));
  expect(updateMetadata).toHaveBeenCalledWith(
    "c1", "bucket", "notes.txt", metadata, { ...metadata, content_type: "text/html" },
  );
  expect(input).toHaveValue("text/html");
  expect(onClose).not.toHaveBeenCalled();
});

it("blocks duplicate keys and values without a key instead of discarding metadata", async () => {
  getMetadata.mockResolvedValueOnce({ ...metadata, metadata: { owner: "first" } });
  render(
    <ObjectInfoModal open mode="edit" onClose={vi.fn()} connectionId="c1"
      bucket="bucket" objectKey="notes.txt" />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "+ Add" }));
  const save = screen.getByRole("button", { name: "Save" });
  const key = screen.getAllByPlaceholderText("key")[1];
  fireEvent.change(screen.getAllByPlaceholderText("value")[1], { target: { value: "second" } });
  expect(save).toBeDisabled();
  fireEvent.change(key, { target: { value: "owner" } });
  expect(save).toBeDisabled();
  expect(screen.getByText("Duplicate metadata key")).toBeInTheDocument();
  fireEvent.change(key, { target: { value: "team" } });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(() => expect(updateMetadata).toHaveBeenCalledWith(
    "c1", "bucket", "notes.txt",
    expect.objectContaining({ metadata: { owner: "first" } }),
    expect.objectContaining({ metadata: { owner: "first", team: "second" } }),
  ));
});

it("loads metadata for the new connection and ignores a stale failure", async () => {
  let rejectOld!: (error: Error) => void;
  getMetadata.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectOld = reject; }));
  getMetadata.mockResolvedValueOnce(metadata);
  const props = { open: true, onClose: vi.fn(), bucket: "bucket", objectKey: "notes.txt" };
  const { rerender } = render(<ObjectInfoModal {...props} connectionId="old" />);
  rerender(<ObjectInfoModal {...props} connectionId="new" />);
  expect(await screen.findByText("new-etag")).toBeInTheDocument();
  expect(getMetadata).toHaveBeenLastCalledWith("new", "bucket", "notes.txt");

  await act(async () => { rejectOld(new Error("old request failed")); });
  expect(props.onClose).not.toHaveBeenCalled();
  expect(showError).not.toHaveBeenCalled();
  expect(screen.getByText("new-etag")).toBeInTheDocument();
});

it("uses the latest close handler without reloading metadata on parent renders", async () => {
  let rejectLoad!: (error: Error) => void;
  getMetadata.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectLoad = reject; }));
  const props = { open: true, connectionId: "c1", bucket: "bucket", objectKey: "notes.txt" };
  const firstClose = vi.fn();
  const nextClose = vi.fn();
  const { rerender } = render(<ObjectInfoModal {...props} onClose={firstClose} />);
  rerender(<ObjectInfoModal {...props} onClose={nextClose} />);
  expect(getMetadata).toHaveBeenCalledTimes(1);

  await act(async () => { rejectLoad(new Error("request failed")); });
  expect(firstClose).not.toHaveBeenCalled();
  expect(nextClose).toHaveBeenCalledTimes(1);
  expect(showError).toHaveBeenCalledTimes(1);
});
