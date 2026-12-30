"use client";

import * as React from "react";
import {
  Plus,
  Cloud,
  Zap,
  Server,
  HardDrive,
  Edit2,
  Trash2,
  Wifi,
  MoreHorizontal,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import {
  ContextMenu,
  type ContextMenuItem,
} from "@/components/ui/context-menu";
import { useAppStore } from "@/store/app-store";
import { loadConnectionBuckets, selectListedBucket } from "@/lib/connection-buckets";
import { isTauri, testConnection, type Connection } from "@/lib/tauri";
import { friendlyConnectionError, summarizeConnectionTest } from "@/lib/connection-errors";
import { cn } from "@/lib/cn";
import { useHydrated } from "@/lib/use-hydrated";
import ConnectionFormModal from "./connection-form-modal";
import DeleteConnectionConfirm from "./delete-connection-confirm";

function ProviderIcon({ provider }: { provider: string }) {
  if (provider === "aws") return <Cloud className="w-3.5 h-3.5 shrink-0" />;
  if (provider === "r2") return <Zap className="w-3.5 h-3.5 shrink-0" />;
  return <Server className="w-3.5 h-3.5 shrink-0" />;
}

export default function ConnectionsSidebar() {
  const connections = useAppStore((s) => s.connections);
  const selectedConnectionId = useAppStore((s) => s.selectedConnectionId);
  const selectedBucket = useAppStore((s) => s.selectedBucket);
  const buckets = useAppStore((s) => s.buckets);

  const [addOpen, setAddOpen] = React.useState(false);
  const [editConn, setEditConn] = React.useState<Connection | null>(null);
  const [deleteConn, setDeleteConn] = React.useState<Connection | null>(null);
  const [contextMenu, setContextMenu] = React.useState<{
    position: { x: number; y: number };
    conn: Connection;
  } | null>(null);

  const selectedConnection = connections.find((c) => c.id === selectedConnectionId);
  const [failedConnection, setFailedConnection] = React.useState<Connection | null>(null);
  const mounted = useHydrated();

  // Listen for the native macOS menu's "New Connection" action.
  React.useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let alive = true;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      if (!alive) return;
      unlisten = await listen<string>("menu://action", (event) => {
        if (event.payload === "file:new_connection" && !document.querySelector('[role="dialog"]')) {
          setAddOpen(true);
        }
      });
    })();
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  React.useEffect(() => {
    if (!selectedConnection || useAppStore.getState().buckets[selectedConnection.id]) return;
    const autoSelect = !useAppStore.getState().selectedBucket;
    let active = true;
    loadConnectionBuckets(selectedConnection)
      .then((list) => {
        const state = useAppStore.getState();
        if (active && autoSelect && list.length === 1 && !state.selectedBucket) {
          selectListedBucket(selectedConnection, list[0]);
        }
      })
      .catch(() => {
        if (active) setFailedConnection(selectedConnection);
        // The right-hand BucketsPane renders the same error inline with
        // remediation guidance, so we deliberately don't toast here —
        // duplicating the message in two places is noisy and was confusing
        // users (especially with scoped tokens that can't call ListBuckets).
      });
    return () => { active = false; };
  }, [selectedConnection]);

  function handleConnectionClick(id: string) {
    setFailedConnection(null);
    useAppStore.getState().selectConnection(id);
  }

  function handleContextMenu(e: React.MouseEvent, conn: Connection) {
    e.preventDefault();
    setContextMenu({ position: { x: e.clientX, y: e.clientY }, conn });
  }

  async function testSavedConnection(connection: Connection) {
    const { id, ...fields } = connection;
    const current = () => useAppStore.getState().connections.includes(connection);
    try {
      const result = await testConnection({ ...fields, secret_access_key: "" }, id);
      if (!current()) return;
      const { summary, failures } = summarizeConnectionTest(result);
      const message = `${connection.name} · ${summary}`;
      if (failures.length) {
        toast.error(message, { description: failures.map(({ name }) => name).join(", ") });
      } else {
        toast.success(message);
      }
    } catch (error) {
      if (!current()) return;
      const reason = friendlyConnectionError(error, { hasBucketFilter: !!fields.bucket_filter });
      toast.error(`${connection.name} · ${reason}`);
    }
  }

  const contextItems: ContextMenuItem[] = contextMenu
    ? [
        {
          label: "Edit",
          icon: <Edit2 className="w-3.5 h-3.5" />,
          onClick: () => setEditConn(contextMenu.conn),
        },
        {
          label: "Test",
          icon: <Wifi className="w-3.5 h-3.5" />,
          onClick: () => void testSavedConnection(contextMenu.conn),
        },
        {
          label: "Delete",
          icon: <Trash2 className="w-3.5 h-3.5" />,
          danger: true,
          onClick: () => setDeleteConn(contextMenu.conn),
        },
      ]
    : [];

  return (
    <div className="flex flex-col">
      {/* Dev banner */}
      {mounted && !isTauri() && (
        <div className="px-3 py-2 text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border-b border-amber-200 dark:border-amber-800">
          Run via <code className="font-mono">pnpm tauri dev</code>
        </div>
      )}

      {/* Section header */}
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-black/8 dark:border-white/8">
        <span className="text-xs font-semibold text-neutral-500 dark:text-neutral-400 uppercase tracking-wider">
          Connections
        </span>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => setAddOpen(true)}
          aria-label="Add connection"
        >
          <Plus className="w-4 h-4" />
        </Button>
      </div>

      {/* Connection list */}
      <div className="py-1">
        {connections.length === 0 ? (
          <EmptyState
            title="No connections yet."
            description="Click + to add one."
            className="py-12"
          />
        ) : (
          connections.map((conn) => {
            const isSelected = conn.id === selectedConnectionId;
            const connBuckets = buckets[conn.id] ?? null;
            const isLoading = !connBuckets && failedConnection !== conn;

            return (
              <div key={conn.id}>
                {/* Connection row */}
                <div
                  className={cn(
                    "group relative w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-black/5 dark:hover:bg-white/5 transition-colors cursor-pointer",
                    isSelected &&
                      "bg-[#007AFF]/12 dark:bg-[#007AFF]/20 text-[#007AFF] font-medium",
                  )}
                  onClick={() => handleConnectionClick(conn.id)}
                  onContextMenu={(e) => handleContextMenu(e, conn)}
                >
                  {isSelected && (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-1 bottom-1 w-[3px] rounded-r bg-[#007AFF]"
                    />
                  )}
                  <ProviderIcon provider={conn.provider} />
                  <span className="flex-1 truncate">{conn.name}</span>
                  <button
                    type="button"
                    aria-label="Connection actions"
                    onClick={(e) => {
                      e.stopPropagation();
                      e.currentTarget.focus();
                      const rect = (
                        e.currentTarget as HTMLElement
                      ).getBoundingClientRect();
                      setContextMenu({
                        position: { x: rect.right, y: rect.bottom },
                        conn,
                      });
                    }}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 text-neutral-500 dark:text-neutral-400 transition-opacity"
                  >
                    <MoreHorizontal className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Buckets (nested, shown when selected) */}
                {isSelected && (
                  <div className="pb-1">
                    {isLoading ? (
                      Array.from({ length: 3 }, (_, i) => (
                        <div key={i} className="px-3 py-1.5 pl-8">
                          <Skeleton className="h-4 w-full" />
                        </div>
                      ))
                    ) : connBuckets ? (
                      connBuckets.length === 0 ? (
                        <div className="px-8 py-2 text-xs text-neutral-400 dark:text-neutral-500">
                          No buckets found
                        </div>
                      ) : (
                        connBuckets.map((b) => {
                          const isOpen = selectedBucket === b.name;
                          return (
                            <button
                              key={b.name}
                              className={cn(
                                "relative w-full flex items-center gap-2 px-3 py-1.5 pl-8 text-xs text-left hover:bg-black/5 dark:hover:bg-white/5 transition-colors",
                                isOpen &&
                                  "bg-[#007AFF]/12 dark:bg-[#007AFF]/20 text-[#007AFF] font-medium",
                              )}
                              onClick={() => selectListedBucket(conn, b)}
                              aria-current={isOpen ? "page" : undefined}
                              data-testid={`sidebar-bucket-${b.name}`}
                            >
                              {/* Accent rail on the left mirrors macOS source-list
                                  selection — makes the "currently open" bucket
                                  unmistakable even when the row tint is subtle. */}
                              {isOpen && (
                                <span
                                  aria-hidden="true"
                                  className="absolute left-0 top-1 bottom-1 w-[3px] rounded-r bg-[#007AFF]"
                                />
                              )}
                              <HardDrive
                                className={cn(
                                  "w-3 h-3 shrink-0",
                                  isOpen ? "opacity-100" : "opacity-60",
                                )}
                              />
                              <span className="flex-1 truncate">{b.name}</span>
                            </button>
                          );
                        })
                      )
                    ) : null}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Context menu */}
      <ContextMenu
        position={contextMenu?.position ?? null}
        items={contextItems}
        onClose={() => setContextMenu(null)}
      />

      {/* Modals */}
      <ConnectionFormModal open={addOpen} onClose={() => setAddOpen(false)} />
      {editConn && (
        <ConnectionFormModal
          open
          onClose={() => setEditConn(null)}
          initial={editConn}
        />
      )}
      <DeleteConnectionConfirm
        open={!!deleteConn}
        onClose={() => setDeleteConn(null)}
        connection={deleteConn}
      />
    </div>
  );
}
