import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// ── Tauri command mocks ──────────────────────────────────────────────────────
//
// The tree picker drives `listObjects` for navigation, `listBuckets` for the
// bucket dropdown, and `createFolder` for the inline "New Folder" button.
// We control them directly so the tests assert only the modal's own
// state-machine, never network behaviour.

const listBucketsMock = vi.fn();
const listObjectsMock = vi.fn();
const listKeysUnderMock = vi.fn();
const getObjectMetadataMock = vi.fn();
const existingObjectsMock = vi.fn();
const createFolderMock = vi.fn();
const enqueueCopyMock = vi.fn();
const enqueueMoveMock = vi.fn();

vi.mock("@/lib/tauri", () => ({
  existingObjects: (...args: unknown[]) => existingObjectsMock(...args),
  getObjectMetadata: (...args: unknown[]) => getObjectMetadataMock(...args),
  listBuckets: (...args: unknown[]) => listBucketsMock(...args),
  listObjects: (...args: unknown[]) => listObjectsMock(...args),
  listKeysUnder: (...args: unknown[]) => listKeysUnderMock(...args),
  createFolder: (...args: unknown[]) => createFolderMock(...args),
}));

vi.mock("@/store/transfers-store", () => ({
  useTransfersStore: Object.assign(
    (
      selector: (s: {
        enqueueCopy: typeof enqueueCopyMock;
        enqueueMove: typeof enqueueMoveMock;
      }) => unknown,
    ) =>
      selector({
        enqueueCopy: enqueueCopyMock,
        enqueueMove: enqueueMoveMock,
      }),
    {
      getState: () => ({
        enqueueCopy: enqueueCopyMock,
        enqueueMove: enqueueMoveMock,
      }),
    },
  ),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn(),
  },
}));

import { useAppStore } from "@/store/app-store";
import CopyToModal from "@/components/copy-to-modal";

function seedStore() {
  useAppStore.setState({
    connections: [
      {
        id: "c1",
        name: "Test Conn",
        provider: "aws",
        endpoint: null,
        region: "us-east-1",
        access_key_id: "AKIA",
        bucket_filter: null,
      },
    ],
    selectedConnectionId: "c1",
    selectedBucket: "src-bucket",
    prefix: "",
    buckets: {},
  });
}

beforeEach(() => {
  listBucketsMock.mockReset();
  listObjectsMock.mockReset();
  listKeysUnderMock.mockReset();
  getObjectMetadataMock.mockReset().mockResolvedValue({ etag: "metadata-etag" });
  existingObjectsMock.mockReset().mockResolvedValue([]);
  createFolderMock.mockReset();
  enqueueCopyMock.mockReset();
  enqueueMoveMock.mockReset();
  seedStore();

  listBucketsMock.mockResolvedValue([
    { name: "src-bucket", creation_date: null },
    { name: "dst-bucket", creation_date: null },
  ]);
  listKeysUnderMock.mockResolvedValue([]);
  createFolderMock.mockResolvedValue(undefined);

  // A small two-level folder tree we can expand.
  listObjectsMock.mockImplementation(
    async (_conn: string, _bucket: string, prefix: string) => {
      if (prefix === "") return { folders: ["photos/", "docs/"], files: [] };
      if (prefix === "photos/") return { folders: ["photos/2024/"], files: [] };
      return { folders: [], files: [] };
    },
  );
});

function renderModal(
  overrides: Partial<React.ComponentProps<typeof CopyToModal>> = {},
) {
  return render(
    <CopyToModal
      open
      onClose={() => {}}
      srcConnectionId="c1"
      srcBucket="src-bucket"
      keys={["report.pdf"]}
      {...overrides}
    />,
  );
}

describe("CopyToModal tree picker", () => {
  it("renders the bucket root as the initial destination", async () => {
    renderModal();
    await waitFor(() =>
      expect(listObjectsMock).toHaveBeenCalledWith("c1", "src-bucket", ""),
    );
    expect(screen.getByTestId("copy-destination")).toHaveTextContent(
      "src-bucket/",
    );
  });

  it("expands a folder when its disclosure triangle is clicked, without changing the selection", async () => {
    const user = userEvent.setup();
    renderModal();

    await screen.findByTestId("copy-tree-row-photos/");
    await user.click(screen.getByTestId("copy-tree-disclosure-photos/"));

    await waitFor(() =>
      expect(listObjectsMock).toHaveBeenCalledWith(
        "c1",
        "src-bucket",
        "photos/",
      ),
    );
    // Child appears.
    await screen.findByTestId("copy-tree-row-photos/2024/");
    // Selection still on root.
    expect(screen.getByTestId("copy-destination")).toHaveTextContent(
      "src-bucket/",
    );
  });

  it("selects a folder as the destination when its row body is clicked", async () => {
    const user = userEvent.setup();
    renderModal();

    await user.click(await screen.findByTestId("copy-tree-row-photos/"));
    expect(screen.getByTestId("copy-destination")).toHaveTextContent(
      "src-bucket/photos/",
    );
  });

  it("never doubles a prefix when expanding nested folders", async () => {
    const user = userEvent.setup();
    renderModal();

    await user.click(await screen.findByTestId("copy-tree-disclosure-photos/"));
    await user.click(
      await screen.findByTestId("copy-tree-disclosure-photos/2024/"),
    );

    for (const call of listObjectsMock.mock.calls) {
      expect(call[2]).not.toContain("photos/photos");
    }
  });
});

