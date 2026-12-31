import { describe, it, expect, vi, beforeEach, onTestFinished } from "vitest";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// ── Tauri command mocks ──────────────────────────────────────────────────────
//
// ObjectBrowser drives `listObjects` for both the top-level listing and the
// inline disclosure-triangle expansion. Other Tauri commands are stubbed so
// the component can mount in jsdom without touching the desktop shell.

const isTauriMock = vi.fn(() => false);
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
const listObjectsMock = vi.fn();
const searchObjectsMock = vi.fn();
const readObjectPreviewMock = vi.fn();
const getObjectMetadataMock = vi.fn();
const renameObjectMock = vi.fn();
const renamePrefixMock = vi.fn();
const headObjectContentTypesMock = vi.fn().mockResolvedValue({});
const listKeysUnderMock = vi.fn().mockResolvedValue([]);
const walkLocalFilesMock = vi.fn().mockResolvedValue([]);

vi.mock("@/lib/tauri", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/tauri")>("@/lib/tauri");
  return {
    ...actual,
    listObjects: (...args: unknown[]) => listObjectsMock(...args),
    searchObjects: (...args: unknown[]) => searchObjectsMock(...args),
    readObjectPreview: (...args: unknown[]) => readObjectPreviewMock(...args),
    listBuckets: async () => [{ name: "my-bucket", creation_date: null }],
    getObjectMetadata: (...args: unknown[]) => getObjectMetadataMock(...args),
    renameObject: (...args: unknown[]) => renameObjectMock(...args),
    renamePrefix: (...args: unknown[]) => renamePrefixMock(...args),
    headObjectContentTypes: (...args: unknown[]) =>
      headObjectContentTypesMock(...args),
    listKeysUnder: (...args: unknown[]) => listKeysUnderMock(...args),
    walkLocalFiles: (...args: unknown[]) => walkLocalFilesMock(...args),
    isTauri: () => isTauriMock(),
  };
});

const enqueueUploadMock = vi.fn();
const enqueueDownloadMock = vi.fn();
const enqueueDeleteMock = vi.fn();
const subscribeMock = vi.fn();
let pendingItems: { batchId: string; status: string }[] = [];
vi.mock("@/store/transfers-store", () => ({
  useTransfersStore: Object.assign(
    (selector: (s: { enqueueUpload: () => void }) => unknown) =>
      selector({ enqueueUpload: enqueueUploadMock }),
    {
      getState: () => ({
        items: pendingItems,
        enqueueUpload: enqueueUploadMock,
        enqueueDownload: enqueueDownloadMock,
        enqueueCopy: () => {},
        enqueueDelete: enqueueDeleteMock,
      }),
      subscribe: (listener: unknown) => subscribeMock(listener),
    },
  ),
}));

// Stub the Tauri dialog plugin so the file/folder pickers resolve to
// deterministic paths in tests.
const dialogOpenMock = vi.fn();
const dialogSaveMock = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => dialogOpenMock(...args),
  save: (...args: unknown[]) => dialogSaveMock(...args),
}));

const toastErrorMock = vi.fn();
const toastSuccessMock = vi.fn();
const toastLoadingMock = vi.fn();
const toastDismissMock = vi.fn();
const toastMessageMock = vi.fn();
vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
    loading: (...args: unknown[]) => toastLoadingMock(...args),
    dismiss: (...args: unknown[]) => toastDismissMock(...args),
    message: (...args: unknown[]) => toastMessageMock(...args),
  },
}));

import { useAppStore } from "@/store/app-store";
import { useBucketSearch } from "@/components/bucket-search";
import ObjectBrowser, { folderDisplayName } from "@/components/object-browser";

function seedStore(prefix = "") {
  useAppStore.setState({
    connections: [
      {
        id: "c1",
        name: "Test",
        provider: "aws",
        endpoint: null,
        region: "us-east-1",
        access_key_id: "AKIA",
        bucket_filter: null,
      },
    ],
    selectedConnectionId: "c1",
    selectedBucket: "my-bucket",
    prefix,
    back: [],
    forward: [],
    buckets: {
      c1: ["my-bucket", "another", "other-bucket", "another-bucket"]
        .map((name) => ({ name, creation_date: null })),
    },
  });
}

beforeEach(() => {
  isTauriMock.mockReturnValue(false);
  pendingItems = [];
  listObjectsMock.mockReset();
  searchObjectsMock.mockReset();
  readObjectPreviewMock.mockReset().mockResolvedValue({
    content_type: "text/plain", body_b64: btoa("Preview text"), size: 12, complete: true,
  });
  getObjectMetadataMock.mockReset();
  renameObjectMock.mockReset();
  renamePrefixMock.mockReset();
  headObjectContentTypesMock.mockReset();
  headObjectContentTypesMock.mockResolvedValue({});
  listKeysUnderMock.mockReset();
  listKeysUnderMock.mockResolvedValue([]);
  walkLocalFilesMock.mockReset();
  walkLocalFilesMock.mockResolvedValue([]);
  enqueueUploadMock.mockReset();
  enqueueDownloadMock.mockReset();
  enqueueDeleteMock.mockReset();
  subscribeMock.mockReset();
  subscribeMock.mockReturnValue(() => {});
  dialogOpenMock.mockReset();
  dialogSaveMock.mockReset();
  toastErrorMock.mockReset();
  toastSuccessMock.mockReset();
  toastLoadingMock.mockReset();
  toastDismissMock.mockReset();
  toastMessageMock.mockReset();
  window.localStorage.clear();
  seedStore();

  // Default tree:
  //   /            -> photos/, report.pdf
  //   /photos/     -> photos/2024/, photos/cover.jpg
  //   /photos/2024 -> (empty)
  listObjectsMock.mockImplementation(
    async (_c: string, _b: string, prefix: string) => {
      if (prefix === "") {
        return {
          folders: ["photos/"],
          files: [
            {
              key: "report.pdf",
              size: 1024,
              last_modified: null,
              etag: "report-v1",
              storage_class: null,
            },
          ],
        };
      }
      if (prefix === "photos/") {
        return {
          folders: ["photos/2024/"],
          files: [
            {
              key: "photos/cover.jpg",
              size: 2048,
              last_modified: null,
              etag: "cover-v1",
              storage_class: null,
            },
          ],
        };
      }
      return { folders: [], files: [] };
    },
  );
});

function finishUpload(key: string, batchId?: string, status = "done") {
  const listener = subscribeMock.mock.lastCall![0];
  const lastFinished = {
    id: key, kind: "upload", status, batchId,
    params: { connectionId: "c1", bucket: "my-bucket", key },
  };
  listener({ lastFinished }, { lastFinished: null });
}

// Model an upload finishing while the browser is still open.
async function refreshInBackground(key = "other.jpg") {
  vi.useFakeTimers();
  try {
    await act(async () => {
      finishUpload(key);
      await vi.advanceTimersByTimeAsync(200);
    });
  } finally {
    vi.useRealTimers();
  }
}

describe("folderDisplayName", () => {
  it("returns the leaf folder name relative to a parent prefix", () => {
    expect(folderDisplayName("photos/", "")).toBe("photos");
    expect(folderDisplayName("photos/2024/", "photos/")).toBe("2024");
  });
});

describe("ObjectBrowser top toolbar", () => {
  it("drops checked rows that were replaced during a background refresh", async () => {
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByLabelText("Select report.pdf"));
    listObjectsMock.mockResolvedValueOnce({
      folders: [], files: [{ key: "report.pdf", size: 1024, etag: "report-v2" }],
    });
    await refreshInBackground();
    expect(screen.getByLabelText("Select report.pdf")).not.toBeChecked();
    expect(screen.queryByTestId("selection-count")).not.toBeInTheDocument();
  });

  it("removes actionable stale rows after a failed refresh and recovers on retry", async () => {
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByLabelText("Select report.pdf"));
    listObjectsMock.mockRejectedValueOnce(new Error("Access denied"));
    await refreshInBackground();
    expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();
    expect(screen.queryByTestId("selection-count")).not.toBeInTheDocument();
    expect(screen.getByText("Access denied")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText("Select report.pdf")).not.toBeChecked();
  });

  it("rejects stale children when a folder is expanded in two different buckets", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    const first = await screen.findByTestId("disclosure-photos/");
    let finishOld!: (page: { folders: string[]; files: [] }) => void;
    listObjectsMock.mockImplementationOnce(() => new Promise((resolve) => {
      finishOld = resolve;
    }));
    await user.click(first);
    await act(async () => { useAppStore.getState().selectBucket("another"); });
    const second = await screen.findByTestId("disclosure-photos/");
    let finishNew!: (page: { folders: string[]; files: [] }) => void;
    listObjectsMock.mockImplementationOnce(() => new Promise((resolve) => {
      finishNew = resolve;
    }));
    await user.click(second);
    await act(async () => { finishOld({ folders: ["photos/old/"], files: [] }); });
    expect(screen.queryByText("old")).not.toBeInTheDocument();
    await act(async () => { finishNew({ folders: ["photos/new/"], files: [] }); });
    expect(await screen.findByText("new")).toBeVisible();
  });

  it("discards a pending destructive dialog when the active profile changes", async () => {
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("report.pdf"));
    fireEvent.click(screen.getByText("Delete"));
    expect(await screen.findByRole("dialog")).toBeVisible();
    await act(async () => {
      const state = useAppStore.getState();
      state.updateConnectionLocal({ ...state.connections[0], region: "eu-west-1" });
      state.selectBucket("my-bucket");
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(enqueueDeleteMock).not.toHaveBeenCalled();
  });

  it("clears old rows and expanded folders while a new bucket loads", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    await screen.findByText("cover.jpg");

    let resolveListing!: (page: { folders: string[]; files: [] }) => void;
    listObjectsMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveListing = resolve;
    }));
    await act(async () => {
      useAppStore.getState().selectBucket("other-bucket");
    });
    expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();
    expect(screen.queryByText("cover.jpg")).not.toBeInTheDocument();

    await act(async () => { resolveListing({ folders: ["photos/"], files: [] }); });
    expect(await screen.findByTestId("disclosure-photos/")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("cover.jpg")).not.toBeInTheDocument();
  });

  it("ignores a failed listing from a bucket that is no longer selected", async () => {
    let rejectListing!: (error: Error) => void;
    listObjectsMock.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectListing = reject;
    }));
    render(<ObjectBrowser />);
    await act(async () => {
      useAppStore.getState().selectBucket(null);
    });
    await act(async () => { rejectListing(new Error("outdated listing")); });
    expect(toastErrorMock).not.toHaveBeenCalled();

    await act(async () => {
      useAppStore.getState().selectBucket("other-bucket");
    });
    expect(await screen.findByText("report.pdf")).toBeInTheDocument();
  });

  it("shows back and forward buttons that are disabled at history root", async () => {
    render(<ObjectBrowser />);
    await screen.findByRole("button", { name: "Back" });
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forward" })).toBeDisabled();
  });

  it("switches from no bucket to a bucket without runtime hook-order errors", async () => {
    seedStore();
    useAppStore.setState({ selectedBucket: null });

    render(<ObjectBrowser />);

    await act(async () => {
      useAppStore.setState({ selectedBucket: "my-bucket" });
    });

    expect(await screen.findByText("report.pdf")).toBeInTheDocument();
  });

  it("renders the bucket name as the current folder when at root", async () => {
    render(<ObjectBrowser />);
    expect(await screen.findByTestId("current-folder-name")).toHaveTextContent(
      "my-bucket",
    );
  });

  it("renders the leaf folder as the current folder name when inside a prefix", async () => {
    seedStore("photos/2024/");
    render(<ObjectBrowser />);
    expect(await screen.findByTestId("current-folder-name")).toHaveTextContent(
      "2024",
    );
  });

  it("back/forward buttons traverse the navigation history", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    // Drill into photos/ via the store helper (simulating a row double-click)
    // — exactly how the component triggers history pushes in production.
    await act(async () => {
      useAppStore.getState().navigateInto("photos/");
    });
    await waitFor(() =>
      expect(screen.getByTestId("current-folder-name")).toHaveTextContent(
        "photos",
      ),
    );

    const back = screen.getByRole("button", { name: "Back" });
    expect(back).not.toBeDisabled();
    await user.click(back);

    expect(screen.getByTestId("current-folder-name")).toHaveTextContent(
      "my-bucket",
    );
    const forward = screen.getByRole("button", { name: "Forward" });
    expect(forward).not.toBeDisabled();
    await user.click(forward);
    expect(screen.getByTestId("current-folder-name")).toHaveTextContent(
      "photos",
    );
  });

  it("filter matches loaded subfolder rows and nested files", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await user.click(await screen.findByTestId("disclosure-photos/"));
    await screen.findByText("2024");
    await screen.findByText("cover.jpg");

    const filter = screen.getByLabelText("Filter");
    await user.type(filter, "2024");
    expect(screen.getByText("photos")).toBeInTheDocument();
    expect(screen.getByText("2024")).toBeInTheDocument();
    expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();

    await user.clear(filter);
    await user.type(filter, "cover.jpg");
    expect(screen.getByText("photos")).toBeInTheDocument();
    expect(screen.getByText("cover.jpg")).toBeInTheDocument();
  });
});

