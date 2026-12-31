'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/cn';
import { useHydrated } from '@/lib/use-hydrated';
import { X } from 'lucide-react';
import { Button } from './button';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** Disable dismissal while an action that cannot be cancelled is pending. */
  busy?: boolean;
  /** Focus preview content so Space dismisses it without triggering a footer action. */
  closeOnSpace?: boolean;
  className?: string;
}

export function Modal({ open, onClose, title, children, footer, busy, closeOnSpace, className }: ModalProps) {
  const mounted = useHydrated();
  const titleId = React.useId();
  const dialog = React.useRef<HTMLDivElement>(null);
  const body = React.useRef<HTMLDivElement>(null);

  const handleKey = React.useEffectEvent((event: KeyboardEvent) => {
    const panel = dialog.current;
    if (!panel || event.defaultPrevented || event.isComposing) return;
    const space = closeOnSpace && event.key === ' ' &&
      !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
      (event.target === body.current || event.target === panel);
    if (event.key === 'Escape' || space) {
      // A help popover above the form gets the first Escape.
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== panel) return;
      event.preventDefault();
      if (busy || (space && event.repeat)) return;
      onClose();
    }
    if (event.key !== 'Tab') return;
    // Controls can become disabled during a save, or appear after a load.
    const controls = Array.from(panel.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, a[href], audio[controls], video[controls], [tabindex]',
    )).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[hidden], [inert]'));
    // macOS WebKit can skip every button during native Tab navigation,
    // including the last one. Step through all enabled controls explicitly.
    event.preventDefault();
    const index = controls.findIndex((el) => el === document.activeElement);
    const previous = index > 0 ? controls[index - 1] : controls.at(-1);
    const next = controls[index + 1] ?? controls[0];
    ((event.shiftKey ? previous : next) ?? panel).focus();
  });

  React.useLayoutEffect(() => {
    const panel = dialog.current;
    if (!panel || !open || !mounted) return;
    const opener = document.activeElement;
    const first = (closeOnSpace ? body.current : null)
      ?? panel.querySelector<HTMLElement>('input:enabled, select:enabled, textarea:enabled')
      ?? panel.querySelector<HTMLElement>('footer button:enabled')
      ?? panel.querySelector<HTMLElement>('button:enabled');
    (first ?? panel).focus();
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [open, mounted, closeOnSpace]);

  if (!open || !mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-sm"
        onClick={busy ? undefined : onClose}
        aria-hidden="true"
      />
      <div
        ref={dialog}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn(
          'relative z-10 flex flex-col w-full max-w-md max-h-full rounded-2xl bg-white/95 dark:bg-neutral-900/95 backdrop-blur-xl shadow-2xl border border-black/10 dark:border-white/10 overflow-hidden',
          className,
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 py-3 border-b border-black/8 dark:border-white/8">
          <h2 id={titleId} title={title} className="truncate text-sm font-semibold">{title}</h2>
          <Button variant="ghost" size="icon" className="shrink-0" disabled={busy} onClick={onClose} aria-label="Close">
            <X className="w-4 h-4" />
          </Button>
        </div>
        <div ref={body} tabIndex={0} className="min-h-0 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
        {footer && (
          <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-black/8 dark:border-white/8 px-5 py-3">
            {footer}
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}
