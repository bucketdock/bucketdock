'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';
import { ShieldCheck, Info, AlertTriangle, X } from 'lucide-react';

type Tone = 'info' | 'security' | 'warning';

interface Props {
  tone?: Tone;
  label?: string;
  children: React.ReactNode;
  className?: string;
}

const toneStyles: Record<Tone, { btn: string; panel: string; Icon: React.ComponentType<{ className?: string }> }> = {
  info: {
    btn: 'text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200',
    panel:
      'border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300',
    Icon: Info,
  },
  security: {
    btn: 'text-emerald-500/70 hover:text-emerald-600 dark:text-emerald-400/70 dark:hover:text-emerald-300',
    panel:
      'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200',
    Icon: ShieldCheck,
  },
  warning: {
    btn: 'text-amber-500/80 hover:text-amber-600 dark:text-amber-400/80 dark:hover:text-amber-300',
    panel:
      'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200',
    Icon: AlertTriangle,
  },
};

const PANEL_WIDTH = 288;

export function InfoHint({ tone = 'info', label, children, className }: Props) {
  const [pos, setPos] = React.useState<React.CSSProperties | null>(null);
  const btnRef = React.useRef<HTMLButtonElement>(null);
  const panelRef = React.useRef<HTMLDivElement>(null);
  const styles = toneStyles[tone];
  const { Icon } = styles;

  function toggle(event: React.MouseEvent<HTMLButtonElement>) {
    if (pos) {
      setPos(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const margin = 8;
    let left = rect.left;
    if (left + PANEL_WIDTH + margin > window.innerWidth) {
      left = Math.max(margin, window.innerWidth - PANEL_WIDTH - margin);
    }
    const above = rect.top > window.innerHeight - rect.bottom;
    setPos(above ? { bottom: window.innerHeight - rect.top + 6, left } : { top: rect.bottom + 6, left });
  }

  React.useEffect(() => {
    if (!pos) return;
    const trigger = btnRef.current;
    const top = trigger?.getBoundingClientRect().top;
    function onDocClick(e: MouseEvent) {
      const t = e.target as Node;
      if (trigger?.contains(t) || panelRef.current?.contains(t)) return;
      setPos(null);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' || e.key === 'Tab') setPos(null);
    }
    function onScrollOrResize(event: Event) {
      // Scrolling the trigger into view can deliver a scroll event after the click.
      if (event.type === 'resize' || trigger?.getBoundingClientRect().top !== top) {
        setPos(null);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [pos]);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label={label ?? 'More info'}
        aria-expanded={pos !== null}
        onClick={toggle}
        className={`inline-flex items-center justify-center w-4 h-4 rounded-full transition-colors ${styles.btn} ${className ?? ''}`}
      >
        <Icon className="w-3.5 h-3.5" />
      </button>
      {pos &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={label ?? 'More info'}
            style={{ position: 'fixed', ...pos, width: PANEL_WIDTH }}
            className={`z-[100] rounded-md border shadow-xl p-2.5 pr-6 text-[11px] leading-snug wrap-anywhere ${styles.panel}`}
          >
            <button
              type="button"
              aria-label="Close"
              onClick={() => setPos(null)}
              className="absolute top-1 right-1 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 opacity-60 hover:opacity-100"
            >
              <X className="w-3 h-3" />
            </button>
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}