describe("ObjectBrowser bottom path bar", () => {
  it("renders the bucket and each prefix segment as clickable crumbs", async () => {
    seedStore("photos/2024/");
    render(<ObjectBrowser />);
    const bar = await screen.findByTestId("path-bar");
    expect(bar).toHaveTextContent("my-bucket");
    expect(bar).toHaveTextContent("photos");
    expect(bar).toHaveTextContent("2024");
  });

  it("clicking a path-bar crumb navigates back to that level", async () => {
    seedStore("photos/2024/");
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    const bar = await screen.findByTestId("path-bar");

    // Click the bucket crumb to jump to the root.
    const bucketCrumb = await screen.findByRole("button", {
      name: "my-bucket",
    });
    expect(bar).toContainElement(bucketCrumb);
    await user.click(bucketCrumb);

    await waitFor(() => expect(useAppStore.getState().prefix).toBe(""));
  });
});

describe("ObjectBrowser folder disclosure triangle", () => {
  it.each([
    ["cover.jpg", "new.jpg", "photos/cover.jpg", "photos/new.jpg", renameObjectMock],
    ["2024", "2025", "photos/2024/", "photos/2025/", renamePrefixMock],
  ] as const)("renames expanded %s inside its actual parent", async (name, value, from, to, command) => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    fireEvent.contextMenu(await screen.findByText(name));
    await user.click(screen.getByText("Rename"));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("button", { name: "Rename" })).toBeDisabled();
    fireEvent.change(dialog.getByDisplayValue(name), { target: { value } });
    expect(dialog.getByText(`my-bucket/${to}`)).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "Rename" }));
    if (command === renameObjectMock) {
      expect(command).toHaveBeenCalledWith("c1", "my-bucket", from, to, "cover-v1");
    } else {
      expect(command).toHaveBeenCalledWith("c1", "my-bucket", from, to);
    }
    expect(screen.getByTestId("disclosure-photos/")).toHaveAttribute("aria-expanded", "true");
    expect(listObjectsMock).toHaveBeenLastCalledWith("c1", "my-bucket", "photos/");
  });

  it("expanding a folder fetches and renders its children indented", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    // Wait for top-level listing to render the photos/ folder.
    const triangle = await screen.findByTestId("disclosure-photos/");
    expect(triangle).toHaveAttribute("aria-expanded", "false");

    await user.click(triangle);

    await waitFor(() =>
      expect(listObjectsMock).toHaveBeenCalledWith(
        "c1",
        "my-bucket",
        "photos/",
      ),
    );
    // Child folder (photos/2024/) and child file (photos/cover.jpg) appear.
    await screen.findByText("2024");
    await screen.findByText("cover.jpg");
    expect(screen.getByTestId("disclosure-photos/")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("collapsing a folder hides its child rows", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const triangle = await screen.findByTestId("disclosure-photos/");
    await user.click(triangle);
    await screen.findByText("cover.jpg");

    await user.click(screen.getByTestId("disclosure-photos/"));
    await waitFor(() =>
      expect(screen.queryByText("cover.jpg")).not.toBeInTheDocument(),
    );
  });

  it("does not navigate when the disclosure triangle is clicked", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const triangle = await screen.findByTestId("disclosure-photos/");
    await user.click(triangle);

    // Prefix must remain at root; the triangle expands inline only.
    expect(useAppStore.getState().prefix).toBe("");
  });

  it("renders an Empty placeholder for a folder with no children", async () => {
    const user = userEvent.setup();
    seedStore("photos/");
    render(<ObjectBrowser />);

    // photos/ contains a 2024/ folder — expand it to see the empty marker.
    const triangle = await screen.findByTestId("disclosure-photos/2024/");
    await user.click(triangle);
    await screen.findByText("Empty");
  });
});

describe("ObjectBrowser upload split button", () => {
  it("opens the upload menu when the Upload button is clicked", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const trigger = await screen.findByTestId("upload-button");
    await user.click(trigger);

    expect(screen.getByTestId("upload-menu")).toBeInTheDocument();
    expect(screen.getByTestId("upload-files")).toBeInTheDocument();
    expect(screen.getByTestId("upload-folder")).toBeInTheDocument();
  });

  it("queues each picked file as a tracked upload", async () => {
    const user = userEvent.setup();
    dialogOpenMock.mockResolvedValueOnce([
      "/Users/me/a.txt",
      "/Users/me/b.txt",
    ]);
    render(<ObjectBrowser />);

    await user.click(await screen.findByTestId("upload-button"));
    await user.click(screen.getByTestId("upload-files"));

    await waitFor(() => expect(enqueueUploadMock).toHaveBeenCalledTimes(2));
    const batch = enqueueUploadMock.mock.calls[0][0].batchId;
    expect(batch).toBeTruthy();
    expect(enqueueUploadMock.mock.calls[1][0].batchId).toBe(batch);
    expect(enqueueUploadMock.mock.calls[0][0]).toMatchObject({
      connectionId: "c1",
      bucket: "my-bucket",
      key: "a.txt",
      localPath: "/Users/me/a.txt",
      name: "a.txt",
    });
    expect(enqueueUploadMock.mock.calls[1][0]).toMatchObject({
      key: "b.txt",
      localPath: "/Users/me/b.txt",
    });
  });

  it("groups picked files even when the webview lacks randomUUID", async () => {
    vi.stubGlobal("crypto", {});
    try {
      const user = userEvent.setup();
      dialogOpenMock.mockResolvedValueOnce(["/a.txt", "/b.txt"]);
      render(<ObjectBrowser />);
      await user.click(await screen.findByTestId("upload-button"));
      await user.click(screen.getByTestId("upload-files"));

      await waitFor(() => expect(enqueueUploadMock).toHaveBeenCalledTimes(2));
      const [first, second] = enqueueUploadMock.mock.calls;
      expect(first[0].batchId).toBeTruthy();
      expect(second[0].batchId).toBe(first[0].batchId);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("walks a picked folder and queues each contained file with progress totals", async () => {
    const user = userEvent.setup();
    dialogOpenMock.mockResolvedValueOnce("/Users/me/photos");
    walkLocalFilesMock.mockResolvedValueOnce([
      {
        absolute_path: "/Users/me/photos/cover.jpg",
        relative_path: "cover.jpg",
        size: 2048,
      },
      {
        absolute_path: "/Users/me/photos/2024/jan.jpg",
        relative_path: "2024/jan.jpg",
        size: 4096,
      },
    ]);
    render(<ObjectBrowser />);

    await user.click(await screen.findByTestId("upload-button"));
    await user.click(screen.getByTestId("upload-folder"));

    await waitFor(() =>
      expect(walkLocalFilesMock).toHaveBeenCalledWith("/Users/me/photos"),
    );
    await waitFor(() => expect(enqueueUploadMock).toHaveBeenCalledTimes(2));
    expect(enqueueUploadMock.mock.calls[0][0]).toMatchObject({
      key: "photos/cover.jpg",
      localPath: "/Users/me/photos/cover.jpg",
      total: 2048,
    });
    expect(enqueueUploadMock.mock.calls[1][0]).toMatchObject({
      key: "photos/2024/jan.jpg",
      localPath: "/Users/me/photos/2024/jan.jpg",
      total: 4096,
    });
  });

  it("does not queue anything when the user cancels the file picker", async () => {
    const user = userEvent.setup();
    dialogOpenMock.mockResolvedValueOnce(null);
    render(<ObjectBrowser />);

    await user.click(await screen.findByTestId("upload-button"));
    await user.click(screen.getByTestId("upload-files"));

    await new Promise((r) => setTimeout(r, 0));
    expect(enqueueUploadMock).not.toHaveBeenCalled();
  });

  it("stops a pending folder upload when the profile is edited in place", async () => {
    const user = userEvent.setup();
    dialogOpenMock.mockResolvedValueOnce("/tmp/photos");
    let finish!: (entries: unknown[]) => void;
    walkLocalFilesMock.mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("upload-button"));
    await user.click(screen.getByTestId("upload-folder"));
    await waitFor(() => expect(walkLocalFilesMock).toHaveBeenCalled());
    await act(async () => {
      const state = useAppStore.getState();
      state.updateConnectionLocal({ ...state.connections[0], region: "eu-west-1" });
      state.selectBucket("my-bucket");
      finish([{ relative_path: "a.jpg", absolute_path: "/tmp/photos/a.jpg", size: 10 }]);
    });
    expect(enqueueUploadMock).not.toHaveBeenCalled();
    expect(toastMessageMock).toHaveBeenCalledWith(expect.stringContaining("destination changed"));
  });
});

describe("ObjectBrowser downloads", () => {
  async function downloadRow(name: string) {
    fireEvent.contextMenu(await screen.findByText(name));
    fireEvent.click(await screen.findByRole("button", { name: "Download" }));
  }

  it("uses only the explicit Save path for a single file", async () => {
    dialogSaveMock.mockResolvedValueOnce("/chosen/renamed.pdf");
    render(<ObjectBrowser />);
    await downloadRow("report.pdf");

    await waitFor(() => expect(enqueueDownloadMock).toHaveBeenCalledTimes(1));
    expect(dialogSaveMock).toHaveBeenCalledWith({ defaultPath: "report.pdf" });
    const job = enqueueDownloadMock.mock.calls[0][0];
    expect(job).toMatchObject({ key: "report.pdf", localPath: "/chosen/renamed.pdf" });
    expect(job.downloadRoot).toBeUndefined();
  });

  it("keeps an inline subfolder root, queues its descendants and skips markers", async () => {
    dialogOpenMock.mockResolvedValueOnce("/chosen");
    listKeysUnderMock.mockResolvedValueOnce([
      { key: "photos/2024/", size: 0 },
      { key: "photos/2024/jan/image.jpg", size: 12 },
      { key: "photos/2024/empty.txt", size: 0 },
    ]);
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByTestId("disclosure-photos/"));
    await downloadRow("2024");

    await waitFor(() => expect(enqueueDownloadMock).toHaveBeenCalledTimes(2));
    expect(listKeysUnderMock).toHaveBeenCalledWith("c1", "my-bucket", "photos/2024/");
    expect(enqueueDownloadMock.mock.calls[0][0]).toMatchObject({
      key: "photos/2024/jan/image.jpg",
      localPath: "2024/jan/image.jpg",
      downloadRoot: "/chosen",
      total: 12,
    });
    expect(enqueueDownloadMock.mock.calls[1][0]).toMatchObject({
      localPath: "2024/empty.txt",
      total: 0,
    });
  });

  it("keeps distinct prefix-relative paths for matching names in a mixed selection", async () => {
    seedStore("photos/");
    dialogOpenMock.mockResolvedValueOnce("/chosen");
    listKeysUnderMock.mockResolvedValueOnce([{ key: "photos/2024/cover.jpg", size: 7 }]);
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByLabelText("Select all"));
    fireEvent.click(screen.getByTestId("overflow-menu-trigger"));
    const menu = await screen.findByTestId("overflow-menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Download" }));

    await waitFor(() => expect(enqueueDownloadMock).toHaveBeenCalledTimes(2));
    const jobs = enqueueDownloadMock.mock.calls.map(([job]) => job);
    expect(jobs).toEqual(expect.arrayContaining([
      expect.objectContaining({ localPath: "cover.jpg", downloadRoot: "/chosen" }),
      expect.objectContaining({ localPath: "2024/cover.jpg", downloadRoot: "/chosen" }),
    ]));
  });

  it.each([
    ["photos/../file", "Unsafe local path"],
    ["photos//file", "Unsafe local path"],
    ["outside/file", "outside the selected folder"],
    ["photos/COVER.jpg", "Conflicting local paths"],
    ["photos/cover.jpg/file", "Conflicting local paths"],
  ])("rejects the entire plan for %s", async (key, reason) => {
    dialogOpenMock.mockResolvedValueOnce("/chosen");
    listKeysUnderMock.mockResolvedValueOnce([
      { key: "photos/cover.jpg", size: 1 },
      { key, size: 2 },
    ]);
    render(<ObjectBrowser />);
    await downloadRow("photos");
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith(expect.stringContaining(reason)));
    expect(enqueueDownloadMock).not.toHaveBeenCalled();
  });

  it("discards a folder listing when the user has switched buckets", async () => {
    let finish!: (files: Array<{ key: string; size: number }>) => void;
    listKeysUnderMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    dialogOpenMock.mockResolvedValueOnce("/chosen");
    render(<ObjectBrowser />);
    await downloadRow("photos");
    await waitFor(() => expect(listKeysUnderMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      useAppStore.getState().selectBucket("another-bucket");
      finish([{ key: "photos/cover.jpg", size: 1 }]);
    });
    expect(enqueueDownloadMock).not.toHaveBeenCalled();
    expect(toastDismissMock).toHaveBeenCalled();
  });
});

