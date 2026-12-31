import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const addConnectionMock = vi.fn();
const updateConnectionMock = vi.fn();
const testConnectionMock = vi.fn();

vi.mock("@/lib/tauri", () => ({
  isTauri: () => false,
  addConnection: (...args: unknown[]) => addConnectionMock(...args),
  updateConnection: (...args: unknown[]) => updateConnectionMock(...args),
  testConnection: (...args: unknown[]) => testConnectionMock(...args),
}));

const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();
vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}));

import ConnectionFormModal from "@/components/connection-form-modal";
import ConnectionsSidebar from "@/components/connections-sidebar";
import { useTransfersStore } from "@/store/transfers-store";
import { useAppStore } from "@/store/app-store";

beforeEach(() => {
  useTransfersStore.setState({ items: [], lastFinished: null });
  addConnectionMock.mockReset();
  updateConnectionMock.mockReset();
  testConnectionMock.mockReset();
  toastSuccessMock.mockReset();
  toastErrorMock.mockReset();

  useAppStore.setState({
    connections: [],
    selectedConnectionId: null,
    selectedBucket: null,
    prefix: "",
    back: [],
    forward: [],
    buckets: {},
  });
});

function renderCreateModal(onClose = vi.fn()) {
  render(<ConnectionFormModal open onClose={onClose} />);
  return { onClose };
}