describe("CopyToModal Create Folder", () => {
  it("keeps the editor reachable after creating multiple folder levels at once", async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(await screen.findByTestId("copy-tree-row-photos/"));
    await user.click(screen.getByTestId("copy-create-folder-button"));
    await user.type(screen.getByTestId("copy-new-folder-input"), "new/album");
    listObjectsMock.mockImplementation(async (_conn, _bucket, prefix) => {
      if (prefix === "photos/") return { folders: ["photos/new/"], files: [] };
      if (prefix === "photos/new/") return { folders: ["photos/new/album/"], files: [] };
      return { folders: [], files: [] };
    });
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(screen.getByTestId("copy-create-folder-button")).toBeEnabled());
    expect(screen.getByTestId("copy-destination")).toHaveTextContent("src-bucket/photos/new/album/");
    await user.click(screen.getByTestId("copy-create-folder-button"));
    expect(screen.getByTestId("copy-new-folder-input")).toHaveFocus();
    expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
  });

  it("does not fall back to the parent if the new path cannot be listed", async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(await screen.findByTestId("copy-tree-row-photos/"));
    await user.click(screen.getByTestId("copy-tree-disclosure-__root__"));
    await user.click(screen.getByTestId("copy-create-folder-button"));
    await user.type(screen.getByTestId("copy-new-folder-input"), "new/album");
    listObjectsMock
      .mockResolvedValueOnce({ folders: ["photos/new/"], files: [] })
      .mockRejectedValueOnce(new Error("Access denied"));
    await user.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText(/Access denied/)).toBeVisible();
    expect(screen.getByTestId("copy-destination")).toHaveTextContent("src-bucket/photos/new/album/");
    expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
    expect(enqueueCopyMock).not.toHaveBeenCalled();
  });

  it("keeps the folder editor available when the selected parent is filtered or collapsed", async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(await screen.findByTestId("copy-tree-row-photos/"));
    await user.type(screen.getByTestId("copy-tree-filter"), "docs");
    await user.click(screen.getByTestId("copy-tree-disclosure-__root__"));
    await user.click(screen.getByTestId("copy-create-folder-button"));

    expect(screen.getByTestId("copy-new-folder-input")).toHaveFocus();
    expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
    const tree = screen.getByRole("list", { name: "Destination folder tree" });
    await user.click(within(tree).getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("copy-confirm-button")).toBeEnabled();
  });

  it("creates a folder under the selected destination and selects it", async () => {
    const user = userEvent.setup();
    renderModal();

    await user.click(await screen.findByTestId("copy-tree-row-photos/"));
    await user.click(screen.getByTestId("copy-create-folder-button"));

    const input = await screen.findByTestId("copy-new-folder-input");
    await user.type(input, "new-album");
    expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() =>
      expect(createFolderMock).toHaveBeenCalledWith(
        "c1",
        "src-bucket",
        "photos/new-album/",
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("copy-destination")).toHaveTextContent(
        "src-bucket/photos/new-album/",
      ),
    );
    expect(screen.getByTestId("copy-confirm-button")).toBeEnabled();
  });
});

describe("CopyToModal Move mode", () => {
  it("queues a move batch (not a copy) when mode='move'", async () => {
    const user = userEvent.setup();
    renderModal({
      mode: "move",
      keys: ["report.pdf"],
      sourceEtags: new Map([["report.pdf", "original"]]),
    });

    await user.click(await screen.findByTestId("copy-tree-row-photos/"));
    await user.click(screen.getByTestId("copy-confirm-button"));

    await waitFor(() => expect(enqueueMoveMock).toHaveBeenCalledTimes(1));
    expect(enqueueCopyMock).not.toHaveBeenCalled();

    const batch = enqueueMoveMock.mock.calls[0][0];
    expect(batch.srcConnectionId).toBe("c1");
    expect(batch.srcBucket).toBe("src-bucket");
    expect(batch.objects).toHaveLength(1);
    expect(batch.objects[0]).toMatchObject({
      srcKey: "report.pdf",
      dstKey: "photos/report.pdf",
      etag: "original",
    });
  });

  it("uses copy (not move) by default", async () => {
    const user = userEvent.setup();
    renderModal();

    await user.click(await screen.findByTestId("copy-tree-row-photos/"));
    await user.click(screen.getByTestId("copy-confirm-button"));

    await waitFor(() => expect(enqueueCopyMock).toHaveBeenCalledTimes(1));
    expect(enqueueMoveMock).not.toHaveBeenCalled();
  });
});