describe("ObjectBrowser context menu", () => {
  it("copies the full folder prefix including its trailing slash", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    const subfolder = await screen.findByText("2024");
    fireEvent.contextMenu(subfolder);
    await user.click(screen.getByRole("button", { name: "Copy Object Key" }));
    expect(await navigator.clipboard.readText()).toBe("photos/2024/");

    fireEvent.contextMenu(subfolder);
    await user.click(screen.getByRole("button", { name: "Copy S3 URI" }));
    expect(await navigator.clipboard.readText()).toBe("s3://my-bucket/photos/2024/");
    expect(listKeysUnderMock).not.toHaveBeenCalled();
  });

  it("reports failed clipboard writes without claiming success", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Denied"));
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("report.pdf"));
    await user.click(screen.getByRole("button", { name: "Copy Object Key" }));
    expect(toastErrorMock).toHaveBeenCalledWith("Could not copy to the clipboard.");
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it("keeps a filtered ancestor navigable without offering whole-folder operations", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    await user.type(screen.getByLabelText("Filter"), "cover.jpg");
    fireEvent.contextMenu(screen.getByText("photos"));
    for (const name of ["Download", "Copy to…", "Move to…", "Delete", "Rename"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    await user.click(screen.getByRole("button", { name: "Copy S3 URI" }));
    expect(await navigator.clipboard.readText()).toBe("s3://my-bucket/photos/");
    expect(screen.getByLabelText("Filter")).toHaveValue("cover.jpg");

    fireEvent.contextMenu(screen.getByText("photos"));
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(useAppStore.getState().prefix).toBe("photos/");
    expect(screen.getByLabelText("Filter")).toHaveValue("");
  });

  it("pins a missing ETag before Enter or the Rename button can submit", async () => {
    const user = userEvent.setup();
    listObjectsMock.mockResolvedValueOnce({
      files: [{ key: "missing.csv", size: 31, etag: null }], folders: [],
    });
    let finish!: (value: { etag: string }) => void;
    getObjectMetadataMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("missing.csv"));
    fireEvent.click(screen.getByText("Rename"));
    const input = screen.getByDisplayValue("missing.csv");
    fireEvent.change(input, { target: { value: "draft.csv" } });
    expect(screen.getByRole("button", { name: "Verifying…" })).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(renameObjectMock).not.toHaveBeenCalled();

    await act(async () => finish({ etag: "initial" }));
    listObjectsMock.mockResolvedValueOnce({
      files: [{ key: "draft.csv", size: 31, etag: "renamed" }], folders: [],
    });
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(renameObjectMock).toHaveBeenCalledWith("c1", "my-bucket", "missing.csv", "draft.csv", "initial");
    expect(await screen.findByText("draft.csv")).toBeInTheDocument();
  });

  it("keeps the original ETag while a rename dialog is open", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("report.pdf"));
    fireEvent.click(screen.getByText("Rename"));
    listObjectsMock.mockResolvedValueOnce({
      folders: [], files: [{ key: "report.pdf", size: 1024, etag: "report-v2" }],
    });
    await refreshInBackground();
    fireEvent.change(screen.getByDisplayValue("report.pdf"), { target: { value: "draft.pdf" } });
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(renameObjectMock).toHaveBeenCalledWith("c1", "my-bucket", "report.pdf", "draft.pdf", "report-v1");
  });

  it("shows both Copy to… and Move to… for a file row", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const fileName = await screen.findByText("report.pdf");
    // Right-click the row to open the context menu.
    await user.pointer({
      keys: "[MouseRight>]",
      target: fileName,
    });

    expect(await screen.findByText("Copy to…")).toBeInTheDocument();
    expect(screen.getByText("Move to…")).toBeInTheDocument();
  });

  it("shows both Copy to… and Move to… for a folder row", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const folderName = await screen.findByText("photos");
    await user.pointer({
      keys: "[MouseRight>]",
      target: folderName,
    });

    expect(await screen.findByText("Copy to…")).toBeInTheDocument();
    expect(screen.getByText("Move to…")).toBeInTheDocument();
    expect(screen.getByText("Folder Size")).toBeInTheDocument();
  });

  it("shows the same folder context menu for an expanded subfolder row", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await user.click(await screen.findByTestId("disclosure-photos/"));
    const subfolderName = await screen.findByText("2024");
    await user.pointer({ keys: "[MouseRight>]", target: subfolderName });

    expect(await screen.findByText("Open")).toBeInTheDocument();
    expect(screen.getByText("Folder Size")).toBeInTheDocument();
    expect(screen.getByText("Copy to…")).toBeInTheDocument();
    expect(screen.getByText("Move to…")).toBeInTheDocument();
  });

  it("does not show 'Folder Size' for file rows", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const fileName = await screen.findByText("report.pdf");
    await user.pointer({
      keys: "[MouseRight>]",
      target: fileName,
    });

    expect(screen.queryByText("Folder Size")).not.toBeInTheDocument();
  });

  it("keeps row context-menu labels single-item even when multiple rows are selected", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    await user.click(screen.getByLabelText("Select report.pdf"));
    await user.click(screen.getByLabelText("Select photos"));

    const fileName = await screen.findByText("report.pdf");
    await user.pointer({ keys: "[MouseRight>]", target: fileName });

    expect(await screen.findByText("Rename")).toBeInTheDocument();
    expect(screen.getByText("Delete")).toBeInTheDocument();
    expect(screen.queryByText("Copy 2 to…")).not.toBeInTheDocument();
    expect(screen.queryByText("Move 2 to…")).not.toBeInTheDocument();
    expect(screen.queryByText("Delete 2 items")).not.toBeInTheDocument();
  });

  it("executes row Delete for only that row even when multiple rows are selected", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    await user.click(screen.getByLabelText("Select report.pdf"));
    await user.click(screen.getByLabelText("Select photos"));

    const fileName = await screen.findByText("report.pdf");
    await user.pointer({ keys: "[MouseRight>]", target: fileName });
    await user.click(await screen.findByText("Delete"));
    await user.click(await screen.findByRole("button", { name: "Delete" }));

    await waitFor(() => expect(enqueueDeleteMock).toHaveBeenCalledTimes(1));
    expect(enqueueDeleteMock.mock.calls[0][0]).toMatchObject({
      connectionId: "c1",
      bucket: "my-bucket",
      objects: [{ key: "report.pdf", etag: "report-v1" }],
    });
  });

  it("opening a row context menu clears checked checkboxes", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    const fileCb = screen.getByLabelText(
      "Select report.pdf",
    ) as HTMLInputElement;
    const folderCb = screen.getByLabelText("Select photos") as HTMLInputElement;

    await user.click(fileCb);
    await user.click(folderCb);
    expect(fileCb.checked).toBe(true);
    expect(folderCb.checked).toBe(true);

    const fileName = await screen.findByText("report.pdf");
    await user.pointer({ keys: "[MouseRight>]", target: fileName });

    expect(await screen.findByText("Delete")).toBeInTheDocument();
    expect(fileCb.checked).toBe(false);
    expect(folderCb.checked).toBe(false);
  });

  it("clicking a row Actions button a second time closes its context menu", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    const actionsButtons = screen.getAllByRole("button", { name: "Actions" });
    const fileActions = actionsButtons[1]; // first visible row after folder is report.pdf

    await user.click(fileActions);
    expect(await screen.findByText("Delete")).toBeInTheDocument();

    fireEvent.click(fileActions);
    await waitFor(() => {
      expect(screen.queryByText("Rename")).not.toBeInTheDocument();
    });
  });
});

function mockPaneWidth(pixels: number) {
  const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(pixels);
  onTestFinished(() => width.mockRestore());
  return width;
}

