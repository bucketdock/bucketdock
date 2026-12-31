import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Modal } from "./modal";

it("keeps the footer outside the scroll area, wraps Tab and restores focus on close", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const view = (open: boolean) => (
    <>
      <button>Open</button>
      <Modal open={open} title="Edit" onClose={onClose} footer={<button>Save</button>}>
        <input aria-label="Name" />
        <button disabled>Disabled</button>
      </Modal>
    </>
  );
  const { rerender } = render(view(false));
  const opener = screen.getByRole("button", { name: "Open" });
  opener.focus();
  rerender(view(true));
  const dialog = screen.getByRole("dialog", { name: "Edit" });
  const input = screen.getByRole("textbox");
  const save = screen.getByRole("button", { name: "Save" });
  const close = screen.getByRole("button", { name: "Close" });
  expect(input).toHaveFocus();
  expect(dialog).toHaveClass("max-h-full", "flex-col", "overflow-hidden");
  expect(close.parentElement).toHaveClass("shrink-0");
  expect(input.parentElement).toHaveClass("overflow-y-auto", "min-h-0");
  expect(save.closest("footer")).toHaveClass("shrink-0");
  expect(save.closest("footer")?.parentElement).toBe(dialog);
  // A raw key event has no default Tab behavior in jsdom. The modal must
  // still reach buttons when native WebKit keyboard navigation skips them.
  expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(false);
  expect(save).toHaveFocus();
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab({ shift: true });
  expect(save).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledOnce();
  rerender(view(false));
  expect(opener).toHaveFocus();
});
