"use client";

import * as React from "react";
import { Cloud, Plus } from "lucide-react";
import ConnectionFormModal from "./connection-form-modal";
import ConnectionsSidebar from "./connections-sidebar";
import ObjectBrowser from "./object-browser";
import TransferQueue from "./transfer-queue";
import { Button } from "./ui/button";
import { EmptyState } from "./ui/empty-state";
import { isTauri, listConnections } from "@/lib/tauri";
import { useAppStore } from "@/store/app-store";
import { useHydrated } from "@/lib/use-hydrated";

const SIDEBAR_KEY = "bucketdock.sidebarWidth";
const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 520;
const SIDEBAR_DEFAULT = 260;

function readSidebarWidth(): number {
  try {
    const n = parseInt(localStorage.getItem(SIDEBAR_KEY) ?? "", 10);
    if (Number.isFinite(n)) {
      return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, n));
    }
  } catch {
    // Storage may be unavailable; keep the default width.
  }
  return SIDEBAR_DEFAULT;
}

export default function AppShell() {
  return (
    <div className="flex flex-col h-full bg-[var(--background)]">
      {/* Keep the macOS window draggable even when connections fail to load. */}
      <div
        data-tauri-drag-region
        className="titlebar-drag relative flex items-center justify-center shrink-0 h-12 select-none border-b border-black/5 dark:border-white/5"
      >
        <span className="no-drag text-[13px] font-semibold text-neutral-600 dark:text-neutral-300 select-none tracking-tight">
          BucketDock
        </span>
      </div>

      <AppContent />
    </div>
  );
}

function AppContent() {
  const setConnections = useAppStore((s) => s.setConnections);
  const hasConnections = useAppStore((s) => s.connections.length > 0);
  const [loadState, setLoadState] = React.useState<"loading" | "ready" | "failed">("loading");
  const [addOpen, setAddOpen] = React.useState(false);
  const openAddConnection = React.useCallback(() => setAddOpen(true), []);
  const hydrated = useHydrated();
  const [resizedWidth, setSidebarWidth] = React.useState<number | null>(null);
  const sidebarWidth = resizedWidth ?? (hydrated ? readSidebarWidth() : SIDEBAR_DEFAULT);
  const [dragging, setDragging] = React.useState(false);

  React.useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    listConnections()
      .then((connections) => {
        if (!active) return;
        setConnections(connections);
        setLoadState("ready");
      })
      .catch(() => {
        if (active) setLoadState("failed");
      });
    return () => { active = false; };
  }, [setConnections]);

  // Drag handler
  React.useEffect(() => {
    if (!dragging) return;
    function onMove(e: MouseEvent) {
      const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, e.clientX));
      setSidebarWidth(w);
    }
    function onUp() {
      setDragging(false);
      try {
        localStorage.setItem(SIDEBAR_KEY, String(sidebarWidth));
      } catch {
        /* ignore */
      }
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [dragging, sidebarWidth]);

  if (loadState === "failed") {
    return (
      <main className="flex-1">
        <div role="alert" className="h-full">
          <EmptyState
            className="h-full"
            title="Couldn’t load connections"
            description={
              <>
                Check connections.json and its permissions in
                <code className="block my-2">~/Library/Application Support/BucketDock</code>
                Then quit and reopen BucketDock.
              </>
            }
          />
        </div>
      </main>
    );
  }

  const loading = !hydrated || (isTauri() && loadState === "loading");
  let content;
  if (loading) {
    content = <EmptyState className="h-full" title="Loading connections…" />;
  } else if (hasConnections) {
    content = <ObjectBrowser />;
  } else {
    content = (
      <EmptyState
        className="h-full"
        icon={<Cloud className="size-10 text-accent" strokeWidth={1.5} />}
        title="Connect your storage"
        description="Browse files in Amazon S3, Cloudflare R2, Hetzner, or another S3-compatible service."
        action={
          <Button onClick={openAddConnection}>
            <Plus className="size-4" />
            Add Connection
          </Button>
        }
      />
    );
  }

  return (
    <>
      {/* Main pane */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Sidebar */}
        <aside
          style={{ width: sidebarWidth }}
          className="shrink-0 flex flex-col bg-white/60 dark:bg-neutral-900/60 backdrop-blur-xl border-r border-black/10 dark:border-white/10 overflow-y-auto"
        >
          <div data-slot="connections-sidebar">
            {!loading && <ConnectionsSidebar onAddConnection={openAddConnection} />}
          </div>
        </aside>

        {/* Resize handle */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          onMouseDown={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDoubleClick={() => {
            setSidebarWidth(SIDEBAR_DEFAULT);
            try {
              localStorage.setItem(SIDEBAR_KEY, String(SIDEBAR_DEFAULT));
            } catch {
              /* ignore */
            }
          }}
          className={`relative w-1 shrink-0 cursor-col-resize group ${dragging ? "bg-blue-500/40" : "hover:bg-blue-500/20"}`}
          title="Drag to resize · double-click to reset"
        >
          {/* Wider invisible hit area */}
          <div className="absolute inset-y-0 -left-1 -right-1" />
        </div>

        {/* Content */}
        <main className="flex-1 min-w-0 overflow-hidden">
          {content}
        </main>
      </div>
      <TransferQueue />
      <ConnectionFormModal open={addOpen} onClose={() => setAddOpen(false)} />
    </>
  );
}