describe("ObjectBrowser header bulk actions", () => {
  it("shows Download and Copy to inline for a selection in a wide pane", async () => {
    mockPaneWidth(926);
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy to…" })).toBeNull();

    await user.click(screen.getByLabelText("Select report.pdf"));
    await user.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(dialogSaveMock).toHaveBeenCalledWith({ defaultPath: "report.pdf" }));

    await user.click(screen.getByLabelText("Select photos"));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.queryByRole("menuitem", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Copy to…" })).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Copy to…" }));
    expect(await screen.findByRole("dialog", { name: "Copy 2 items to…" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Copy to…" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("selection-count")).toBeNull();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByText("photos").closest("tr")).toHaveFocus();
  });

  it("prioritizes Download when only one selection action fits", async () => {
    mockPaneWidth(840);
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByLabelText("Select report.pdf"));

    expect(screen.getByRole("button", { name: "Download" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Copy to…" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: "Copy to…" })).toBeEnabled();
    expect(screen.queryByRole("menuitem", { name: "Download" })).toBeNull();
  });

  it("shows selection actions disabled in the three-dots menu when nothing is selected", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    await user.click(screen.getByTestId("overflow-menu-trigger"));

    const menu = await screen.findByTestId("overflow-menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Download" }),
    ).toBeDisabled();
    expect(
      within(menu).getByRole("menuitem", { name: "Copy to…" }),
    ).toBeDisabled();
    expect(
      within(menu).getByRole("menuitem", { name: "Move to…" }),
    ).toBeDisabled();
    expect(
      within(menu).getByRole("menuitem", { name: "Folder size" }),
    ).toBeDisabled();
    expect(
      within(menu).getByRole("menuitem", { name: "Delete items" }),
    ).toBeDisabled();
  });

  it("places 'Folder size' immediately after 'Download' in the three-dots menu", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    await user.click(screen.getByTestId("overflow-menu-trigger"));

    const menu = await screen.findByTestId("overflow-menu");
    const labels = within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.textContent?.trim() ?? "");
    const downloadIdx = labels.findIndex((t) => t === "Download");
    const folderSizeIdx = labels.findIndex((t) => t === "Folder size");

    expect(downloadIdx).toBeGreaterThanOrEqual(0);
    expect(folderSizeIdx).toBe(downloadIdx + 1);
  });

  it("keeps all bulk actions in More actions in a narrow pane", async () => {
    mockPaneWidth(626);
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    await user.click(screen.getByLabelText("Select report.pdf"));
    await user.click(screen.getByLabelText("Select photos"));

    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy to…" })).toBeNull();
    await user.click(screen.getByTestId("overflow-menu-trigger"));
    const menu = await screen.findByTestId("overflow-menu");

    expect(within(menu).getByRole("menuitem", { name: "Download" })).toBeEnabled();
    expect(
      within(menu).getByRole("menuitem", { name: "Copy to…" }),
    ).toBeEnabled();
    expect(
      within(menu).getByRole("menuitem", { name: "Move to…" }),
    ).toBeEnabled();
    await user.click(within(menu).getByRole("menuitem", { name: "Copy to…" }));
    expect(await screen.findByRole("dialog", { name: "Copy 2 items to…" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "More actions" })).toHaveFocus();
    expect(screen.getByTestId("selection-count")).toHaveTextContent("2 selected");
  });

  it("deletes all selected rows with the bulk selection delete flow", async () => {
    const user = userEvent.setup();
    const objects = [
      { key: "photos/", size: 0, etag: "folder-v1" },
      { key: "photos/cover.jpg", size: 1, etag: "cover-v1" },
      { key: "photos/2024/archived.jpg", size: 2, etag: "old-v1" },
    ];
    listKeysUnderMock.mockResolvedValueOnce(objects);
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    await user.click(screen.getByLabelText("Select report.pdf"));
    await user.click(screen.getByLabelText("Select photos"));

    fireEvent.keyDown(screen.getByTestId("folder-row-photos/"), {
      key: "Delete",
      code: "Delete",
      bubbles: true,
    });
    const review = within(await screen.findByRole("dialog", { name: "Delete 4 objects?" }));
    expect(review.getByText(/Test ·/)).toHaveTextContent("my-bucket");
    expect(review.getByText(/1,?027 bytes/)).toBeVisible();
    expect(review.getByText("photos/2024/archived.jpg")).toBeVisible();
    objects.push({ key: "photos/late.jpg", size: 100, etag: "late" });
    await user.click(await screen.findByRole("button", { name: "Delete" }));

    await waitFor(() => expect(enqueueDeleteMock).toHaveBeenCalledTimes(1));
    expect(listKeysUnderMock).toHaveBeenCalledTimes(1);
    expect(enqueueDeleteMock.mock.calls[0][0]).toMatchObject({
      connectionId: "c1",
      bucket: "my-bucket",
      objects: [
        { key: "report.pdf", etag: "report-v1" },
        { key: "photos/", etag: "folder-v1" },
        { key: "photos/cover.jpg", etag: "cover-v1" },
        { key: "photos/2024/archived.jpg", etag: "old-v1" },
      ],
    });
  });
});

describe("ObjectBrowser folder size calculation", () => {
  it("calculates recursively and shows the total size in the folder row", async () => {
    const user = userEvent.setup();
    listKeysUnderMock.mockResolvedValueOnce([
      {
        key: "photos/cover.jpg",
        size: 2048,
        last_modified: null,
        etag: null,
        storage_class: null,
      },
      {
        key: "photos/2024/jan.jpg",
        size: 4096,
        last_modified: null,
        etag: null,
        storage_class: null,
      },
    ]);

    render(<ObjectBrowser />);
    const folderName = await screen.findByText("photos");
    await user.pointer({ keys: "[MouseRight>]", target: folderName });
    await user.click(await screen.findByText("Folder Size"));

    await waitFor(() =>
      expect(listKeysUnderMock).toHaveBeenCalledWith(
        "c1",
        "my-bucket",
        "photos/",
      ),
    );
    await screen.findByText("6.0 KB");
  });

  it("does not emit toast notifications while calculating folder size", async () => {
    const user = userEvent.setup();
    listKeysUnderMock.mockResolvedValueOnce([
      {
        key: "photos/cover.jpg",
        size: 1024,
        last_modified: null,
        etag: null,
        storage_class: null,
      },
    ]);

    render(<ObjectBrowser />);
    const folderName = await screen.findByText("photos");
    await user.pointer({ keys: "[MouseRight>]", target: folderName });
    await user.click(await screen.findByText("Folder Size"));

    await waitFor(() =>
      expect(listKeysUnderMock).toHaveBeenCalledWith(
        "c1",
        "my-bucket",
        "photos/",
      ),
    );
    expect(toastLoadingMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(toastDismissMock).not.toHaveBeenCalled();
  });
});

describe("ObjectBrowser selection / checkbox behaviour", () => {
  it.each(["header", "shortcut"])("selects just filtered matches with the %s", async (method) => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    await user.click(screen.getByLabelText("Select report.pdf"));
    await user.type(screen.getByLabelText("Filter"), "cover.jpg");
    expect(screen.queryByTestId("selection-count")).not.toBeInTheDocument();
    const header = screen.getByLabelText("Select matching files");
    if (method === "header") await user.click(header);
    else fireEvent.keyDown(header, { key: "a", metaKey: true });
    expect(screen.getByLabelText("Select photos")).not.toBeChecked();
    expect(screen.getByLabelText("Select cover.jpg")).toBeChecked();
    fireEvent.keyDown(header, { key: "Delete" });
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    expect(listKeysUnderMock).not.toHaveBeenCalled();
    expect(enqueueDeleteMock).toHaveBeenCalledWith(expect.objectContaining({
      objects: [{ key: "photos/cover.jpg", etag: "cover-v1" }],
    }));
  });

  it("drops checked descendants after collapse", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    const disclosure = await screen.findByTestId("disclosure-photos/");
    await user.click(disclosure);
    await user.click(await screen.findByLabelText("Select cover.jpg"));
    await user.click(disclosure);
    expect(screen.queryByTestId("selection-count")).not.toBeInTheDocument();
    await user.click(disclosure);
    expect(await screen.findByLabelText("Select cover.jpg")).not.toBeChecked();
  });

  it("ignores context folders and hidden siblings in a filtered Shift range", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    const disclosure = await screen.findByTestId("disclosure-photos/");
    listObjectsMock.mockResolvedValueOnce({
      folders: ["photos/2024/"],
      files: ["first.pdf", "secret.jpg", "second.pdf"].map((name) => ({
        key: `photos/${name}`, size: 10,
      })),
    });
    await user.click(disclosure);
    await user.type(screen.getByLabelText("Filter"), ".pdf");
    await user.click(screen.getByLabelText("Select first.pdf"));
    fireEvent.click(screen.getByLabelText("Select report.pdf"), { shiftKey: true });
    expect(screen.getByLabelText("Select photos")).not.toBeChecked();
    expect(screen.getByLabelText("Select second.pdf")).toBeChecked();
    expect(screen.getByTestId("selection-count")).toHaveTextContent("3 selected");
  });

  it("selects a row on click and toggles individual rows with Cmd-click", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const file = await screen.findByText("report.pdf");
    const folder = screen.getByText("photos");
    await user.click(file);
    expect(file.closest("tr")).toHaveFocus();
    expect(file.closest("tr")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Select report.pdf")).toBeChecked();
    fireEvent.click(folder, { metaKey: true });
    expect(screen.getByTestId("selection-count")).toHaveTextContent("2 selected");
    fireEvent.click(folder, { metaKey: true });
    expect(screen.getByLabelText("Select photos")).not.toBeChecked();
    expect(screen.getByLabelText("Select report.pdf")).toBeChecked();

    await user.click(folder);
    expect(screen.getByLabelText("Select photos")).toBeChecked();
    expect(screen.getByLabelText("Select report.pdf")).not.toBeChecked();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("selection-count")).toBeNull();
  });

  it("extends and shrinks ranges across expanded rows from a fixed anchor", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    const child = await screen.findByText("2024");
    expect(screen.queryByTestId("selection-count")).toBeNull();
    await user.click(child);
    fireEvent.click(screen.getByText("report.pdf"), { shiftKey: true });
    expect(screen.getByTestId("selection-count")).toHaveTextContent("3 selected");
    expect(screen.getByLabelText("Select photos")).not.toBeChecked();

    await user.keyboard("{Shift>}{ArrowUp}{/Shift}");
    expect(screen.getByText("cover.jpg").closest("tr")).toHaveFocus();
    expect(screen.getByLabelText("Select cover.jpg")).toBeChecked();
    expect(screen.getByLabelText("Select report.pdf")).not.toBeChecked();
    await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
    expect(screen.getByTestId("selection-count")).toHaveTextContent("3 selected");
    await user.keyboard("{ArrowUp}");
    expect(screen.getByTestId("selection-count")).toHaveTextContent("1 selected");
    expect(screen.getByLabelText("Select cover.jpg")).toBeChecked();
  });

  it("opens a folder with Return and continues navigating inside it", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByText("report.pdf"));
    await user.keyboard("{ArrowUp}{Enter}");
    expect(useAppStore.getState().prefix).toBe("photos/");
    const child = await screen.findByText("2024");
    expect(screen.getByRole("region", { name: "Object browser" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(child.closest("tr")).toHaveFocus();
    expect(screen.getByLabelText("Select 2024")).toBeChecked();
  });

  it("keeps arrow navigation working after keyboard Back and Forward", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    const browser = screen.getByRole("region", { name: "Object browser" });
    await user.click(await screen.findByText("photos"));
    await user.keyboard("{Enter}");
    const file = await screen.findByLabelText("Select cover.jpg");
    await user.keyboard("{ArrowUp}");
    expect(file.closest("tr")).toHaveFocus();

    await user.keyboard("{Meta>}[BracketLeft]{/Meta}");
    const parent = await screen.findByLabelText("Select photos");
    expect(browser).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(parent.closest("tr")).toHaveFocus();
    expect(parent).toBeChecked();

    await user.keyboard("{Meta>}[BracketRight]{/Meta}");
    const child = await screen.findByLabelText("Select 2024");
    expect(browser).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(child.closest("tr")).toHaveFocus();
    expect(child).toBeChecked();
  });

  it("leaves the focused row alone when there is no history to navigate", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    const file = await screen.findByText("report.pdf");
    await user.click(file);
    await user.keyboard("{Meta>}[BracketLeft][BracketRight]{/Meta}");
    expect(file.closest("tr")).toHaveFocus();
    expect(screen.getByLabelText("Select report.pdf")).toBeChecked();
  });

  it("keeps a Shift range from targeting a folder and its visible children twice", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    await screen.findByText("cover.jpg");
    await user.click(screen.getByText("photos"));
    await user.keyboard("{Shift>}{ArrowDown}{ArrowDown}{/Shift}");
    expect(screen.getByLabelText("Select photos")).not.toBeChecked();
    expect(screen.getByLabelText("Select 2024")).toBeChecked();
    expect(screen.getByLabelText("Select cover.jpg")).toBeChecked();
    await user.keyboard("{Shift>}{ArrowUp}{ArrowUp}{/Shift}");
    expect(screen.getByLabelText("Select photos")).toBeChecked();
    expect(screen.getByTestId("selection-count")).toHaveTextContent("1 selected");
  });

  it("skips filtered folders and leaves typing and checkbox shortcuts alone", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    await screen.findByText("cover.jpg");
    const filter = screen.getByLabelText("Filter");
    await user.type(filter, "o ");
    await user.keyboard("{ArrowDown}");
    expect(filter).toHaveValue("o ");
    expect(filter).toHaveFocus();
    await user.click(screen.getByText("photos"));
    expect(screen.queryByTestId("selection-count")).toBeNull();
    await user.click(screen.getByText("cover.jpg"));
    await user.keyboard("{ArrowUp}");
    expect(screen.getByLabelText("Select photos")).not.toBeChecked();
    const checkbox = screen.getByLabelText("Select cover.jpg");
    expect(checkbox).toBeChecked();
    checkbox.focus();
    await user.keyboard(" ");
    expect(checkbox).not.toBeChecked();
    expect(readObjectPreviewMock).not.toHaveBeenCalled();
  });

  it("toggles one file preview with Space and keeps double-click preview", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    const file = await screen.findByText("report.pdf");
    await user.click(file);
    fireEvent.keyDown(file, { key: " ", repeat: true });
    expect(readObjectPreviewMock).not.toHaveBeenCalled();
    await user.keyboard(" ");
    expect(await screen.findByText("Preview text")).toBeVisible();
    await user.keyboard(" ");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(file.closest("tr")).toHaveFocus();
    await user.dblClick(file);
    expect(await screen.findByText("Preview text")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.getByLabelText("Select report.pdf")).toBeChecked();
    fireEvent.click(screen.getByText("photos"), { metaKey: true });
    await user.keyboard(" ");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("toggles a checkbox without also handling a row click", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    const checkbox = screen.getByLabelText(
      "Select report.pdf",
    ) as HTMLInputElement;

    await user.click(checkbox);
    expect(checkbox.checked).toBe(true);

    await user.click(checkbox);
    expect(checkbox.checked).toBe(false);
  });

  it("header checkbox selects all visible rows, and clears them when toggled off", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    const fileCb = screen.getByLabelText(
      "Select report.pdf",
    ) as HTMLInputElement;
    const folderCb = screen.getByLabelText("Select photos") as HTMLInputElement;
    const headerCb = screen.getByLabelText("Select all") as HTMLInputElement;

    expect(fileCb.checked).toBe(false);
    expect(folderCb.checked).toBe(false);

    await user.click(headerCb);
    expect(fileCb.checked).toBe(true);
    expect(folderCb.checked).toBe(true);
    expect(headerCb.checked).toBe(true);

    await user.click(headerCb);
    expect(fileCb.checked).toBe(false);
    expect(folderCb.checked).toBe(false);
    expect(headerCb.checked).toBe(false);
  });

  it("header checkbox enters indeterminate state when a subset is selected and selects all on next click", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    const fileCb = screen.getByLabelText(
      "Select report.pdf",
    ) as HTMLInputElement;
    const folderCb = screen.getByLabelText("Select photos") as HTMLInputElement;
    const headerCb = screen.getByLabelText("Select all") as HTMLInputElement;

    await user.click(fileCb);
    expect(headerCb.checked).toBe(false);
    expect(headerCb.indeterminate).toBe(true);

    await user.click(headerCb);
    expect(fileCb.checked).toBe(true);
    expect(folderCb.checked).toBe(true);
    expect(headerCb.checked).toBe(true);
  });

  it("checking a subfolder unchecks its parent folder", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await user.click(await screen.findByTestId("disclosure-photos/"));

    const parentCb = screen.getByLabelText("Select photos") as HTMLInputElement;
    const childCb = (await screen.findByLabelText(
      "Select 2024",
    )) as HTMLInputElement;

    await user.click(parentCb);
    expect(parentCb.checked).toBe(true);

    await user.click(childCb);
    expect(childCb.checked).toBe(true);
    expect(parentCb.checked).toBe(false);
  });

  it("checking a parent folder unchecks selected descendants", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await user.click(await screen.findByTestId("disclosure-photos/"));

    const parentCb = screen.getByLabelText("Select photos") as HTMLInputElement;
    const childCb = (await screen.findByLabelText(
      "Select 2024",
    )) as HTMLInputElement;

    await user.click(childCb);
    expect(childCb.checked).toBe(true);

    await user.click(parentCb);
    expect(parentCb.checked).toBe(true);
    expect(childCb.checked).toBe(false);
  });

  it("header checkbox affects only top-level rows and leaves subfolder selection unchanged", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await user.click(await screen.findByTestId("disclosure-photos/"));

    const headerCb = screen.getByLabelText("Select all") as HTMLInputElement;
    const topFolderCb = screen.getByLabelText(
      "Select photos",
    ) as HTMLInputElement;
    const topFileCb = screen.getByLabelText(
      "Select report.pdf",
    ) as HTMLInputElement;
    const childCb = (await screen.findByLabelText(
      "Select 2024",
    )) as HTMLInputElement;

    await user.click(childCb);
    expect(childCb.checked).toBe(true);
    expect(headerCb.checked).toBe(false);

    await user.click(headerCb);
    expect(topFolderCb.checked).toBe(true);
    expect(topFileCb.checked).toBe(true);
    expect(childCb.checked).toBe(false);

    // Toggling header off only clears top-level rows; it does not toggle
    // subfolders on by itself.
    await user.click(headerCb);
    expect(topFolderCb.checked).toBe(false);
    expect(topFileCb.checked).toBe(false);
    expect(childCb.checked).toBe(false);

    await user.click(childCb);
    expect(childCb.checked).toBe(true);

    await user.click(headerCb);
    expect(topFolderCb.checked).toBe(true);
    expect(topFileCb.checked).toBe(true);
    expect(childCb.checked).toBe(false);

    await user.click(headerCb);
    expect(topFolderCb.checked).toBe(false);
    expect(topFileCb.checked).toBe(false);
    expect(childCb.checked).toBe(false);
  });
});

