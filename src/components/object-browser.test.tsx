import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  act,
  fireEvent,
  render,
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

// Model an unrelated upload finishing while the browser is still open.
async function refreshInBackground() {
  vi.useFakeTimers();
  try {
    await act(async () => {
      finishUpload("other.jpg");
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
  it("keeps a filtered ancestor navigable without offering whole-folder operations", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);
    await user.click(await screen.findByTestId("disclosure-photos/"));
    await user.type(screen.getByLabelText("Filter"), "cover.jpg");
    fireEvent.contextMenu(screen.getByText("photos"));
    for (const name of ["Download", "Copy to…", "Move to…", "Delete", "Rename"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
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

describe("ObjectBrowser header bulk actions", () => {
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

  it("exposes bulk copy and move actions in the header for multi-selection", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    await screen.findByText("report.pdf");
    await user.click(screen.getByLabelText("Select report.pdf"));
    await user.click(screen.getByLabelText("Select photos"));

    await user.click(screen.getByTestId("overflow-menu-trigger"));
    const menu = await screen.findByTestId("overflow-menu");

    expect(
      within(menu).getByRole("menuitem", { name: "Copy to…" }),
    ).toBeEnabled();
    expect(
      within(menu).getByRole("menuitem", { name: "Move to…" }),
    ).toBeEnabled();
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

  it("does not toggle a row's checkbox when clicking elsewhere on the row", async () => {
    const user = userEvent.setup();
    render(<ObjectBrowser />);

    const fileName = await screen.findByText("report.pdf");
    const checkbox = screen.getByLabelText(
      "Select report.pdf",
    ) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    // Click the row body (the file name cell) — selection must not change.
    await user.click(fileName);
    expect(checkbox.checked).toBe(false);
  });

  it("toggles selection only when the row's checkbox is clicked", async () => {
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

describe("ObjectBrowser Name column resizing", () => {
  it("persists resized Name column width in localStorage", async () => {
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");

    const resizeHandle = screen.getByLabelText("Resize Name column");
    fireEvent.mouseDown(resizeHandle, { clientX: 300 });
    fireEvent.mouseMove(window, { clientX: 420 });
    fireEvent.mouseUp(window);

    const stored = window.localStorage.getItem(
      "bucketdock.objectBrowser.nameColWidth",
    );
    expect(stored).not.toBeNull();
    expect(Number(stored)).toBeGreaterThan(360);
  });

  it("persists resized Type/Storage/Size/Modified column widths", async () => {
    render(<ObjectBrowser />);
    await screen.findByText("report.pdf");

    const cases = [
      {
        label: "Resize Type column",
        key: "bucketdock.objectBrowser.typeColWidth",
        baseline: 140,
      },
      {
        label: "Resize Storage column",
        key: "bucketdock.objectBrowser.storageColWidth",
        baseline: 140,
      },
      {
        label: "Resize Size column",
        key: "bucketdock.objectBrowser.sizeColWidth",
        baseline: 110,
      },
      {
        label: "Resize Modified column",
        key: "bucketdock.objectBrowser.modifiedColWidth",
        baseline: 170,
      },
    ] as const;

    for (const c of cases) {
      const resizeHandle = screen.getByLabelText(c.label);
      fireEvent.mouseDown(resizeHandle, { clientX: 200 });
      fireEvent.mouseMove(window, { clientX: 260 });
      fireEvent.mouseUp(window);

      const stored = window.localStorage.getItem(c.key);
      expect(stored).not.toBeNull();
      expect(Number(stored)).toBeGreaterThan(c.baseline);
    }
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

describe("ObjectBrowser paged listings", () => {
  const file = (key: string, size = 1) => ({ key, etag: "v1", size });
  const more = () => screen.getByRole("button", { name: "Load more" });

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
