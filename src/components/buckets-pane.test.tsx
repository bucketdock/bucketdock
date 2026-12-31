import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BucketInfo, Connection } from "@/lib/tauri";

const { listBucketsMock, listObjectsMock } = vi.hoisted(() => ({
  listBucketsMock: vi.fn(), listObjectsMock: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@/lib/tauri", async () => ({
  ...(await vi.importActual<typeof import("@/lib/tauri")>("@/lib/tauri")),
  listBuckets: listBucketsMock,
  listObjects: listObjectsMock,
  isTauri: () => true,
}));

import BucketsPane from "./buckets-pane";
import ConnectionsSidebar from "./connections-sidebar";
import ObjectBrowser from "./object-browser";
import { useAppStore } from "@/store/app-store";

const connections: Connection[] = ["c1", "c2"].map((id) => ({
  id,
  name: id === "c1" ? "First connection" : "Second connection",
  provider: "aws",
  endpoint: null,
  region: "us-east-1",
  access_key_id: "TEST_KEY",
  bucket_filter: null,
}));

beforeEach(() => {
  listBucketsMock.mockReset();
  listBucketsMock.mockResolvedValue([]);
  listObjectsMock.mockReset();
  listObjectsMock.mockResolvedValue({ files: [], folders: [] });
  window.localStorage.clear();
  useAppStore.setState({
    connections,
    selectedConnectionId: "c1",
    selectedBucket: null,
    prefix: "",
    back: [],
    forward: [],
    buckets: {},
  });
});