describe("ObjectBrowser folder size dash click", () => {
  it("clicking the dash in the Size column of a folder calculates and displays size", async () => {
    const user = userEvent.setup();
    listKeysUnderMock.mockResolvedValueOnce([
      {
        key: "photos/cover.jpg",
        size: 1024,
        last_modified: null,
        etag: null,
        storage_class: null,
      },
      {
        key: "photos/2024/jan.jpg",
        size: 2048,
        last_modified: null,
        etag: null,
        storage_class: null,
      },
    ]);

    render(<ObjectBrowser />);
    await screen.findByText("photos");

    const calcBtn = screen.getByLabelText("Calculate size of photos");
    await user.click(calcBtn);

    await waitFor(() =>
      expect(listKeysUnderMock).toHaveBeenCalledWith(
        "c1",
        "my-bucket",
        "photos/",
      ),
    );
    await screen.findByText("3.0 KB");
  });
});

describe("ObjectBrowser adaptive columns", () => {
  it("keeps actions visible as Storage, Type and Modified drop out without losing saved widths", async () => {
    const width = mockPaneWidth(926);
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private measure: () => void) {}
      observe(node: HTMLElement) {
        if (node.classList.contains("overflow-auto")) resize = this.measure;
      }
      disconnect() {}
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByTestId("disclosure-photos/"));
    await screen.findByText("cover.jpg");
    const nameWidth = screen.getByText("Name").closest("th")!.style.width;
    fireEvent.mouseDown(screen.getByLabelText("Resize Type column"), { clientX: 300 });
    fireEvent.mouseMove(window, { clientX: 310 });
    fireEvent.mouseUp(window);
    expect(screen.getByText("Name").closest("th")).toHaveStyle({ width: nameWidth });
    expect(screen.getByText("Type").closest("th")).toHaveStyle({ width: "150px" });
    expect(screen.getByText("Storage").closest("th")).toHaveStyle({ width: "130px" });

    for (const available of [926, 760, 626, 366, 1166]) {
      width.mockReturnValue(available);
      act(() => resize());
      const headers = screen.getAllByRole("columnheader");
      const total = headers.reduce((sum, header) => sum + parseInt(header.style.width), 0);
      expect(total).toBe(available);
      expect(!!screen.queryByText("Storage")).toBe(available >= 840);
      expect(!!screen.queryByText("Type")).toBe(available >= 700);
      expect(!!screen.queryByText("Modified")).toBe(available >= 520);
      for (const row of screen.getAllByRole("row").slice(1)) {
        expect(within(row).getAllByRole("cell")).toHaveLength(headers.length);
        expect(within(row).getByLabelText("Actions")).toBeVisible();
      }
    }
    expect(screen.getByText("Type").closest("th")).toHaveStyle({ width: "150px" });
    expect(localStorage.getItem("bucketdock.objectBrowser.typeColWidth")).toBe("150");
    expect(localStorage.getItem("bucketdock.objectBrowser.nameColWidth")).toBeNull();
  });

  it("drags past a column already at its minimum after fitting oversized preferences", async () => {
    mockPaneWidth(840);
    localStorage.setItem("bucketdock.objectBrowser.typeColWidth", "420");
    localStorage.setItem("bucketdock.objectBrowser.storageColWidth", "420");
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    const headers = screen.getAllByRole("columnheader");
    expect(headers.reduce((sum, header) => sum + parseInt(header.style.width), 0)).toBe(840);
    expect(localStorage.getItem("bucketdock.objectBrowser.typeColWidth")).toBe("420");
    const divider = screen.getByLabelText("Resize Name column");
    fireEvent.mouseDown(divider, { clientX: 204 });
    fireEvent.mouseMove(window, { clientX: 214 });
    fireEvent.mouseUp(window);
    expect(screen.getByText("Name").closest("th")).toHaveStyle({ width: "170px" });
    expect(screen.getByText("Type").closest("th")).toHaveStyle({ width: "90px" });
    expect(screen.getByText("Storage").closest("th")).toHaveStyle({ width: "220px" });
  });

  it("leaves space for the names of deeply nested rows in the narrowest pane", async () => {
    mockPaneWidth(366);
    listObjectsMock.mockImplementation(async (_connection, _bucket, prefix: string) => ({
      folders: [prefix + "next/"],
      files: prefix === "next/".repeat(7) ? [{ key: prefix + "leaf.txt", size: 12 }] : [],
    }));
    render(<ObjectBrowser />);
    for (let depth = 1; depth <= 7; depth++) {
      fireEvent.click(await screen.findByTestId("disclosure-" + "next/".repeat(depth)));
    }
    const leaf = await screen.findByText("leaf.txt");
    const folder = screen.getByTestId("disclosure-" + "next/".repeat(8));
    for (const row of [leaf, folder]) {
      const cell = row.closest("td")!;
      expect(cell.firstElementChild).toHaveStyle({ paddingLeft: "56px" });
    }
  });

  it("resizes Name from its actual width on a large display", async () => {
    mockPaneWidth(1840);
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    const name = screen.getByText("Name").closest("th");
    expect(name).toHaveStyle({ width: "1200px" });
    fireEvent.mouseDown(screen.getByLabelText("Resize Name column"), { clientX: 1244 });
    fireEvent.mouseMove(window, { clientX: 1264 });
    fireEvent.mouseUp(window);
    expect(name).toHaveStyle({ width: "1220px" });
    expect(localStorage.getItem("bucketdock.objectBrowser.nameColWidth")).toBe("1220");
  });

  it("fits a saved wide Name column in a narrow pane without losing its preference", async () => {
    const width = mockPaneWidth(626);
    const key = "bucketdock.objectBrowser.nameColWidth";
    localStorage.setItem(key, "480");
    const { unmount } = render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    const headers = screen.getAllByRole("columnheader");
    expect(headers.reduce((sum, header) => sum + parseInt(header.style.width), 0)).toBe(626);
    unmount();
    width.mockReturnValue(1166);
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    expect(screen.getByText("Name").closest("th")).toHaveStyle({ width: "480px" });
  });

  it("does not request Content-Type when the Type column is hidden", async () => {
    mockPaneWidth(626);
    isTauriMock.mockReturnValue(true);
    const observe = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
      observe = observe;
      disconnect() {}
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    expect(screen.queryByText("Type")).toBeNull();
    expect(observe).not.toHaveBeenCalled();
  });

  it("ends a resize and remembers the width when the window loses focus", async () => {
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");

    const resizeHandle = screen.getByLabelText("Resize Name column");
    fireEvent.mouseDown(resizeHandle, { clientX: 300 });
    fireEvent.mouseMove(window, { clientX: 420 });
    fireEvent.blur(window);
    fireEvent.mouseMove(window, { clientX: 310 });

    expect(document.body.style.cursor).toBe("");
    expect(screen.getByText("Name").closest("th")).toHaveStyle({ width: "480px" });
    expect(localStorage.getItem("bucketdock.objectBrowser.nameColWidth")).toBe("480");
  });

  it.each([
    ["Type", "type", "storage", 150, 130],
    ["Storage", "storage", "size", 150, 100],
    ["Size", "size", "modified", 120, 160],
  ])("persists the widths on both sides of the %s divider", async (label, left, right, leftWidth, rightWidth) => {
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");

    fireEvent.mouseDown(screen.getByLabelText(`Resize ${label} column`), { clientX: 200 });
    fireEvent.mouseMove(window, { clientX: 210 });
    fireEvent.mouseUp(window);
    expect(localStorage.getItem(`bucketdock.objectBrowser.${left}ColWidth`)).toBe(String(leftWidth));
    expect(localStorage.getItem(`bucketdock.objectBrowser.${right}ColWidth`)).toBe(String(rightWidth));
  });
});

