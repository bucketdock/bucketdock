import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ObjectPreview } from "@/lib/tauri";

const { readPreview, sign, openUrl, failure } = vi.hoisted(() => ({
  readPreview: vi.fn(), sign: vi.fn(), openUrl: vi.fn(), failure: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("sonner", () => ({ toast: { error: failure } }));
vi.mock("@/lib/tauri", () => ({
  readObjectPreview: readPreview,
  getPresignedUrl: sign,
}));

import { FilePreviewModal } from "./file-preview-modal";

function preview(text: string): ObjectPreview {
  return {
    body_b64: btoa(text), content_type: "text/plain",
    complete: true, size: text.length,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  readPreview.mockReset();
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:local");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

it("resets on bucket changes and ignores a previous object's pending response", async () => {
  let resolveOld!: (value: ObjectPreview) => void;
  readPreview.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
  readPreview.mockResolvedValueOnce(preview("New bucket content"));
  const props = { open: true, onClose: vi.fn(), connectionId: "c1", objectKey: "notes.txt" };
  const { rerender } = render(<FilePreviewModal {...props} bucket="old" />);
  rerender(<FilePreviewModal {...props} bucket="new" />);
  expect(await screen.findByText("New bucket content")).toBeInTheDocument();

  await act(async () => { resolveOld(preview("Old bucket content")); });
  expect(screen.queryByText("Old bucket content")).not.toBeInTheDocument();
  expect(screen.getByText("New bucket content")).toBeInTheDocument();
});

it("reloads preview content after closing and reopening the same object", async () => {
  readPreview.mockResolvedValueOnce(preview("Original content"));
  const props = { onClose: vi.fn(), connectionId: "c1", bucket: "bucket", objectKey: "notes.txt" };
  const { rerender } = render(<FilePreviewModal open {...props} />);
  expect(await screen.findByText("Original content")).toBeInTheDocument();
  rerender(<FilePreviewModal open={false} {...props} />);
  readPreview.mockResolvedValueOnce(preview("Updated content"));
  rerender(<FilePreviewModal open {...props} />);
  expect(screen.queryByText("Original content")).not.toBeInTheDocument();
  expect(await screen.findByText("Updated content")).toBeInTheDocument();
  expect(readPreview).toHaveBeenCalledTimes(2);
});

const props = {
  open: true, onClose: vi.fn(), onDownload: vi.fn(), connectionId: "c", bucket: "b",
};

it("closes on a second Space without opening a link or downloading", async () => {
  const user = userEvent.setup();
  readPreview.mockResolvedValueOnce(preview("Some notes"));
  const view = (open: boolean) => (
    <>
      <button>Preview</button>
      <FilePreviewModal {...props} open={open} objectKey="notes.txt" />
    </>
  );
  const { rerender } = render(view(false));
  const opener = screen.getByRole("button", { name: "Preview" });
  opener.focus();
  rerender(view(true));
  const content = await screen.findByText("Some notes");
  expect(document.activeElement).toContainElement(content);
  expect(fireEvent.keyDown(document.activeElement!, { key: " ", repeat: true })).toBe(false);
  expect(props.onClose).not.toHaveBeenCalled();

  await user.keyboard(" ");
  expect(props.onClose).toHaveBeenCalledOnce();
  expect(sign).not.toHaveBeenCalled();
  expect(props.onDownload).not.toHaveBeenCalled();
  rerender(view(false));
  expect(opener).toHaveFocus();
});

it("keeps Space available to media controls and focused actions", async () => {
  const user = userEvent.setup();
  readPreview.mockResolvedValueOnce({ ...preview("media"), content_type: "video/mp4" });
  render(<FilePreviewModal {...props} objectKey="clip.mp4" />);
  const video = await screen.findByLabelText("clip.mp4", { selector: "video" });
  expect(fireEvent.keyDown(video, { key: " " })).toBe(true);
  screen.getByRole("button", { name: "Download" }).focus();
  await user.keyboard(" ");
  expect(props.onDownload).toHaveBeenCalledOnce();
  expect(props.onClose).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(props.onClose).toHaveBeenCalledOnce();
});

it.each([
  ["image.png", "img", "image/png", "png"],
  ["song", "audio", "audio/mpeg", "audio"],
  ["clip.mp4", "video", "application/octet-stream", "video"],
  ["report.pdf", "img", "application/pdf", "%PDF-1.6"],
  ["file.jpg", "img", "binary/octet-stream", "jpg"],
])("previews %s with a local blob that is revoked on close", async (objectKey, tag, type, body) => {
  readPreview.mockResolvedValueOnce({ ...preview(body), content_type: type });
  const { unmount } = render(<FilePreviewModal {...props} objectKey={objectKey} />);
  await waitFor(() => expect(document.querySelector(tag)).toHaveAttribute("src", "blob:local"));
  if (type === "application/pdf") {
    expect(screen.getByText(/first page only/i)).toBeVisible();
    expect(document.querySelector("iframe")).toBeNull();
  }
  expect(sign).not.toHaveBeenCalled();
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:local");
});

it("renders a complete media object above 4 MiB and offers a download on decode failure", async () => {
  const large = preview("x".repeat(4 * 1024 * 1024 + 1));
  readPreview.mockResolvedValueOnce({ ...large, content_type: "video/mp4" });
  render(<FilePreviewModal {...props} objectKey="clip.mp4" />);
  const video = await screen.findByLabelText("clip.mp4", { selector: "video" });
  expect(readPreview).toHaveBeenCalledWith("c", "b", "clip.mp4", 32 * 1024 * 1024);
  expect(vi.mocked(URL.createObjectURL).mock.calls[0][0]).toMatchObject({ size: large.size });
  fireEvent.error(video);
  fireEvent.click(screen.getByText("Download"));
  expect(props.onDownload).toHaveBeenCalledOnce();
  expect(sign).not.toHaveBeenCalled();
});

it("never displays partial media and only signs a link on demand", async () => {
  readPreview.mockResolvedValueOnce({
    ...preview("partial"), content_type: "image/png", size: 33 * 1024 * 1024, complete: false,
  });
  render(<FilePreviewModal {...props} objectKey="big.png" />);
  expect(await screen.findByText(/32 MiB/)).toBeInTheDocument();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(sign).not.toHaveBeenCalled();
  sign.mockResolvedValueOnce("https://example.invalid/?secret");
  openUrl.mockRejectedValueOnce(new Error("secret"));
  fireEvent.click(screen.getByText("Open in browser"));
  await waitFor(() => expect(failure).toHaveBeenCalledOnce());
  expect(sign).toHaveBeenCalledWith("c", "b", "big.png", 300);
  expect(openUrl).toHaveBeenCalledWith("https://example.invalid/?secret");
  expect(failure.mock.calls[0][0]).not.toContain("secret");
  expect(document.body.innerHTML).not.toContain("secret");
});

it("shows HTML as plain text, reports truncation, and does not embed a spoofed PDF", async () => {
  readPreview.mockResolvedValueOnce({ ...preview("<script>"), complete: false });
  const { rerender } = render(<FilePreviewModal {...props} objectKey="note.html" />);
  expect(await screen.findByText("<script>")).toBeInTheDocument();
  expect(screen.getByText(/4 MiB/)).toBeInTheDocument();
  readPreview.mockResolvedValueOnce({ ...preview("<script>"), content_type: "application/pdf" });
  rerender(<FilePreviewModal {...props} objectKey="unsafe.pdf" />);
  expect(await screen.findByText(/PDF header/)).toBeInTheDocument();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(document.querySelector("iframe")).toBeNull();
});

it("keeps the download action when a PDF viewer is unavailable", async () => {
  readPreview.mockResolvedValueOnce({ ...preview("%PDF-1.7"), content_type: "application/pdf" });
  render(<FilePreviewModal {...props} objectKey="manual.pdf" />);
  fireEvent.error(await screen.findByRole("img", { name: /manual.pdf/ }));
  expect(screen.getByRole("status")).toHaveTextContent(/could not be displayed/i);
  expect(screen.getByText("Download")).toBeEnabled();
  expect(sign).not.toHaveBeenCalled();
});