describe("BucketsPane", () => {
  it("validates a persisted bucket and restores its prefix after retry without a sidebar", async () => {
    useAppStore.setState({ selectedBucket: "saved", prefix: "images/" });
    listBucketsMock.mockRejectedValueOnce(new Error("Temporary listing error"));
    listBucketsMock.mockResolvedValueOnce([{ name: "saved", creation_date: null }]);
    render(<ObjectBrowser />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(listObjectsMock).not.toHaveBeenCalled();
    await userEvent.setup().click(retry);
    expect(await screen.findByText("This folder is empty")).toBeVisible();
    expect(listObjectsMock).toHaveBeenCalledExactlyOnceWith("c1", "saved", "images/");
  });

  it("does not substitute another bucket when the restored one is absent", async () => {
    useAppStore.setState({ selectedBucket: "removed", prefix: "old/" });
    listBucketsMock.mockResolvedValueOnce([{ name: "other", creation_date: null }]);
    render(<><ConnectionsSidebar onAddConnection={vi.fn()} /><ObjectBrowser /></>);
    expect(await screen.findByTestId("sidebar-bucket-other")).toBeVisible();
    expect(useAppStore.getState().selectedBucket).toBeNull();
    expect(listObjectsMock).not.toHaveBeenCalled();
  });

  it("removes cached sidebar actions after a refresh fails", async () => {
    useAppStore.setState({ buckets: { c1: [{ name: "stale", creation_date: null }] } });
    listBucketsMock.mockRejectedValueOnce(new Error("Temporary listing error"));
    render(<><ConnectionsSidebar onAddConnection={vi.fn()} /><BucketsPane connectionId="c1" /></>);
    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh buckets" }));
    expect(await screen.findByRole("button", { name: "Retry" })).toBeVisible();
    expect(screen.queryByTestId("sidebar-bucket-stale")).not.toBeInTheDocument();
  });

  it("shares the sidebar request and never auto-selects a bucket under another connection", async () => {
    let finish!: (list: BucketInfo[]) => void;
    listBucketsMock.mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    render(<><ConnectionsSidebar onAddConnection={vi.fn()} /><BucketsPane connectionId="c1" /></>);
    expect(listBucketsMock).toHaveBeenCalledTimes(1);
    await act(async () => { useAppStore.getState().selectConnection("c2"); });
    await act(async () => { finish([{ name: "first-only", creation_date: null }]); });
    expect(useAppStore.getState().selectedBucket).toBeNull();
    expect(useAppStore.getState().buckets.c2).toEqual([]);
  });

  it("ignores an old listing after an in-place profile edit", async () => {
    let finish!: (list: BucketInfo[]) => void;
    listBucketsMock.mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    const updated = [{ name: "new", creation_date: null }];
    listBucketsMock.mockResolvedValueOnce(updated);
    render(<BucketsPane connectionId="c1" />);
    await act(async () => {
      useAppStore.getState().updateConnectionLocal({ ...connections[0], region: "eu-west-1" });
    });
    await act(async () => { finish([{ name: "old", creation_date: null }]); });
    expect(useAppStore.getState().buckets.c1).toEqual(updated);
    expect(screen.getByRole("button", { name: "new" })).toBeVisible();
  });

  it("keeps Retry available when a previous profile succeeds after the edited profile fails", async () => {
    let finishOld!: (list: BucketInfo[]) => void;
    listBucketsMock.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }));
    listBucketsMock.mockRejectedValueOnce(new Error("Access denied"));
    render(<BucketsPane connectionId="c1" />);
    await act(async () => {
      useAppStore.getState().updateConnectionLocal({ ...connections[0], region: "eu-west-1" });
    });
    expect(await screen.findByRole("button", { name: "Retry" })).toBeVisible();
    await act(async () => { finishOld([]); });
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("uses cached buckets until refreshed and lets the user select a new bucket", async () => {
    const user = userEvent.setup();
    useAppStore.setState({
      buckets: { c1: [{ name: "cached-bucket", creation_date: null }] },
    });
    let resolveRefresh!: (buckets: BucketInfo[]) => void;
    listBucketsMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    render(<BucketsPane connectionId="c1" />);
    expect(screen.getByRole("button", { name: "cached-bucket" })).toBeVisible();
    expect(listBucketsMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Refresh buckets" }));
    expect(listBucketsMock).toHaveBeenCalledWith("c1");
    expect(screen.getByRole("button", { name: "cached-bucket" })).toBeVisible();

    const updated = [{ name: "new-bucket", creation_date: null }];
    await act(async () => {
      resolveRefresh(updated);
    });
    expect(
      screen.queryByRole("button", { name: "cached-bucket" }),
    ).not.toBeInTheDocument();
    expect(useAppStore.getState().buckets.c1).toEqual(updated);
    await user.click(screen.getByRole("button", { name: "new-bucket" }));
    expect(useAppStore.getState().selectedBucket).toBe("new-bucket");
  });

  it("keeps a ListBuckets network error distinct from a permissions failure", async () => {
    listBucketsMock.mockRejectedValueOnce(new Error("ListBuckets: dispatch failure"));
    render(<BucketsPane connectionId="c1" />);
    expect(await screen.findByText(/couldn't reach the endpoint/i)).toBeVisible();
    expect(screen.queryByText("These credentials can’t list buckets")).not.toBeInTheDocument();
  });

  it("explains a scoped-credentials error and recovers after retry", async () => {
    const user = userEvent.setup();
    listBucketsMock.mockRejectedValueOnce(
      new Error("AccessDenied: ListBuckets"),
    );
    render(<BucketsPane connectionId="c1" />);
    expect(
      await screen.findByText("These credentials can’t list buckets"),
    ).toBeVisible();

    const buckets = [{ name: "recovered-bucket", creation_date: null }];
    listBucketsMock.mockResolvedValueOnce(buckets);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("button", { name: "recovered-bucket" }),
    ).toBeVisible();
    expect(
      screen.queryByText("These credentials can’t list buckets"),
    ).not.toBeInTheDocument();
    expect(useAppStore.getState().buckets.c1).toEqual(buckets);
    expect(listBucketsMock).toHaveBeenCalledTimes(2);
  });

  it("clears the previous connection's error while the next connection loads", async () => {
    listBucketsMock.mockRejectedValueOnce(new Error("AccessDenied"));
    const { rerender } = render(<BucketsPane connectionId="c1" />);
    await screen.findByText("These credentials can’t list buckets");

    let resolveNext!: (buckets: BucketInfo[]) => void;
    listBucketsMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveNext = resolve;
      }),
    );
    rerender(<BucketsPane connectionId="c2" />);
    expect(screen.getByText("Second connection")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(listBucketsMock).toHaveBeenLastCalledWith("c2");

    await act(async () => {
      resolveNext([]);
    });
    expect(screen.getByText("No buckets visible")).toBeVisible();
  });

  it("ignores a late failure from the previous connection when the next one is cached", async () => {
    let rejectOld!: (error: Error) => void;
    listBucketsMock.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectOld = reject;
      }),
    );
    useAppStore.setState({
      buckets: { c2: [{ name: "second-bucket", creation_date: null }] },
    });
    const { rerender } = render(<BucketsPane connectionId="c1" />);
    rerender(<BucketsPane connectionId="c2" />);
    await act(async () => {
      rejectOld(new Error("AccessDenied"));
    });

    expect(screen.getByRole("button", { name: "second-bucket" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(listBucketsMock).toHaveBeenCalledTimes(1);
  });
});