describe("ObjectBrowser table layout stability", () => {
  it("keeps header checkbox column width fixed while resizing Name", async () => {
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");

    const selectAll = screen.getByLabelText("Select all");
    const selectAllHeader = selectAll.closest("th");
    expect(selectAllHeader).not.toBeNull();
    expect(selectAllHeader).toHaveStyle({ width: "44px" });

    const nameResize = screen.getByLabelText("Resize Name column");
    fireEvent.mouseDown(nameResize, { clientX: 320 });
    fireEvent.mouseMove(window, { clientX: 460 });
    fireEvent.mouseUp(window);

    expect(selectAllHeader).toHaveStyle({ width: "44px" });
  });

  it("shows folder loading inline in the folder row without adding an extra loading row", async () => {
    const user = userEvent.setup();
    let resolveChildren:
      | ((value: { folders: string[]; files: unknown[] }) => void)
      | null = null;
    listObjectsMock.mockImplementation(
      async (_c: string, _b: string, prefix: string) => {
        if (prefix === "") {
          return {
            folders: ["photos/"],
            files: [
              {
                key: "report.pdf",
                size: 1024,
                last_modified: null,
                etag: null,
                storage_class: null,
              },
            ],
          };
        }
        if (prefix === "photos/") {
          return await new Promise((resolve) => {
            resolveChildren = resolve;
          });
        }
        return { folders: [], files: [] };
      },
    );

    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    const rowsBefore = document.querySelectorAll("tbody tr").length;
    expect(rowsBefore).toBe(2);

    await user.click(await screen.findByTestId("disclosure-photos/"));

    const folderRow = await screen.findByTestId("folder-row-photos/");
    expect(folderRow).toHaveTextContent("Loading…");
    expect(document.querySelectorAll("tbody tr").length).toBe(2);

    await act(async () => {
      resolveChildren?.({ folders: ["photos/2024/"], files: [] });
    });
    await waitFor(() =>
      expect(screen.getByTestId("folder-row-photos/")).not.toHaveTextContent(
        "Loading…",
      ),
    );
  });
});

describe("ObjectBrowser header layout", () => {
  it("always renders the Upload, Refresh and Filter affordances", async () => {
    render(<ObjectBrowser />);
    expect(await screen.findByTestId("upload-button")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.getByLabelText("Filter")).toBeInTheDocument();
  });

  it("renders a selection-count badge when at least one item is selected", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    await user.click(screen.getByLabelText("Select report.pdf"));

    expect(await screen.findByTestId("selection-count")).toHaveTextContent(
      "1 selected",
    );
  });
});