describe("ConnectionFormModal", () => {
  it("allows draft testing but prevents changing credentials during an active transfer", () => {
    const initial = {
      id: "c1", name: "Team", provider: "aws" as const, region: "us-east-1",
      endpoint: null, access_key_id: "KEY", bucket_filter: null,
    };
    useTransfersStore.setState({ items: [{
      id: "tx", kind: "move", name: "photos", status: "running", started: true,
      loaded: 0, total: 1, retryProfiles: [initial],
      params: {
        srcConnectionId: "c1", srcBucket: "a", dstConnectionId: "c1", dstBucket: "b",
        moveObjects: [{ srcKey: "photos/a", dstKey: "photos/a", etag: "v1" }],
      },
    }] });
    render(<ConnectionFormModal open onClose={vi.fn()} initial={initial} />);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Test" })).toBeEnabled();
    act(() => useTransfersStore.getState().applyProgress("tx", 1, 1, "done"));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("reports partial access from the sidebar and restores focus after editing", async () => {
    const user = userEvent.setup();
    useAppStore.setState({ connections: [{
      id: "c1", name: "Team", provider: "aws", region: "us-east-1",
      endpoint: null, access_key_id: "KEY", bucket_filter: "private,docs",
    }] });
    testConnectionMock.mockResolvedValueOnce({ buckets: [
      { name: "private", error: "AccessDenied" }, { name: "docs", error: null },
    ] });
    render(<ConnectionsSidebar onAddConnection={vi.fn()} />);
    const menu = screen.getByRole("button", { name: "Connection actions" });
    await user.click(menu);
    await user.click(screen.getByRole("button", { name: "Test" }));
    expect(testConnectionMock).toHaveBeenCalledWith(
      expect.objectContaining({ bucket_filter: "private,docs", secret_access_key: "" }), "c1",
    );
    expect(toastErrorMock).toHaveBeenCalledWith("Team · 1 of 2 accessible", { description: "private" });
    expect(toastSuccessMock).not.toHaveBeenCalled();

    await user.click(menu);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("Name *")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(menu).toHaveFocus();
  });

  it("ignores a saved test result after the same profile ID is edited", async () => {
    const user = userEvent.setup();
    const saved = {
      id: "c1", name: "Team", provider: "aws" as const, region: "us-east-1",
      endpoint: null, access_key_id: "KEY", bucket_filter: null,
    };
    useAppStore.setState({ connections: [saved] });
    let finish!: (value: { count: number }) => void;
    testConnectionMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<ConnectionsSidebar onAddConnection={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Connection actions" }));
    await user.click(screen.getByRole("button", { name: "Test" }));
    act(() => useAppStore.getState().updateConnectionLocal({ ...saved, region: "eu-west-1" }));
    await act(async () => finish({ count: 2 }));
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("dismisses a help popover before the connection form", async () => {
    const user = userEvent.setup();
    const { onClose } = renderCreateModal();
    expect(screen.getByLabelText("Name *")).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "When to use this" }));
    expect(screen.getByRole("dialog", { name: "When to use this" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "When to use this" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("dismisses bucket help when scrolling moves the trigger or the window resizes", async () => {
    const user = userEvent.setup();
    const { onClose } = renderCreateModal();
    const help = screen.getByRole("button", { name: "When to use this" });
    const scrollArea = screen.getByRole("group").parentElement!;

    await user.click(help);
    fireEvent.scroll(scrollArea);
    expect(help).toHaveAttribute("aria-expanded", "true");
    vi.spyOn(help, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 16, 16));
    fireEvent.scroll(scrollArea);
    expect(help).toHaveAttribute("aria-expanded", "false");

    await user.click(help);
    expect(help).toHaveAttribute("aria-expanded", "true");
    fireEvent.resize(window);
    expect(help).toHaveAttribute("aria-expanded", "false");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("preserves saved provider settings and clears unsaved credentials on reopen", async () => {
    const user = userEvent.setup();
    const initial = {
      id: "custom-1",
      name: "Existing",
      provider: "custom" as const,
      endpoint: "https://storage.example.com",
      region: "eu-central-1",
      access_key_id: "AKIA",
      bucket_filter: null,
    };
    const props = { onClose: vi.fn(), initial };
    const { rerender } = render(<ConnectionFormModal open {...props} />);

    expect(screen.getByRole("textbox", { name: /Region/i })).toHaveValue("eu-central-1");
    await user.type(screen.getByLabelText(/Secret Access Key/i, { selector: "input" }), "unsaved-secret");
    await user.clear(screen.getByLabelText("Name *"));
    await user.type(screen.getByLabelText("Name *"), "Unsaved name");

    rerender(<ConnectionFormModal open={false} {...props} />);
    rerender(<ConnectionFormModal open {...props} />);

    expect(screen.getByLabelText("Name *")).toHaveValue("Existing");
    expect(screen.getByLabelText(/Secret Access Key/i, { selector: "input" })).toHaveValue("");
    expect(screen.getByRole("textbox", { name: /Region/i })).toHaveValue("eu-central-1");
  });

  it("updates region and R2 endpoint from input changes while allowing a custom endpoint", async () => {
    const user = userEvent.setup();
    renderCreateModal();
    await user.selectOptions(screen.getByLabelText("Provider *"), "r2");
    expect(screen.getByRole("textbox", { name: /Region/i })).toHaveValue("auto");
    await user.type(screen.getByLabelText("Account ID"), "account123");
    const endpoint = screen.getByRole("textbox", { name: /Endpoint/i });
    expect(endpoint).toHaveValue("https://account123.r2.cloudflarestorage.com");

    await user.clear(endpoint);
    await user.type(endpoint, "https://account123.eu.r2.cloudflarestorage.com");
    await user.type(screen.getByLabelText("Name *"), "R2 EU");
    expect(endpoint).toHaveValue("https://account123.eu.r2.cloudflarestorage.com");

    await user.selectOptions(screen.getByLabelText("Provider *"), "aws");
    expect(screen.getByRole("textbox", { name: /Region/i })).toHaveValue("us-east-1");
  });

  it("loads a different connection when the edit target changes while open", () => {
    const initial = {
      id: "c1", name: "First", provider: "aws" as const,
      endpoint: null, region: "eu-west-1", access_key_id: "KEY1", bucket_filter: null,
    };
    const onClose = vi.fn();
    const { rerender } = render(<ConnectionFormModal open onClose={onClose} initial={initial} />);
    rerender(<ConnectionFormModal open onClose={onClose} initial={{ ...initial, id: "c2", name: "Second", region: "eu-west-2" }} />);
    expect(screen.getByLabelText("Name *")).toHaveValue("Second");
    expect(screen.getByRole("textbox", { name: /Region/i })).toHaveValue("eu-west-2");
  });

  it("creates a connection, trims input, and updates local store", async () => {
    const user = userEvent.setup();
    const created = {
      id: "conn-1",
      name: "Prod",
      provider: "aws" as const,
      endpoint: null,
      region: "us-east-1",
      access_key_id: "AKIA",
      bucket_filter: "bucket-a,bucket-b",
    };
    addConnectionMock.mockResolvedValueOnce(created);

    const { onClose } = renderCreateModal();

    await user.type(screen.getByLabelText("Name *"), "  Prod  ");
    const regionInput = screen.getByRole("textbox", { name: /Region/i });
    await user.clear(regionInput);
    await user.type(regionInput, "  us-east-1  ");
    await user.type(
      screen.getByRole("textbox", { name: /Access Key ID/i }),
      "  AKIA  ",
    );
    await user.type(screen.getByPlaceholderText("••••••••"), "  SECRET  ");
    await user.type(
      screen.getByPlaceholderText("my-bucket, another-bucket"),
      " bucket-a,bucket-b ",
    );

    await user.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(addConnectionMock).toHaveBeenCalledTimes(1));
    expect(addConnectionMock).toHaveBeenCalledWith({
      name: "Prod",
      provider: "aws",
      region: "us-east-1",
      endpoint: null,
      access_key_id: "AKIA",
      secret_access_key: "SECRET",
      bucket_filter: "bucket-a,bucket-b",
    });
    expect(useAppStore.getState().connections).toEqual([created]);
    expect(toastSuccessMock).toHaveBeenCalledWith("Connection added");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("tests the edited draft and shows every inaccessible bucket without saving", async () => {
    const user = userEvent.setup();
    const initial = {
      id: "c1", name: "Existing", provider: "custom" as const, endpoint: "https://old.example.com",
      region: "us-east-1", access_key_id: "OLD", bucket_filter: null,
    };
    testConnectionMock.mockResolvedValueOnce({ buckets: [
      { name: "photos", error: null },
      { name: "private", error: "AccessDenied" },
      { name: "docs", error: null },
    ] });
    render(<ConnectionFormModal open onClose={vi.fn()} initial={initial} />);
    fireEvent.change(screen.getByLabelText("Region *"), { target: { value: "eu-west-1" } });
    fireEvent.change(screen.getByLabelText("Endpoint *"), { target: { value: "https://new.example.com" } });
    fireEvent.change(screen.getByLabelText(/Access Key ID/i, { selector: "input" }), { target: { value: "NEW" } });
    const filter = screen.getByPlaceholderText("my-bucket, another-bucket");
    await user.type(filter, "photos, private, docs");
    await user.click(screen.getByRole("button", { name: "Test" }));
    expect(testConnectionMock).toHaveBeenCalledWith({
      name: "Existing", provider: "custom", endpoint: "https://new.example.com", region: "eu-west-1",
      access_key_id: "NEW", bucket_filter: "photos, private, docs", secret_access_key: "",
    }, "c1");
    const result = await screen.findByRole("alert");
    expect(result).toHaveTextContent("2 of 3 accessible");
    expect(result).toHaveTextContent("private · Access denied");
    expect(result).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Test" })).toHaveFocus();
    expect(updateConnectionMock).not.toHaveBeenCalled();
    expect(addConnectionMock).not.toHaveBeenCalled();
    await user.clear(filter);
    expect(screen.queryByRole("alert")).toBeNull();

    await user.type(screen.getByLabelText(/Secret Access Key/i, { selector: "input" }), "changed");
    testConnectionMock.mockResolvedValueOnce({ count: 1 });
    await user.click(screen.getByRole("button", { name: "Test" }));
    expect(testConnectionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ secret_access_key: "changed", bucket_filter: null }), "c1",
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Found 1 bucket");
  });

  it("keeps R2 at auto, rejects bucket URLs, and preserves jurisdiction when editing", async () => {
    const user = userEvent.setup();
    const initial = {
      id: "r2", name: "Europe", provider: "r2" as const,
      endpoint: "https://account.eu.r2.cloudflarestorage.com", region: "wrong",
      access_key_id: "AKIA", bucket_filter: null,
    };
    render(<ConnectionFormModal open onClose={vi.fn()} initial={initial} />);
    const region = screen.getByLabelText("Region *");
    expect(region).toHaveAttribute("readonly");
    expect(region).toHaveValue("auto");
    expect(screen.getByLabelText("Account ID")).toHaveValue("account");
    await user.type(screen.getByLabelText("Account ID"), "2");
    const endpoint = screen.getByRole("textbox", { name: /Endpoint/ });
    expect(endpoint).toHaveValue("https://account2.eu.r2.cloudflarestorage.com");
    await user.clear(screen.getByLabelText("Account ID"));
    expect(endpoint).toHaveValue("");
    await user.type(screen.getByLabelText("Account ID"), "replacement");
    expect(endpoint).toHaveValue("https://replacement.eu.r2.cloudflarestorage.com");
    await user.type(endpoint, "/bucket");
    expect(endpoint).toHaveAttribute("aria-invalid", "true");
    const test = screen.getByRole("button", { name: "Test" });
    expect(test).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(endpoint, { target: { value: initial.endpoint } });
    testConnectionMock.mockRejectedValueOnce(new Error("AccessDenied"));
    await user.click(test);
    expect(testConnectionMock).toHaveBeenCalledWith(
      expect.objectContaining({ region: "auto", endpoint: initial.endpoint }), initial.id,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("bucket-scoped");
  });

  it("tests and saves the same normalized R2 draft after a jurisdiction change", async () => {
    const user = userEvent.setup();
    const initial = {
      id: "c1", name: "R2", provider: "r2" as const, region: "legacy-region",
      endpoint: "https://old.eu.r2.cloudflarestorage.com", access_key_id: "KEY", bucket_filter: null,
    };
    const endpoint = "https://replacement.fedramp.r2.cloudflarestorage.com";
    testConnectionMock.mockResolvedValueOnce({ count: 2 });
    updateConnectionMock.mockResolvedValueOnce({ ...initial, region: "auto", endpoint });
    render(<ConnectionFormModal open onClose={vi.fn()} initial={initial} />);
    fireEvent.change(screen.getByRole("textbox", { name: /Endpoint/ }), {
      target: { value: "  https://old.fedramp.r2.cloudflarestorage.com  " },
    });
    const account = screen.getByLabelText("Account ID");
    await user.clear(account);
    await user.type(account, "replacement");
    await user.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Found 2 buckets");
    const [draft] = testConnectionMock.mock.calls[0];
    expect(draft).toMatchObject({ endpoint, region: "auto", secret_access_key: "" });
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(updateConnectionMock).toHaveBeenCalledWith(initial.id, draft);
  });

  it("keeps keyboard and pointer dismissal consistent during a pending test", async () => {
    const user = userEvent.setup();
    const { onClose } = renderCreateModal();
    await user.type(screen.getByLabelText("Name *"), "AWS");
    await user.type(screen.getByRole("textbox", { name: /Access Key ID/i }), "AKIA");
    await user.type(screen.getByPlaceholderText("••••••••"), "secret");
    let finish!: (value: { count: number }) => void;
    testConnectionMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await user.click(screen.getByRole("button", { name: "Test" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
    expect(screen.getByLabelText("Name *")).toBeDisabled();
    await user.keyboard("{Escape}");
    fireEvent.click(screen.getByRole("dialog").previousElementSibling!);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish({ count: 0 }));
    expect(screen.getByRole("status")).toHaveTextContent("Found 0 buckets");
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows R2 save errors in the form and keeps the footer actions available", async () => {
    const user = userEvent.setup();
    addConnectionMock.mockRejectedValueOnce(new Error("AccessDenied: no"));

    const { onClose } = renderCreateModal();

    await user.type(screen.getByLabelText("Name *"), "Prod");
    await user.selectOptions(screen.getByLabelText("Provider *"), "r2");
    await user.type(screen.getByLabelText("Account ID"), "account123");
    await user.type(
      screen.getByRole("textbox", { name: /Access Key ID/i }),
      "AKIA",
    );
    await user.type(screen.getByPlaceholderText("••••••••"), "SECRET");
    await user.click(screen.getByRole("button", { name: "Add" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Failed to save.*Access denied/);
    expect(alert).toHaveFocus();
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().connections).toHaveLength(0);

    const footer = screen.getByRole("dialog").querySelector("footer");
    for (const name of ["Test", "Cancel", "Add"]) {
      const button = screen.getByRole("button", { name });
      expect(footer).toContainElement(button);
      expect(button).toBeEnabled();
    }
    await user.type(screen.getByLabelText("Account ID"), "4");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