describe("CopyToModal destination filter", () => {
  it("hides tree rows whose folder name does not match the filter query", async () => {
    const user = userEvent.setup();
    renderModal();

    // Both top-level folders visible by default.
    await screen.findByTestId("copy-tree-row-photos/");
    expect(screen.getByTestId("copy-tree-row-docs/")).toBeInTheDocument();

    const filter = screen.getByTestId("copy-tree-filter");
    await user.type(filter, "photo");

    expect(screen.getByTestId("copy-tree-row-photos/")).toBeInTheDocument();
    expect(screen.queryByTestId("copy-tree-row-docs/")).not.toBeInTheDocument();
  });

  it("shows an empty-state hint when no folder matches the query", async () => {
    const user = userEvent.setup();
    renderModal();

    await screen.findByTestId("copy-tree-row-photos/");
    const filter = screen.getByTestId("copy-tree-filter");
    await user.type(filter, "zzz");

    expect(screen.getByText(/No folders match/i)).toBeInTheDocument();
  });

  it("keeps a parent row visible when a loaded descendant subfolder matches", async () => {
    const user = userEvent.setup();
    renderModal();

    await screen.findByTestId("copy-tree-row-photos/");
    await user.click(screen.getByTestId("copy-tree-disclosure-photos/"));
    await screen.findByTestId("copy-tree-row-photos/2024/");

    const filter = screen.getByTestId("copy-tree-filter");
    await user.type(filter, "2024");

    expect(screen.getByTestId("copy-tree-row-photos/")).toBeInTheDocument();
    expect(
      screen.getByTestId("copy-tree-row-photos/2024/"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("copy-tree-row-docs/")).not.toBeInTheDocument();
  });
});

describe("transfer safety", () => {
  async function submit(keys: string[], mode: "copy" | "move" = "move") {
    const user = userEvent.setup();
    renderModal({ keys, mode });
    await user.click(await screen.findByTestId("copy-tree-row-photos/"));
    const submit = screen.getByTestId("copy-confirm-button");
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    return user;
  }

  async function confirm(user: ReturnType<typeof userEvent.setup>, label: string) {
    const button = await screen.findByRole("button", { name: label });
    expect(enqueueCopyMock).not.toHaveBeenCalled();
    expect(enqueueMoveMock).not.toHaveBeenCalled();
    await user.click(button);
  }

  it("blocks a nested move to the actual parent before listing the source", async () => {
    await submit(["photos/2024/"]);
    expect(listKeysUnderMock).not.toHaveBeenCalled();
    expect(enqueueMoveMock).not.toHaveBeenCalled();
  });

  it("preserves paths when two selected files share a name", async () => {
    const user = await submit(["a/report.csv", "b/report.csv"]);
    const paths = screen.getByRole("region", { name: "Transfer paths" });
    for (const key of ["a/report.csv", "b/report.csv"]) {
      const row = within(paths).getByText("src-bucket/" + key).closest("tr")!;
      expect(within(row).getByText("src-bucket/photos/" + key)).toBeVisible();
    }
    expect(existingObjectsMock).toHaveBeenCalledWith(
      "c1", "src-bucket", ["photos/a/report.csv", "photos/b/report.csv"], [],
    );
    await confirm(user, "Move 2 objects");
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([
      { dstKey: "photos/a/report.csv" }, { dstKey: "photos/b/report.csv" },
    ]);
  });

  it("copies only the reviewed objects as a single batch across buckets", async () => {
    const user = userEvent.setup();
    listKeysUnderMock.mockResolvedValue([{ key: "a/" }, { key: "a/notes.txt" }]);
    existingObjectsMock.mockResolvedValueOnce(["omit.txt"]);
    renderModal({ keys: ["a/", "omit.txt"] });
    await screen.findByTestId("copy-tree-row-photos/");
    await user.selectOptions(screen.getAllByRole("combobox")[1], "dst-bucket");
    await user.click(screen.getByRole("button", { name: "Review copy" }));
    await user.click(await screen.findByRole("button", { name: "Skip" }));

    expect(screen.getByText("2 objects to copy · 1 skipped")).toBeVisible();
    expect(screen.getByText("src-bucket/omit.txt").closest("tr")).toHaveTextContent("Skipped");
    expect(screen.getByText("dst-bucket/a/notes.txt")).toBeVisible();
    expect(existingObjectsMock).toHaveBeenCalledOnce();
    await confirm(user, "Copy 2 objects");
    expect(existingObjectsMock).toHaveBeenCalledTimes(2);
    expect(existingObjectsMock).toHaveBeenLastCalledWith("c1", "dst-bucket", ["a/", "a/notes.txt"], ["a/"]);
    expect(listKeysUnderMock).toHaveBeenCalledOnce();
    const batchId = enqueueCopyMock.mock.calls[0][0].batchId;
    expect(batchId).toBeTruthy();
    expect(enqueueCopyMock.mock.calls).toMatchObject([
      [{ batchId, srcKey: "a/", dstBucket: "dst-bucket", dstKey: "a/" }],
      [{ batchId, srcKey: "a/notes.txt", dstBucket: "dst-bucket", dstKey: "a/notes.txt" }],
    ]);
    expect(enqueueMoveMock).not.toHaveBeenCalled();
  });

  it.each(["copy", "move"] as const)("requires a new %s confirmation when a numbered path becomes occupied", async (mode) => {
    existingObjectsMock
      .mockResolvedValueOnce(["photos/f.csv"])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(["photos/f (2).csv"]);
    const user = await submit(["f.csv"], mode);
    const label = mode === "move" ? "Move 1 object" : "Copy 1 object";
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    expect(screen.getByText("src-bucket/photos/f (2).csv")).toBeVisible();
    await confirm(user, label);
    expect(screen.getByRole("alert")).toHaveTextContent(/updated paths/);
    expect(screen.queryByText("src-bucket/photos/f (2).csv")).toBeNull();
    expect(screen.getByText("src-bucket/photos/f (3).csv")).toBeVisible();
    await confirm(user, label);
    expect(existingObjectsMock).toHaveBeenLastCalledWith("c1", "src-bucket", ["photos/f (3).csv"], []);
    const queued = mode === "move" ? enqueueMoveMock.mock.calls[0][0].objects[0] : enqueueCopyMock.mock.calls[0][0];
    expect(queued).toMatchObject({ srcKey: "f.csv", dstKey: "photos/f (3).csv" });
  });

  it("asks again for new conflicts and lets the user reverse an all-skipped decision", async () => {
    listKeysUnderMock.mockResolvedValue([{ key: "a/x", etag: "original" }]);
    existingObjectsMock.mockResolvedValueOnce([]).mockResolvedValueOnce(["photos/a/"]);
    const user = await submit(["a/"]);
    await confirm(user, "Move 1 object");
    expect(screen.getByRole("alert")).toHaveTextContent("photos/a/");
    await user.click(screen.getByRole("button", { name: "Skip" }));
    expect(screen.getByText("0 objects to move · 1 skipped")).toBeVisible();
    expect(screen.getByRole("button", { name: "Move 0 objects" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Keep both" }));
    expect(screen.getByText("src-bucket/photos/a (2)/x")).toBeVisible();
    await confirm(user, "Move 1 object");
    expect(listKeysUnderMock).toHaveBeenCalledOnce();
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([
      { srcKey: "a/x", dstKey: "photos/a (2)/x", etag: "original" },
    ]);
  });

  it("pages a large folder and discards the old paths after choosing a different destination", async () => {
    listKeysUnderMock.mockResolvedValue(Array.from({ length: 101 }, (_, i) => ({ key: `a/${i}.txt` })));
    const user = await submit(["a/"], "copy");
    expect(screen.getByText("src-bucket/photos/a/0.txt")).toBeVisible();
    expect(screen.queryByText("src-bucket/photos/a/100.txt")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("src-bucket/photos/a/100.txt")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByTestId("copy-tree-row-docs/"));
    await user.click(screen.getByRole("button", { name: "Review copy" }));
    expect(screen.queryByText("src-bucket/photos/a/0.txt")).toBeNull();
    expect(screen.getByText("src-bucket/docs/a/0.txt")).toBeVisible();
    expect(enqueueCopyMock).not.toHaveBeenCalled();
  });

  it("shows a late name change first even if the file was on a later page", async () => {
    listKeysUnderMock.mockResolvedValue(Array.from({ length: 100 }, (_, i) => ({ key: `a/${i}.txt` })));
    existingObjectsMock.mockResolvedValueOnce(["photos/f.csv"])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(["photos/f (2).csv"]);
    const user = await submit(["a/", "f.csv"], "copy");
    await user.click(screen.getByRole("button", { name: "Keep both" }));
    expect(screen.queryByText("src-bucket/photos/f (2).csv")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("src-bucket/photos/f (2).csv")).toBeVisible();
    await confirm(user, "Copy 101 objects");
    expect(screen.getByRole("alert")).toHaveTextContent(/updated paths/);
    expect(screen.getByText("1 to 100 of 101")).toBeVisible();
    const first = screen.getAllByRole("row")[1];
    expect(first).toHaveTextContent("src-bucket/photos/f (3).csv");
    expect(first).toHaveTextContent("Updated");
    await confirm(user, "Copy 101 objects");
    expect(enqueueCopyMock).toHaveBeenCalledTimes(101);
    expect(enqueueCopyMock.mock.calls[100][0]).toMatchObject({ srcKey: "f.csv", dstKey: "photos/f (3).csv" });
  });

  it("rechecks the remaining destinations only on confirmation after Skip", async () => {
    existingObjectsMock.mockResolvedValueOnce(["photos/a"]).mockResolvedValueOnce(["photos/b"]);
    const user = await submit(["a", "b", "c"]);
    await user.click(screen.getByRole("button", { name: "Skip" }));
    expect(existingObjectsMock).toHaveBeenCalledOnce();
    await confirm(user, "Move 2 objects");
    expect(existingObjectsMock).toHaveBeenLastCalledWith("c1", "src-bucket", ["photos/b", "photos/c"], []);
    expect(screen.getByRole("alert")).toHaveTextContent("2 destinations already exist");
    await user.click(screen.getByRole("button", { name: "Skip" }));
    expect(screen.getByText("1 object to move · 2 skipped")).toBeVisible();
    await confirm(user, "Move 1 object");
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([{ srcKey: "c", dstKey: "photos/c" }]);
  });

  it("never queues a failed or cancelled final destination check", async () => {
    const user = await submit(["a", "b"], "copy");
    existingObjectsMock.mockRejectedValueOnce(new Error("Access denied"));
    await confirm(user, "Copy 2 objects");
    let finish!: (keys: string[]) => void;
    existingObjectsMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await confirm(user, "Copy 2 objects");
    expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
    await user.keyboard("{Escape}");
    await act(async () => finish([]));
    expect(enqueueCopyMock).not.toHaveBeenCalled();
  });

  it("pins metadata for missing file and folder ETags before conflict review", async () => {
    listKeysUnderMock.mockResolvedValue([{ key: "a/", etag: null }, { key: "a/child", etag: "v1" }]);
    existingObjectsMock.mockResolvedValueOnce(["photos/file.txt"]);
    const user = await submit(["file.txt", "a/"]);
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    await confirm(user, "Move 3 objects");
    expect(getObjectMetadataMock.mock.calls).toEqual([
      ["c1", "src-bucket", "file.txt"], ["c1", "src-bucket", "a/"],
    ]);
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([
      { srcKey: "file.txt", dstKey: "photos/file (2).txt", etag: "metadata-etag" },
      { srcKey: "a/", etag: "metadata-etag" },
      { srcKey: "a/child", etag: "v1" },
    ]);
  });

  it.each([null, "", "*", '"*"', '"   "'])("queues nothing when metadata has an invalid ETag (%s)", async (etag) => {
    getObjectMetadataMock.mockResolvedValueOnce({ etag });
    await submit(["file.txt"]);
    expect(getObjectMetadataMock).toHaveBeenCalledOnce();
    expect(existingObjectsMock).not.toHaveBeenCalled();
    expect(enqueueMoveMock).not.toHaveBeenCalled();
  });

  it("ignores an ETag lookup after the dialog is cancelled", async () => {
    let finish!: (metadata: { etag: string }) => void;
    getObjectMetadataMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const user = await submit(["f.csv", "g.csv"]);
    await user.keyboard("{Escape}");
    await act(async () => finish({ etag: "late" }));
    expect(getObjectMetadataMock).toHaveBeenCalledOnce();
    expect(existingObjectsMock).not.toHaveBeenCalled();
    expect(enqueueMoveMock).not.toHaveBeenCalled();
  });

  it("moves empty folders as objects, including nested markers", async () => {
    listKeysUnderMock.mockResolvedValue([{ key: "a/", etag: "v1" }, { key: "a/b/", etag: "v2" }]);
    const user = await submit(["a/"]);
    expect(screen.getByText("src-bucket/photos/a/b/")).toBeVisible();
    await confirm(user, "Move 2 objects");
    expect(enqueueMoveMock.mock.calls[0][0].objects).toEqual([
      { sourceFolder: "a/", srcKey: "a/", dstKey: "photos/a/", etag: "v1" },
      { sourceFolder: "a/", srcKey: "a/b/", dstKey: "photos/a/b/", etag: "v2" },
    ]);
  });

  it("does not partially queue an empty or failed selection", async () => {
    const user = await submit(["f", "missing/"]);
    expect(enqueueMoveMock).not.toHaveBeenCalled();
    listKeysUnderMock.mockRejectedValue(new Error("offline"));
    await user.click(screen.getByTestId("copy-confirm-button"));
    expect(enqueueMoveMock).not.toHaveBeenCalled();
    expect(existingObjectsMock).not.toHaveBeenCalled();
  });

  it("requires a decision on conflicts and rechecks numbered alternatives", async () => {
    existingObjectsMock.mockResolvedValueOnce(["photos/f.csv"]).mockResolvedValueOnce(["photos/f (2).csv"]);
    const user = await submit(["f.csv"]);
    expect(screen.getByRole("alert")).toHaveTextContent("src-bucket/photos/f.csv");
    expect(enqueueMoveMock).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    expect(screen.getByText("src-bucket/photos/f (3).csv")).toBeVisible();
    expect(screen.getByText("Renamed")).toBeVisible();
    await confirm(user, "Move 1 object");
    expect(enqueueMoveMock.mock.calls[0][0].objects[0].dstKey).toBe("photos/f (3).csv");
  });

  it("asks again if another folder becomes occupied while checking Keep both", async () => {
    listKeysUnderMock.mockResolvedValue([{ key: "a/file", etag: "v1" }]);
    existingObjectsMock
      .mockResolvedValueOnce(["photos/f.csv"])
      .mockResolvedValueOnce(["photos/a/"]);
    const user = await submit(["f.csv", "a/", "unchanged"]);
    expect(screen.getByRole("alert")).not.toHaveTextContent("photos/a/");

    await user.click(screen.getByRole("button", { name: "Keep both" }));
    expect(enqueueMoveMock).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("2 destinations already exist");
    expect(screen.getByRole("alert")).toHaveTextContent("photos/a/");

    await user.click(screen.getByRole("button", { name: "Skip" }));
    await confirm(user, "Move 1 object");
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([{ srcKey: "unchanged" }]);
    expect(listKeysUnderMock).toHaveBeenCalledTimes(1);
  });

  it("keeps both without merging into a different selected implicit folder", async () => {
    listKeysUnderMock
      .mockResolvedValueOnce([{ key: "a/x" }])
      .mockResolvedValueOnce([{ key: "a (2)/y" }]);
    existingObjectsMock.mockResolvedValueOnce(["photos/a/x"]);
    const user = await submit(["a/", "a (2)/"]);
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    await confirm(user, "Move 2 objects");
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([
      { srcKey: "a/x", dstKey: "photos/a (3)/x" },
      { srcKey: "a (2)/y", dstKey: "photos/a (2)/y" },
    ]);
  });

  it("reserves selected sources when choosing a numbered replacement", async () => {
    existingObjectsMock.mockResolvedValueOnce(["photos/f.csv"]);
    const user = await submit(["f.csv", "photos/f (2).csv"]);
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    await confirm(user, "Move 2 objects");
    expect(enqueueMoveMock).toHaveBeenCalledTimes(1);
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([
      { srcKey: "f.csv", dstKey: "photos/f (3).csv" },
      { srcKey: "photos/f (2).csv", dstKey: "photos/photos/f (2).csv" },
    ]);
  });

  it("probes implicit destination folders even when their children differ", async () => {
    listKeysUnderMock.mockResolvedValue([{ key: "a/file", etag: "original" }]);
    existingObjectsMock.mockResolvedValueOnce(["photos/a/"]).mockResolvedValueOnce(["photos/a (2)/"]);
    const user = await submit(["a/"]);
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    expect(screen.getByText("src-bucket/photos/a (3)/file")).toBeVisible();
    await confirm(user, "Move 1 object");
    expect(existingObjectsMock).toHaveBeenLastCalledWith(
      "c1", "src-bucket", ["photos/a (3)/file"], ["photos/a (3)/"],
    );
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([
      { srcKey: "a/file", dstKey: "photos/a (3)/file", sourceFolder: "a/", etag: "original" },
    ]);
    expect(listKeysUnderMock).toHaveBeenCalledTimes(1);
  });

  it("skips an occupied implicit folder even without a marker or direct key conflict", async () => {
    listKeysUnderMock.mockResolvedValue([{ key: "a/file" }]);
    existingObjectsMock.mockResolvedValueOnce(["photos/a/"]);
    const user = await submit(["a/", "unrelated"]);
    await user.click(await screen.findByRole("button", { name: "Skip" }));
    await confirm(user, "Move 1 object");
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([{ srcKey: "unrelated" }]);
  });

  it("does not revive a pending Keep both when a source listing changes and reverts", async () => {
    let finish!: (keys: string[]) => void;
    existingObjectsMock.mockResolvedValueOnce(["photos/f.csv"])
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const user = await submit(["f.csv"]);
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    await act(async () => useAppStore.getState().setPrefix("somewhere-else/"));
    await act(async () => useAppStore.getState().setPrefix(""));
    await act(async () => finish([]));
    expect(enqueueMoveMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Source changed/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep both" })).toBeDisabled();
  });

  it("skips the whole conflicting folder and retains its sources", async () => {
    listKeysUnderMock.mockResolvedValue([{ key: "a/x" }, { key: "a/y" }]);
    existingObjectsMock.mockResolvedValueOnce(["photos/a/x"]);
    const user = await submit(["a/", "b"]);
    await user.click(await screen.findByRole("button", { name: "Skip" }));
    expect(screen.getByText("1 object to move · 2 skipped")).toBeVisible();
    expect(screen.getAllByText("Skipped")).toHaveLength(2);
    await confirm(user, "Move 1 object");
    expect(enqueueMoveMock.mock.calls[0][0].objects).toMatchObject([{ srcKey: "b" }]);
    expect(listKeysUnderMock).toHaveBeenCalledTimes(1);
  });

  it("revokes the plan when Escape closes a pending folder listing", async () => {
    let finish!: (value: { key: string }[]) => void;
    listKeysUnderMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const user = await submit(["a/"]);
    await user.keyboard("{Escape}");
    await act(async () => finish([{ key: "a/f" }]));
    expect(existingObjectsMock).not.toHaveBeenCalled();
    expect(enqueueMoveMock).not.toHaveBeenCalled();
  });

  it.each(["empty", "error"])("clears the previous bucket when the next list is %s", async (result) => {
    const user = userEvent.setup();
    const [profile] = useAppStore.getState().connections;
    useAppStore.setState({ connections: [profile, { ...profile, id: "c2" }] });
    renderModal({ mode: "move" });
    await screen.findByTestId("copy-tree-row-photos/");
    if (result === "empty") listBucketsMock.mockResolvedValue([]);
    else listBucketsMock.mockRejectedValue(new Error("Access denied"));
    await user.selectOptions(screen.getAllByRole("combobox")[0], "c2");
    expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
    expect(screen.getByTestId("copy-create-folder-button")).toBeDisabled();
    expect(screen.queryByTestId("copy-tree-row-photos/")).toBeNull();
    expect(listObjectsMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a stale listing after switching buckets and a failed destination", async () => {
    const user = userEvent.setup();
    let finish!: (value: { folders: string[] }) => void;
    listObjectsMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("Access denied"));
    renderModal();
    await waitFor(() => expect(listObjectsMock).toHaveBeenCalledTimes(1));
    await user.selectOptions(screen.getAllByRole("combobox")[1], "dst-bucket");
    await screen.findByText("Access denied");
    await act(async () => finish({ folders: ["stale/"] }));
    expect(screen.queryByText("stale")).toBeNull();
    expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
    expect(screen.getByTestId("copy-create-folder-button")).toBeDisabled();
    expect(listObjectsMock).toHaveBeenCalledTimes(2);
  });
});

it("guards the same storage under another saved profile", async () => {
  const user = userEvent.setup();
  const [profile] = useAppStore.getState().connections;
  useAppStore.setState({ connections: [profile, { ...profile, id: "c2" }] });
  renderModal({ mode: "move" });
  await screen.findByTestId("copy-tree-row-photos/");
  await user.selectOptions(screen.getAllByRole("combobox")[0], "c2");
  const button = screen.getByTestId("copy-confirm-button");
  await waitFor(() => expect(button).toBeEnabled());
  await user.click(button);
  expect(existingObjectsMock).not.toHaveBeenCalled();
  expect(enqueueMoveMock).not.toHaveBeenCalled();
});

it("blocks equivalent endpoints with different host case, default ports and trailing slashes", async () => {
  const user = userEvent.setup();
  const [profile] = useAppStore.getState().connections;
  useAppStore.setState({ connections: [
    { ...profile, provider: "custom", endpoint: "https://STORAGE.example:443/tenant/" },
    { ...profile, provider: "custom", id: "c2", endpoint: "https://storage.example/tenant" },
  ] });
  renderModal({ mode: "move" });
  await screen.findByTestId("copy-tree-row-photos/");
  await user.selectOptions(screen.getAllByRole("combobox")[0], "c2");
  const button = screen.getByTestId("copy-confirm-button");
  await waitFor(() => expect(button).toBeEnabled());
  await user.click(button);
  expect(existingObjectsMock).not.toHaveBeenCalled();
  expect(enqueueMoveMock).not.toHaveBeenCalled();
});

it.each(["planning", "confirming"])("invalidates a move when a source ETag changes while %s", async (step) => {
  const user = userEvent.setup();
  let finish!: (value: string[]) => void;
  if (step === "confirming") existingObjectsMock.mockResolvedValueOnce([]);
  existingObjectsMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const props = {
    open: true, onClose: () => {}, srcConnectionId: "c1", srcBucket: "src-bucket",
    keys: step === "planning" ? ["report.pdf"] : ["report.pdf", "notes.txt"], mode: "move" as const,
  };
  const etags = (report: string) => new Map([["report.pdf", report], ["notes.txt", "v1"]]);
  const modal = renderModal({ ...props, sourceEtags: etags("old") });
  await user.click(await screen.findByTestId("copy-tree-row-photos/"));
  await user.click(screen.getByTestId("copy-confirm-button"));
  if (step === "confirming") await user.click(await screen.findByRole("button", { name: "Move 2 objects" }));
  expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
  modal.rerender(<CopyToModal {...props} sourceEtags={etags("new")} />);
  await act(async () => finish([]));
  expect(enqueueMoveMock).not.toHaveBeenCalled();
  expect(screen.getByText(/Source changed/i)).toBeVisible();
  expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
});

it("stops the entire batch if two source listings map to the same output", async () => {
  const user = userEvent.setup();
  listKeysUnderMock.mockResolvedValue([{ key: "a/f", etag: "v1" }]);
  renderModal({ keys: ["a/", "a/f"], mode: "move" });
  await user.click(await screen.findByTestId("copy-tree-row-photos/"));
  await user.click(screen.getByTestId("copy-confirm-button"));
  expect(enqueueMoveMock).not.toHaveBeenCalled();
  expect(existingObjectsMock).not.toHaveBeenCalled();
});

describe("CopyToModal pagination", () => {
  it("finds destinations after a page containing only files, including inside a filtered folder", async () => {
    const user = userEvent.setup();
    listObjectsMock
      .mockResolvedValueOnce({ folders: [], files: [{ key: "a" }], next_continuation_token: "root" })
      .mockResolvedValueOnce({ folders: ["photos/"], files: [] })
      .mockResolvedValueOnce({ folders: ["photos/old/"], files: [], next_continuation_token: "nested" })
      .mockResolvedValueOnce({ folders: ["photos/old/", "photos/new/"], files: [] });
    renderModal();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(listObjectsMock).toHaveBeenLastCalledWith("c1", "src-bucket", "", "root");
    await user.click(screen.getByTestId("copy-tree-disclosure-photos/"));
    await user.type(screen.getByTestId("copy-tree-filter"), "new");
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(listObjectsMock).toHaveBeenLastCalledWith("c1", "src-bucket", "photos/", "nested");
    await user.click(screen.getByTestId("copy-tree-row-photos/new/"));
    expect(screen.getByTestId("copy-destination")).toHaveTextContent("src-bucket/photos/new/");
    await user.clear(screen.getByTestId("copy-tree-filter"));
    expect(screen.getAllByTestId("copy-tree-row-photos/old/")).toHaveLength(1);
  });

  it("reveals Retry when selecting a collapsed destination whose contents cannot be listed", async () => {
    const user = userEvent.setup();
    renderModal();
    const photos = await screen.findByTestId("copy-tree-row-photos/");
    listObjectsMock.mockRejectedValueOnce(new Error("Access denied"));
    await user.click(photos);
    expect(screen.getByTestId("copy-confirm-button")).toBeDisabled();
    await user.type(screen.getByTestId("copy-tree-filter"), "unrelated");
    expect(screen.getByText("Access denied")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByTestId("copy-confirm-button")).toBeEnabled();
  });

  it("keeps earlier folders on a page failure and retries only on request", async () => {
    const user = userEvent.setup();
    listObjectsMock
      .mockResolvedValueOnce({ folders: ["old/"], files: [], next_continuation_token: "root" })
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce({ folders: ["new/"], files: [] });
    renderModal();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Network error");
    expect(listObjectsMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("copy-tree-row-old/")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(listObjectsMock).toHaveBeenLastCalledWith("c1", "src-bucket", "", "root");
    expect(screen.getByTestId("copy-tree-row-new/")).toBeVisible();
    expect(screen.getByTestId("copy-tree-row-old/")).toBeVisible();
  });

  it("ignores an older destination's late next page", async () => {
    const user = userEvent.setup();
    let finish!: (page: unknown) => void;
    listObjectsMock
      .mockResolvedValueOnce({ folders: ["old/"], files: [], next_continuation_token: "root" })
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    renderModal();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    await user.selectOptions(screen.getAllByRole("combobox")[1], "dst-bucket");
    await act(async () => { finish({ folders: ["stale/"], files: [] }); });
    expect(screen.queryByTestId("copy-tree-row-stale/")).not.toBeInTheDocument();
    expect(screen.getByTestId("copy-tree-row-photos/")).toBeVisible();
  });
});