describe("ObjectBrowser delete flow", () => {
  it.each([null, " * ", "  ", '"*"', 'a"b'])("blocks deletion on unusable ETag %j and failed metadata lookup", async (etag) => {
    listObjectsMock.mockResolvedValueOnce({
      files: [{ key: "missing.csv", size: 31, etag }], folders: [],
    });
    getObjectMetadataMock.mockRejectedValueOnce(new Error("Cannot read metadata"));
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("missing.csv"));
    fireEvent.click(screen.getByText("Delete"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cannot read metadata");
    expect(getObjectMetadataMock).toHaveBeenCalledWith("c1", "my-bucket", "missing.csv");
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    expect(enqueueDeleteMock).not.toHaveBeenCalled();
  });

  it("blocks deletion when folder enumeration and metadata both lack a specific ETag", async () => {
    listKeysUnderMock.mockResolvedValueOnce([{ key: "photos/file.jpg", size: 42, etag: null }]);
    getObjectMetadataMock.mockResolvedValueOnce({ etag: " * ", size: 42 });
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("photos"));
    fireEvent.click(screen.getByText("Delete"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cannot verify");
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });

  it("does not allow deletion when recursive enumeration fails", async () => {
    listKeysUnderMock.mockRejectedValueOnce(new Error("Access denied"));
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("photos"));
    fireEvent.click(screen.getByText("Delete"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Access denied");
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    expect(enqueueDeleteMock).not.toHaveBeenCalled();
  });

  it("keeps all reviewed keys accessible after the hundredth item", async () => {
    const user = userEvent.setup();
    listKeysUnderMock.mockResolvedValueOnce(Array.from({ length: 101 }, (_, index) => ({
      key: `photos/${index}.jpg`, size: 1, etag: `object-${index}`,
    })));
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("photos"));
    await user.click(screen.getByText("Delete"));
    await user.click(await screen.findByRole("button", { name: "Next" }));
    expect(screen.getByText("photos/100.jpg")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(enqueueDeleteMock).not.toHaveBeenCalled();
  });

  it("enqueues a tracked delete instead of calling the backend directly", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    // Select the file row via its checkbox and open its context menu to trigger Delete.
    const fileName = await screen.findByText("report.pdf");
    await user.click(screen.getByLabelText("Select report.pdf"));
    await user.pointer({ keys: "[MouseRight>]", target: fileName });

    const deleteItem = await screen.findByText("Delete");
    await user.click(deleteItem);

    // A replacement visible on a background refresh isn't the object reviewed.
    listObjectsMock.mockResolvedValueOnce({
      folders: [], files: [{ key: "report.pdf", size: 1024, etag: "report-v2" }],
    });
    await refreshInBackground();
    const confirm = await screen.findByRole("button", { name: "Delete" });
    await user.click(confirm);

    await waitFor(() => expect(enqueueDeleteMock).toHaveBeenCalledTimes(1));
    expect(enqueueDeleteMock.mock.calls[0][0]).toMatchObject({
      connectionId: "c1",
      bucket: "my-bucket",
      objects: [{ key: "report.pdf", etag: "report-v1" }],
      name: "report.pdf",
    });
  });

  it("does not offer 'Open in browser' for file rows", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const fileName = await screen.findByText("report.pdf");
    await user.pointer({ keys: "[MouseRight>]", target: fileName });

    // The legacy menu entry generated presigned URLs and frequently
    // failed for path-style endpoints — it has been removed entirely.
    expect(screen.queryByText("Open in browser")).not.toBeInTheDocument();
  });
});

describe("ObjectBrowser row layout", () => {
  it("keeps file row cells on a single line", async () => {
    render(<ObjectBrowser />);
    const fileName = await screen.findByText("report.pdf");
    // The name cell and its sibling metadata cells must not wrap — long
    // sizes like "414 B" were breaking across two lines on narrow widths.
    const row =
      fileName.closest("[data-testid='file-row']") ??
      fileName.closest("tr") ??
      fileName.parentElement;
    expect(row).not.toBeNull();
    const cells = row!.querySelectorAll(".whitespace-nowrap");
    expect(cells.length).toBeGreaterThan(0);
  });
});

describe("ObjectBrowser recursive search", () => {
  function page(keys: string[], next: string | null = null, scanned = keys.length) {
    return {
      files: keys.map((key) => ({ key, etag: "v1", size: 12 })),
      scanned,
      next_continuation_token: next,
    };
  }

  function submit(query: string) {
    const field = screen.getByLabelText(/^(Filter|Search files)$/);
    fireEvent.change(field, { target: { value: query } });
    fireEvent.keyDown(field, { key: "Enter" });
  }

  it("copies the exact search result key and S3 URI without encoding or shortening them", async () => {
    const user = userEvent.setup();
    seedStore("photos/");
    const key = "photos/été//50% + #1.jpg";
    searchObjectsMock.mockResolvedValueOnce(page([key]));
    render(<ObjectBrowser />);
    await screen.findByText("cover.jpg");
    submit("jpg");
    const row = await screen.findByText("50% + #1.jpg");

    fireEvent.contextMenu(row);
    await user.click(screen.getByRole("button", { name: "Copy Object Key" }));
    expect(await navigator.clipboard.readText()).toBe(key);
    expect(toastSuccessMock).toHaveBeenCalledWith("Object key copied");

    fireEvent.contextMenu(row);
    await user.click(screen.getByRole("button", { name: "Copy S3 URI" }));
    expect(await navigator.clipboard.readText()).toBe(`s3://my-bucket/${key}`);
    expect(toastSuccessMock).toHaveBeenCalledWith("S3 URI copied");
    expect(searchObjectsMock).toHaveBeenCalledTimes(1);
  });

  it("uses the current scope when Return activates Search with a folder checked", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByLabelText("Select photos"));
    screen.getByRole("button", { name: "Search" }).focus();
    await user.keyboard("{Enter}");
    expect(useAppStore.getState().prefix).toBe("");
    expect(screen.getByLabelText("Search files")).toHaveFocus();
    expect(searchObjectsMock).not.toHaveBeenCalled();
  });

  it("keeps filtering local and restores expanded rows and the filter on Escape", async () => {
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByTestId("disclosure-photos/"));
    await screen.findByText("cover.jpg");
    const filter = screen.getByLabelText("Filter");
    fireEvent.change(filter, { target: { value: "cover" } });
    fireEvent.click(screen.getByLabelText("Select cover.jpg"));
    expect(searchObjectsMock).not.toHaveBeenCalled();
    searchObjectsMock
      .mockResolvedValueOnce(page([], "opaque/+==", 1000))
      .mockResolvedValueOnce(page(["old/2022/cover.jpg"]));
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByLabelText("Select old/2022/cover.jpg")).not.toBeChecked();
    expect(screen.getByText("old/2022/")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Complete · 1 match · 1,001 scanned");
    expect(searchObjectsMock.mock.calls).toEqual([
      ["c1", "my-bucket", "", "cover", null],
      ["c1", "my-bucket", "", "cover", "opaque/+=="],
    ]);
    fireEvent.keyDown(screen.getByLabelText("Search files"), { key: "Escape" });
    expect(screen.getByLabelText("Filter")).toHaveValue("cover");
    expect(screen.getByLabelText("Select cover.jpg")).not.toBeChecked();
    expect(screen.getByTestId("disclosure-photos/")).toHaveAttribute("aria-expanded", "true");
    expect(listObjectsMock).toHaveBeenCalledTimes(2);
  });

  it("searches only under the current prefix and keeps exact keys for duplicate names", async () => {
    seedStore("photos/");
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByRole("button", { name: "Search" }));
    expect(screen.getByLabelText("Search files")).toHaveFocus();
    expect(screen.getByText("my-bucket/photos/")).toBeVisible();
    submit("  ");
    expect(searchObjectsMock).not.toHaveBeenCalled();
    searchObjectsMock.mockResolvedValueOnce(page(["photos/2024/a.jpg", "photos/2025/a.jpg"]));
    submit(" JPG ");
    const second = await screen.findByLabelText("Select 2025/a.jpg");
    expect(searchObjectsMock).toHaveBeenCalledWith("c1", "my-bucket", "photos/", "JPG", null);
    expect(screen.getAllByText("a.jpg")).toHaveLength(2);
    fireEvent.contextMenu(second);
    dialogSaveMock.mockResolvedValueOnce("/tmp/a.jpg");
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(enqueueDownloadMock).toHaveBeenCalledWith(
      expect.objectContaining({ key: "photos/2025/a.jpg", localPath: "/tmp/a.jpg" }),
    ));
    fireEvent.contextMenu(second);
    fireEvent.click(screen.getByRole("button", { name: "Open containing folder" }));
    expect(useAppStore.getState().prefix).toBe("photos/2025/");
    expect(await screen.findByLabelText("Filter")).toHaveValue("");
    await screen.findByText("This folder is empty");
  });

  it("refreshes the containing folder when it is already open", async () => {
    searchObjectsMock.mockResolvedValueOnce(page(["new.txt"]));
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    submit("new");
    fireEvent.contextMenu(await screen.findByText("new.txt"));
    listObjectsMock.mockResolvedValueOnce({ ...page(["new.txt"]), folders: [] });
    fireEvent.click(screen.getByText("Open containing folder"));
    expect(screen.getByLabelText("Filter")).toHaveValue("");
    expect(listObjectsMock).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("new.txt")).toBeVisible();
  });

  it("stops a pending page and resumes from the last successful cursor", async () => {
    const user = userEvent.setup();
    let finish!: (value: unknown) => void;
    searchObjectsMock
      .mockResolvedValueOnce(page(["one.txt"], "next"))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(page(["two.txt"]));
    render(<ObjectBrowser />);
    submit(".txt");
    fireEvent.click(await screen.findByLabelText("Select one.txt"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(searchObjectsMock).toHaveBeenCalledTimes(2);
    screen.getByRole("button", { name: "Cancel" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByLabelText("Search files")).toHaveFocus();
    await act(async () => finish(page(["late.txt"], "wrong")));
    expect(searchObjectsMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("late.txt")).not.toBeInTheDocument();
    screen.getByRole("button", { name: "Resume" }).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByLabelText("Select two.txt")).not.toBeChecked();
    expect(screen.getByLabelText("Select one.txt")).toBeChecked();
    expect(searchObjectsMock).toHaveBeenLastCalledWith("c1", "my-bucket", "", ".txt", "next");
    await user.keyboard("{Escape}");
    expect(screen.getByLabelText("Filter")).toHaveFocus();
  });

  it("dismisses a result menu before Escape exits search", async () => {
    searchObjectsMock.mockResolvedValueOnce(page(["2025/cat.jpg"]));
    render(<ObjectBrowser />);
    submit("cat");
    fireEvent.contextMenu(await screen.findByText("cat.jpg"));
    const field = screen.getByLabelText("Search files");
    expect(field).toHaveFocus();
    expect(screen.getByText("Open containing folder")).toBeVisible();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByText("Open containing folder")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Search files")).toHaveValue("cat");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.getByLabelText("Filter")).toHaveFocus();
  });

  it("previews the full key when navigating results with the same filename", async () => {
    const user = userEvent.setup();
    searchObjectsMock.mockResolvedValueOnce(page(["spring/test.txt", "winter/test.txt"]));
    render(<ObjectBrowser />);
    submit("test");
    await user.click(await screen.findByLabelText("Select spring/test.txt"));
    await user.keyboard("{ArrowDown} ");
    expect(await screen.findByText("Preview text")).toBeVisible();
    expect(readObjectPreviewMock).toHaveBeenCalledWith("c1", "my-bucket", "winter/test.txt", expect.any(Number));
    await user.keyboard(" {Escape}");
    expect(screen.queryByTestId("selection-count")).toBeNull();
    expect(screen.getByLabelText("Search files")).toHaveValue("test");
  });

  it("sorts by filename and limits bulk delete to the matches selected before more arrive", async () => {
    let finish!: (value: unknown) => void;
    searchObjectsMock
      .mockResolvedValueOnce(page(["photos/a/z.jpg", "photos/b/a.jpg"], "more"))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    submit("jpg");
    await screen.findByText("a.jpg");
    expect(document.querySelector("[data-file-key]")).toHaveAttribute("data-file-key", "photos/b/a.jpg");
    const all = screen.getByLabelText("Select matching files");
    fireEvent.click(all);
    await act(async () => finish(page(["photos/c/late.jpg"])));
    expect(all).toBePartiallyChecked();
    expect(screen.getByLabelText("Select photos/c/late.jpg")).not.toBeChecked();
    fireEvent.keyDown(all, { key: "Delete" });
    const review = within(await screen.findByRole("dialog", { name: "Delete 2 objects?" }));
    expect(review.getByText("photos/b/a.jpg")).toBeVisible();
    expect(review.getByText("photos/a/z.jpg")).toBeVisible();
    expect(listKeysUnderMock).not.toHaveBeenCalled();
  });

  it("keeps partial results and retries the failed page without double counting matches", async () => {
    searchObjectsMock
      .mockResolvedValueOnce(page(["a.txt"], "retry/+"))
      .mockRejectedValueOnce(new Error("Service unavailable"))
      .mockResolvedValueOnce(page(["a.txt", "b.txt"]));
    render(<ObjectBrowser />);
    submit("txt");
    expect(await screen.findByRole("alert")).toHaveTextContent("Service unavailable");
    expect(screen.getByText("a.txt")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("b.txt");
    expect(screen.getByRole("status")).toHaveTextContent("2 matches · 3 scanned");
    expect(searchObjectsMock.mock.calls[2]).toEqual(searchObjectsMock.mock.calls[1]);
  });

  it("bounds empty page scans, shows progress and continues on demand", async () => {
    for (let i = 1; i <= 10; i++) searchObjectsMock.mockResolvedValueOnce(page([], String(i), 1000));
    searchObjectsMock.mockResolvedValueOnce(page([], null, 2));
    render(<ObjectBrowser />);
    submit("not present");
    const more = await screen.findByRole("button", { name: "Search more" });
    expect(screen.getByRole("status")).toHaveTextContent("10,000 scanned");
    expect(screen.getByText("No matches yet")).toBeVisible();
    expect(searchObjectsMock).toHaveBeenCalledTimes(10);
    fireEvent.click(more);
    expect(await screen.findByText("No matching files")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("10,002 scanned");
    expect(searchObjectsMock.mock.calls[10][4]).toBe("10");
  });

  it("stops a continuation token cycle without looping forever", async () => {
    searchObjectsMock
      .mockResolvedValueOnce(page([], "a"))
      .mockResolvedValueOnce(page([], "b"))
      .mockResolvedValueOnce(page([], "a"))
      .mockResolvedValueOnce(page(["cat.jpg"]));
    render(<ObjectBrowser />);
    submit("cat");
    expect(await screen.findByRole("alert")).toHaveTextContent("Repeated search cursor");
    expect(searchObjectsMock).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("cat.jpg")).toBeVisible();
    expect(searchObjectsMock.mock.calls[3][4]).toBe("b");
  });

  it("pauses after the page reaching 1,000 matches without dropping the rest of that page", async () => {
    const keys = Array.from({ length: 999 }, (_, i) => `file-${i}.txt`);
    searchObjectsMock
      .mockResolvedValueOnce(page(keys, "second"))
      .mockResolvedValueOnce(page(["a.txt", "b.txt"], "third"))
      .mockResolvedValueOnce(page(["c.txt"]));
    const current = () => true;
    const { result } = renderHook(() => useBucketSearch("c1", "my-bucket", "", current));
    await act(async () => result.current.start("txt"));
    expect(result.current.state?.status).toBe("more");
    expect(result.current.state?.files).toHaveLength(1001);
    expect(searchObjectsMock).toHaveBeenCalledTimes(2);
    await act(async () => { await result.current.resume(); });
    expect(searchObjectsMock.mock.calls[2][4]).toBe("third");
    expect(result.current.state?.status).toBe("complete");
    expect(result.current.state?.files).toHaveLength(1002);
  });

  it("discards late results after a new query or navigation", async () => {
    let first!: (value: unknown) => void;
    let second!: (value: unknown) => void;
    searchObjectsMock
      .mockReturnValueOnce(new Promise((resolve) => { first = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { second = resolve; }));
    render(<ObjectBrowser />);
    submit("old");
    submit("new");
    await act(async () => first(page(["old.txt"], "more")));
    expect(screen.queryByText("old.txt")).not.toBeInTheDocument();
    act(() => useAppStore.getState().selectBucket("another"));
    await act(async () => second(page(["new.txt"], "more")));
    expect(await screen.findByText("report.pdf")).toBeVisible();
    expect(screen.queryByLabelText("Search files")).not.toBeInTheDocument();
    expect(searchObjectsMock).toHaveBeenCalledTimes(2);
  });

  it("revokes changed results and selection without silently restarting a scan", async () => {
    searchObjectsMock.mockResolvedValueOnce(page(["other.jpg", "old/other.jpg"]));
    render(<ObjectBrowser />);
    submit("other");
    fireEvent.click(await screen.findByLabelText("Select other.jpg"));
    await refreshInBackground();
    expect(screen.queryByLabelText("Select other.jpg")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Select old/other.jpg")).not.toBeChecked();
    expect(screen.queryByTestId("selection-count")).not.toBeInTheDocument();
    expect(screen.getByText(/Files changed/)).toBeVisible();
    expect(searchObjectsMock).toHaveBeenCalledTimes(1);
    searchObjectsMock.mockResolvedValueOnce(page(["fresh/other.jpg"]));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByLabelText("Select fresh/other.jpg")).not.toBeChecked();
    expect(screen.queryByLabelText("Select old/other.jpg")).not.toBeInTheDocument();
    expect(searchObjectsMock).toHaveBeenLastCalledWith("c1", "my-bucket", "", "other", null);
  });

  it("keeps scanning through unrelated uploads and ignores a pending page after a matching upload", async () => {
    let finish!: (value: unknown) => void;
    searchObjectsMock
      .mockResolvedValueOnce(page(["keep.txt"], "next"))
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<ObjectBrowser />);
    submit("TXT");
    await screen.findByText("keep.txt");
    await refreshInBackground("other.jpg");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();

    await refreshInBackground("nested/new.txt");
    await act(async () => finish(page(["nested/new.txt"], "late")));
    expect(screen.getByText(/Files changed/)).toBeVisible();
    expect(screen.getByText("keep.txt")).toBeVisible();
    expect(screen.queryByText("new.txt")).not.toBeInTheDocument();
    expect(searchObjectsMock).toHaveBeenCalledTimes(2);
  });

  it("revokes matches inside a folder renamed while search is open, but keeps siblings", async () => {
    let finish!: () => void;
    renamePrefixMock.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    searchObjectsMock.mockResolvedValueOnce(page(["photos/nested/a.jpg", "photos-old/a.jpg"]));
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("photos"));
    fireEvent.click(screen.getByText("Rename"));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByDisplayValue("photos"), { target: { value: "archive" } });
    fireEvent.click(dialog.getByRole("button", { name: "Rename" }));
    expect(renamePrefixMock).toHaveBeenCalledWith("c1", "my-bucket", "photos/", "archive/");

    submit("jpg");
    fireEvent.click(await screen.findByLabelText("Select matching files"));
    await act(async () => finish());
    expect(screen.queryByLabelText("Select photos/nested/a.jpg")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Select photos-old/a.jpg")).toBeChecked();
    expect(screen.getByTestId("selection-count")).toHaveTextContent("1 selected");
  });
});

