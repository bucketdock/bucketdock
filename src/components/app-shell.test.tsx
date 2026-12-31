import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/tauri")>(),
  isTauri: vi.fn(() => false),
  listConnections: vi.fn(),
  addConnection: vi.fn(),
  deleteConnection: vi.fn(),
}));

import { addConnection, isTauri, listConnections, type Connection } from "@/lib/tauri";
import { useAppStore } from "@/store/app-store";
import { useTransfersStore } from "@/store/transfers-store";
import AppShell from "./app-shell";

const SIDEBAR_KEY = "bucketdock.sidebarWidth";

beforeEach(() => {
  vi.resetAllMocks();
  window.localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState());
  useTransfersStore.setState(useTransfersStore.getInitialState());
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AppShell onboarding", () => {
  const saved: Connection = {
    id: "c1", name: "Photos", provider: "aws", region: "us-east-1",
    endpoint: null, access_key_id: "KEY", bucket_filter: null,
  };

  it("opens the first connection form and returns to browsing after saving", async () => {
    const user = userEvent.setup();
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(listConnections).mockResolvedValue([]);
    vi.mocked(addConnection).mockResolvedValue(saved);
    render(<AppShell />);

    const main = within(screen.getByRole("main"));
    const add = await main.findByRole("button", { name: "Add Connection" });
    expect(main.queryByText("Select a connection")).toBeNull();
    await user.click(add);
    expect(screen.getByLabelText("Name *")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(add).toHaveFocus();

    await user.click(add);
    await user.type(screen.getByLabelText("Name *"), saved.name);
    await user.type(screen.getByRole("textbox", { name: /Access Key ID/ }), "KEY");
    await user.type(screen.getByPlaceholderText("••••••••"), "secret");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(await main.findByText("Select a connection")).toBeVisible();
    expect(add).not.toBeInTheDocument();
    expect(screen.getByText(saved.name)).toBeVisible();

    const sidebar = within(screen.getByRole("complementary"));
    await user.click(sidebar.getByRole("button", { name: "Add connection" }));
    expect(screen.getByRole("dialog", { name: "Add Connection" })).toBeVisible();
    expect(screen.getByLabelText("Name *")).toHaveValue("");
  });

  it("waits for saved connections before offering onboarding", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(listConnections).mockResolvedValue([saved]);
    render(<AppShell />);
    const main = within(screen.getByRole("main"));
    expect(main.getByText("Loading connections…")).toBeVisible();
    expect(screen.queryByRole("button", { name: /add connection/i })).toBeNull();
    expect(await main.findByText("Select a connection")).toBeVisible();
    expect(screen.getByRole("button", { name: "Add connection" })).toBeEnabled();
  });

  it.each([
    ["getItem", "SecurityError"],
    ["setItem", "QuotaExceededError"],
  ] as const)("keeps saved connections usable when localStorage.%s fails", async (method, error) => {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new DOMException("Storage unavailable", error);
    });
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(listConnections).mockResolvedValue([saved]);
    render(<AppShell />);

    expect(await screen.findByText(saved.name)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("collapses transfer history when deleting the last connection reveals onboarding", async () => {
    const user = userEvent.setup();
    useAppStore.setState({ connections: [saved] });
    useTransfersStore.setState({
      open: true,
      items: [{
        id: "tx", name: "photo.jpg", kind: "upload", status: "done", started: true,
        loaded: 1, total: 1, retryProfiles: [saved],
        params: { connectionId: saved.id, bucket: "photos", key: "photo.jpg", localPath: "/photo.jpg" },
      }],
    });
    render(<AppShell />);
    const transfers = screen.getByRole("button", { name: /Transfers/ });
    expect(transfers).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("button", { name: "Connection actions" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = within(screen.getByRole("dialog", { name: "Delete Connection" }));
    await user.click(dialog.getByRole("button", { name: "Delete" }));

    const main = within(screen.getByRole("main"));
    expect(await main.findByRole("button", { name: "Add Connection" })).toBeVisible();
    expect(transfers).toHaveAttribute("aria-expanded", "false");
    await user.click(transfers);
    expect(screen.getByText("photo.jpg")).toBeVisible();
  });

  it("shows recovery steps instead of onboarding and preserves the last location on load failure", async () => {
    const location = { selectedConnectionId: saved.id, selectedBucket: "photos", prefix: "2025/" };
    useAppStore.setState(location);
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(listConnections).mockRejectedValue(new Error("Could not load connections.json"));
    render(<AppShell />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn’t load connections");
    expect(alert).toHaveTextContent(/connections\.json.*quit and reopen BucketDock/);
    expect(alert).toHaveTextContent("~/Library/Application Support/BucketDock");
    expect(screen.queryByRole("button", { name: /add connection/i })).toBeNull();
    expect(screen.queryByText("Connect your storage")).toBeNull();
    expect(useAppStore.getState()).toMatchObject(location);
    const stored = JSON.parse(localStorage.getItem("bucketdock-app-store") ?? "{}");
    expect(stored.state).toEqual(location);
  });
});

describe("AppShell sidebar", () => {
  it("restores a saved width after hydration without a markup mismatch", async () => {
    window.localStorage.setItem(SIDEBAR_KEY, "340");
    const container = document.createElement("div");
    container.innerHTML = renderToString(<AppShell />);
    document.body.appendChild(container);
    expect(container.querySelector("aside")).toHaveStyle({ width: "260px" });

    const onRecoverableError = vi.fn();
    const root = hydrateRoot(container, <AppShell />, { onRecoverableError });
    try {
      await act(async () => {});
      expect(container.querySelector("aside")).toHaveStyle({ width: "340px" });
      expect(onRecoverableError).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it.each([
    ["100", "180px"],
    ["900", "520px"],
    ["invalid", "260px"],
  ])("handles a stored width of %s safely", (stored, expected) => {
    window.localStorage.setItem(SIDEBAR_KEY, stored);
    render(<AppShell />);
    expect(screen.getByRole("complementary")).toHaveStyle({ width: expected });
  });

  it("persists a dragged width and restores the default on double-click", () => {
    const { unmount } = render(<AppShell />);
    fireEvent.mouseDown(
      screen.getByRole("separator", { name: "Resize sidebar" }),
    );
    fireEvent.mouseMove(document, { clientX: 400 });
    fireEvent.mouseUp(document);

    expect(screen.getByRole("complementary")).toHaveStyle({ width: "400px" });
    expect(window.localStorage.getItem(SIDEBAR_KEY)).toBe("400");
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");

    unmount();
    render(<AppShell />);
    expect(screen.getByRole("complementary")).toHaveStyle({ width: "400px" });

    fireEvent.doubleClick(
      screen.getByRole("separator", { name: "Resize sidebar" }),
    );
    expect(screen.getByRole("complementary")).toHaveStyle({ width: "260px" });
    expect(window.localStorage.getItem(SIDEBAR_KEY)).toBe("260");
  });

  it("still renders and resizes when local storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage unavailable", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage unavailable", "SecurityError");
    });

    render(<AppShell />);
    expect(screen.getByRole("complementary")).toHaveStyle({ width: "260px" });
    fireEvent.mouseDown(
      screen.getByRole("separator", { name: "Resize sidebar" }),
    );
    fireEvent.mouseMove(document, { clientX: 350 });
    fireEvent.mouseUp(document);
    expect(screen.getByRole("complementary")).toHaveStyle({ width: "350px" });
  });
});