describe("ObjectBrowser paged listings", () => {
  const file = (key: string, size = 1) => ({ key, etag: "v1", size });
  const more = () => screen.getByRole("button", { name: "Load more" });

  it("skips inline paging controls when navigating in either direction", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    const photos = await screen.findByTestId("disclosure-photos/");
    listObjectsMock.mockResolvedValueOnce({
      folders: [], files: [file("photos/a.jpg")], next_continuation_token: "more",
    });
    await user.click(photos);
    const child = await screen.findByText("a.jpg");
    expect(more()).toBeVisible();
    await user.click(child);
    await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
    expect(screen.getByText("report.pdf").closest("tr")).toHaveFocus();
    expect(screen.getByTestId("selection-count")).toHaveTextContent("2 selected");
    await user.keyboard("{ArrowUp}");
    expect(child.closest("tr")).toHaveFocus();
    expect(listObjectsMock).toHaveBeenCalledTimes(2);
  });

  it("reaches the 1,001st entry and keeps Load more when the filter finds nothing", async () => {
    listObjectsMock
      .mockResolvedValueOnce({
        files: Array.from({ length: 999 }, (_, i) => file(`item-${i}`)),
        folders: ["photos/"], next_continuation_token: "opaque/+==",
      })
      .mockResolvedValueOnce({
        files: [file("z-last.txt")], folders: ["photos/"], next_continuation_token: null,
      });
    render(<ObjectBrowser />);
    fireEvent.change(screen.getByLabelText("Filter"), { target: { value: "z-last" } });
    expect(await screen.findByText("1,000 loaded")).toBeVisible();
    expect(screen.getByText("No matches")).toBeVisible();
    fireEvent.click(more());
    expect(await screen.findByText("z-last.txt")).toBeVisible();
    expect(listObjectsMock).toHaveBeenLastCalledWith("c1", "my-bucket", "", "opaque/+==");
    expect(screen.getByText("1,001 loaded")).toBeVisible();
    fireEvent.click(screen.getByLabelText("Select matching files"));
    expect(screen.getByTestId("selection-count")).toHaveTextContent("1 selected");
    expect(screen.queryByText("Load more")).not.toBeInTheDocument();
  });

  it("sorts newly loaded entries without extending an old Select all", async () => {
    listObjectsMock
      .mockResolvedValueOnce({ files: [file("a", 1)], folders: [], next_continuation_token: "more" })
      .mockResolvedValueOnce({ files: [file("a", 1), file("b", 9)], folders: ["photos/"] });
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByLabelText("Select all"));
    fireEvent.click(screen.getByText("Size"));
    fireEvent.click(more());
    await screen.findByText("b");
    expect(screen.getByLabelText("Select a")).toBeChecked();
    expect(screen.getByLabelText("Select b")).not.toBeChecked();
    expect(screen.getByLabelText("Select all")).toBePartiallyChecked();
    expect(Array.from(document.querySelectorAll("tbody [data-file-key]"), (el) =>
      el.getAttribute("data-file-key"))).toEqual(["b", "a"]);
  });

  it("keeps loaded inline matches and retries the failed page with its own cursor", async () => {
    render(<ObjectBrowser />);
    const photos = await screen.findByTestId("disclosure-photos/");
    listObjectsMock
      .mockResolvedValueOnce({ folders: [], files: [file("photos/a.jpg")], next_continuation_token: "child" })
      .mockRejectedValueOnce(new Error("Page failed"))
      .mockResolvedValueOnce({ folders: ["photos/2024/"], files: [file("photos/b.pdf")] });
    fireEvent.click(photos);
    await screen.findByText("a.jpg");
    fireEvent.click(more());
    expect(await screen.findByRole("alert")).toHaveTextContent("Page failed");
    expect(screen.getByText("a.jpg")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Filter"), { target: { value: "b.pdf" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("b.pdf")).toBeVisible();
    expect(listObjectsMock.mock.calls.slice(-2)).toEqual([
      ["c1", "my-bucket", "photos/", "child"], ["c1", "my-bucket", "photos/", "child"],
    ]);
  });

  it("closes a row menu if an overlapping page replaces the underlying file", async () => {
    let finish!: (page: unknown) => void;
    listObjectsMock
      .mockResolvedValueOnce({ files: [file("report.pdf")], folders: [], next_continuation_token: "more" })
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    fireEvent.contextMenu(screen.getByText("report.pdf"));
    expect(screen.getByText("Rename")).toBeVisible();
    await act(async () => { finish({ files: [{ ...file("report.pdf"), etag: "replacement" }], folders: [] }); });
    expect(screen.queryByText("Rename")).not.toBeInTheDocument();
    expect(screen.getByText("report.pdf")).toBeVisible();
  });

  it("revokes a folder move when its source disappears from the refreshed listing", async () => {
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("photos"));
    fireEvent.click(screen.getByText("Move to…"));
    await screen.findByTestId("copy-tree-row-photos/");
    expect(screen.getByTestId("copy-confirm-button")).toBeEnabled();
    listObjectsMock.mockResolvedValueOnce({ folders: [], files: [file("remaining.pdf")] });
    await refreshInBackground();
    expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
    expect(screen.getByText(/Source changed/)).toBeVisible();
  });

  it("dismisses a folder rename if the source disappears before confirmation", async () => {
    render(<ObjectBrowser />);
    fireEvent.contextMenu(await screen.findByText("photos"));
    fireEvent.click(screen.getByText("Rename"));
    expect(screen.getByDisplayValue("photos")).toBeVisible();
    listObjectsMock.mockResolvedValueOnce({ folders: [], files: [file("remaining.pdf")] });
    await refreshInBackground();
    expect(screen.queryByDisplayValue("photos")).not.toBeInTheDocument();
    expect(renamePrefixMock).not.toHaveBeenCalled();
  });

  it("discards an expanded folder's pending page when its parent refresh fails", async () => {
    let finish!: (page: unknown) => void;
    render(<ObjectBrowser />);
    const photos = await screen.findByTestId("disclosure-photos/");
    listObjectsMock
      .mockResolvedValueOnce({ files: [file("photos/selected")], folders: [], next_continuation_token: "child" })
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("Access denied"));
    fireEvent.click(photos);
    fireEvent.click(await screen.findByLabelText("Select selected"));
    fireEvent.click(more());
    await refreshInBackground();
    await act(async () => { finish({ folders: [], files: [file("photos/stale")] }); });
    expect(screen.queryByTestId("selection-count")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("disclosure-photos/")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("stale")).not.toBeInTheDocument();
  });

  it("discards a late next page after a bucket switch", async () => {
    let finish!: (page: unknown) => void;
    listObjectsMock
      .mockResolvedValueOnce({ files: [file("a")], folders: [], next_continuation_token: "old" })
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await act(async () => { useAppStore.getState().selectBucket("another"); });
    await act(async () => { finish({ files: [file("wrong")], folders: [] }); });
    expect(screen.queryByText("wrong")).not.toBeInTheDocument();
    expect(screen.getByText("report.pdf")).toBeVisible();
  });

  it("coalesces 100 uploads and refreshes the changed expanded folder once, keeping unaffected checks", async () => {
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByTestId("disclosure-photos/"));
    fireEvent.click(await screen.findByLabelText("Select cover.jpg"));
    fireEvent.click(screen.getByTestId("disclosure-photos/2024/"));
    await screen.findByText("Empty");
    listObjectsMock.mockClear();
    vi.useFakeTimers();
    try {
      await act(async () => {
        for (let i = 0; i < 100; i++) finishUpload(`photos/file-${i}`, "folder");
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(listObjectsMock.mock.calls).toEqual([
        ["c1", "my-bucket", ""], ["c1", "my-bucket", "photos/"],
      ]);
      expect(screen.getByLabelText("Select cover.jpg")).toBeChecked();
      expect(screen.getByTestId("disclosure-photos/2024/")).toHaveAttribute("aria-expanded", "true");
    } finally { vi.useRealTimers(); }
  });

  it("refreshes once when storage may have accepted interrupted writes", async () => {
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");
    listObjectsMock.mockClear();
    vi.useFakeTimers();
    try {
      await act(async () => {
        finishUpload("a.txt", "batch", "cancelled");
        finishUpload("b.txt", "batch", "failed");
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(listObjectsMock.mock.calls).toEqual([["c1", "my-bucket", ""]]);
    } finally { vi.useRealTimers(); }
  });

  it("refreshes both expanded sides after a partially failed move", async () => {
    listObjectsMock.mockImplementation(async (_connection, _bucket, prefix) => ({
      folders: prefix ? [] : ["from/", "to/", "other/"], files: [],
    }));
    render(<ObjectBrowser />);
    for (const prefix of ["from/", "to/", "other/"]) {
      fireEvent.click(await screen.findByTestId(`disclosure-${prefix}`));
    }
    await screen.findAllByText("Empty");
    listObjectsMock.mockClear();
    vi.useFakeTimers();
    try {
      await act(async () => {
        subscribeMock.mock.lastCall![0]({
          lastFinished: {
            kind: "move", status: "failed",
            params: {
              srcConnectionId: "c1", srcBucket: "my-bucket", dstConnectionId: "c1", dstBucket: "my-bucket",
              moveObjects: [{ srcKey: "from/file", dstKey: "to/file" }],
            },
          },
        }, { lastFinished: null });
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(listObjectsMock.mock.calls.map((call) => call[2])).toEqual(["", "from/", "to/"]);
    } finally { vi.useRealTimers(); }
  });

  it("retries the fresh cursor after a refresh fails midway through the loaded pages", async () => {
    listObjectsMock
      .mockResolvedValueOnce({ files: [file("first")], folders: [], next_continuation_token: "old" })
      .mockResolvedValueOnce({ files: [file("stale")], folders: [] })
      .mockResolvedValueOnce({ files: [file("first")], folders: [], next_continuation_token: "new" })
      .mockRejectedValueOnce(new Error("Page unavailable"))
      .mockResolvedValueOnce({ files: [file("current")], folders: [] });
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await screen.findByText("stale");
    await refreshInBackground();
    expect(screen.queryByText("stale")).not.toBeInTheDocument();
    expect(screen.getByText("first")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("current")).toBeVisible();
    expect(listObjectsMock.mock.calls.slice(-2)).toEqual([
      ["c1", "my-bucket", "", "new"], ["c1", "my-bucket", "", "new"],
    ]);
  });

  it("waits for a slow batch, including a final queued cancellation, then reloads the full window", async () => {
    listObjectsMock
      .mockResolvedValueOnce({ files: [file("a")], folders: [], next_continuation_token: "old" })
      .mockResolvedValueOnce({ files: [file("b")], folders: [] })
      .mockResolvedValueOnce({ files: [file("a"), file("added")], folders: [], next_continuation_token: "fresh" })
      .mockResolvedValueOnce({ files: [file("b")], folders: [] });
    render(<ObjectBrowser />);
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    fireEvent.click(await screen.findByLabelText("Select b"));
    listObjectsMock.mockClear();
    vi.useFakeTimers();
    try {
      pendingItems = [{ batchId: "batch", status: "queued" }];
      await act(async () => {
        finishUpload("added", "batch");
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(listObjectsMock).not.toHaveBeenCalled();
      pendingItems = [];
      await act(async () => {
        subscribeMock.mock.lastCall![0]({ lastFinished: null }, { lastFinished: null });
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(listObjectsMock.mock.calls).toEqual([
        ["c1", "my-bucket", ""], ["c1", "my-bucket", "", "fresh"],
      ]);
      expect(screen.getByText("added")).toBeVisible();
      expect(screen.getByLabelText("Select b")).toBeChecked();
    } finally { vi.useRealTimers(); }
  });
});

it("requests visible types only, sorts nested rows by the displayed type and reuses unchanged values", async () => {
  isTauriMock.mockReturnValue(true);
  let onVisible!: (rows: { target: Element; isIntersecting: boolean }[]) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: typeof onVisible) { onVisible = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const reveal = async () => {
    await act(async () => {
      onVisible(Array.from(document.querySelectorAll("[data-file-key]"), (target) => ({
        target, isIntersecting: target.getAttribute("data-file-key") !== "report.pdf",
      })));
    });
  };
  try {
    render(<ObjectBrowser />);
    const photos = await screen.findByTestId("disclosure-photos/");
    listObjectsMock.mockResolvedValueOnce({
      folders: [], files: ["photos/first.jpg", "photos/second.png"].map((key) => ({ key, etag: "v1", size: 2 })),
    });
    fireEvent.click(photos);
    await screen.findByText("first.jpg");
    headObjectContentTypesMock.mockResolvedValueOnce({
      "photos/first.jpg": "text/plain", "photos/second.png": "application/octet-stream",
    });
    await reveal();
    expect(headObjectContentTypesMock).toHaveBeenCalledExactlyOnceWith(
      "c1", "my-bucket", ["photos/first.jpg", "photos/second.png"],
    );
    expect(screen.getByText(".pdf")).toBeVisible();
    expect(screen.getByText("application/octet-stream")).toBeVisible();
    fireEvent.click(screen.getByText("Type"));
    expect(document.querySelector("[data-file-key]")).toHaveAttribute("data-file-key", "photos/second.png");
    await refreshInBackground();
    await reveal();
    expect(headObjectContentTypesMock).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});
