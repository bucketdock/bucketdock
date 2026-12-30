"use client";

import * as React from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { format } from "date-fns";

import {
  getObjectMetadata,
  updateObjectMetadata,
  type ObjectMetadata,
} from "@/lib/tauri";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${(bytes / 1024 ** 4).toFixed(1)} TB`;
}

function validateMetaKey(k: string): string | null {
  if (!k) return "Key is required";
  if (!/^[a-z]/.test(k)) return "Must start with a lowercase letter";
  if (!/^[a-z0-9-]+$/.test(k)) return "Only lowercase a–z, 0–9, hyphen allowed";
  if (k.length > 64) return "Max 64 characters";
  return null;
}

// ── Types ─────────────────────────────────────────────────────────────────────

interface MetaRow {
  id: number;
  key: string;
  value: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  connectionId: string;
  bucket: string;
  objectKey: string;
  onSaved?: () => void;
  /** "info" hides editing UI; "edit" auto-focuses the editable headers. */
  mode?: "info" | "edit";
}

// ── Component ─────────────────────────────────────────────────────────────────

export function ObjectInfoModal(props: Props) {
  if (!props.open || !props.objectKey) return null;
  return (
    <ObjectInfo
      key={JSON.stringify([props.connectionId, props.bucket, props.objectKey])}
      {...props}
    />
  );
}

function ObjectInfo({
  open,
  onClose,
  connectionId,
  bucket,
  objectKey,
  onSaved,
  mode = "info",
}: Props) {
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [metadata, setMetadata] = React.useState<ObjectMetadata | null>(null);

  // Header fields
  const [contentType, setContentType] = React.useState("");
  const [cacheControl, setCacheControl] = React.useState("");
  const [contentDisposition, setContentDisposition] = React.useState("");
  const [contentEncoding, setContentEncoding] = React.useState("");
  const [contentLanguage, setContentLanguage] = React.useState("");

  // User metadata rows
  const nextId = React.useRef(0);
  const [metaRows, setMetaRows] = React.useState<MetaRow[]>([]);

  const fileName = objectKey.split("/").filter(Boolean).pop() ?? objectKey;
  const onLoadError = React.useEffectEvent((err: unknown) => {
    toast.error(`Failed to load metadata: ${err}`);
    onClose();
  });

  // Load on open
  React.useEffect(() => {
    let active = true;
    getObjectMetadata(connectionId, bucket, objectKey)
      .then((m) => {
        if (!active) return;
        setMetadata(m);
        setContentType(m.content_type ?? "");
        setCacheControl(m.cache_control ?? "");
        setContentDisposition(m.content_disposition ?? "");
        setContentEncoding(m.content_encoding ?? "");
        setContentLanguage(m.content_language ?? "");
        const rows: MetaRow[] = Object.entries(m.metadata).map(([k, v]) => ({
          id: nextId.current++,
          key: k,
          value: v,
        }));
        setMetaRows(rows);
      })
      .catch((err) => {
        if (active) onLoadError(err);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [connectionId, bucket, objectKey]);

  const addRow = () => {
    setMetaRows((rows) => [
      ...rows,
      { id: nextId.current++, key: "", value: "" },
    ]);
  };

  const updateRow = (id: number, field: "key" | "value", val: string) => {
    setMetaRows((rows) =>
      rows.map((r) => (r.id === id ? { ...r, [field]: val } : r)),
    );
  };

  const removeRow = (id: number) => {
    setMetaRows((rows) => rows.filter((r) => r.id !== id));
  };

  const keyErrors = React.useMemo(() => {
    const errs: Record<number, string> = {};
    const seen = new Set<string>();
    for (const row of metaRows) {
      if (!row.key && !row.value) continue;
      const error = validateMetaKey(row.key);
      if (error) errs[row.id] = error;
      else if (seen.has(row.key)) errs[row.id] = "Duplicate metadata key";
      seen.add(row.key);
    }
    return errs;
  }, [metaRows]);

  const hasKeyErrors = Object.keys(keyErrors).length > 0;
  const isSaveDisabled = loading || saving || hasKeyErrors;

  const handleSave = async () => {
    if (!metadata || isSaveDisabled) return;
    setSaving(true);
    try {
      const updated: ObjectMetadata = {
        ...metadata,
        content_type: contentType.trim() || null,
        cache_control: cacheControl.trim() || null,
        content_disposition: contentDisposition.trim() || null,
        content_encoding: contentEncoding.trim() || null,
        content_language: contentLanguage.trim() || null,
        metadata: Object.fromEntries(
          metaRows.filter((row) => row.key).map(({ key, value }) => [key, value]),
        ),
      };

      await updateObjectMetadata(connectionId, bucket, objectKey, metadata, updated);
      toast.success("Updated");
      onSaved?.();
      onClose();
    } catch (err) {
      toast.error(`Failed to update: ${err}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={mode === "edit" ? `Edit headers · ${fileName}` : fileName}
      className="max-w-lg"
      busy={saving}
      footer={mode === "edit" ? (
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={isSaveDisabled || !metadata}>
            {saving && <Spinner className="w-3.5 h-3.5 mr-1" />}
            Save
          </Button>
        </>
      ) : (
        <Button variant="secondary" onClick={onClose}>Close</Button>
      )}
    >
      {loading || !metadata ? (
        <div className="flex items-center justify-center py-10">
          <Spinner className="w-6 h-6 text-neutral-400" />
        </div>
      ) : (
        <fieldset className="flex min-w-0 flex-col gap-5" disabled={saving}>
          {/* ── Properties (read-only) ── */}
          <section>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400 mb-2">
              Properties
            </h3>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
              <dt className="text-neutral-500">Key</dt>
              <dd className="truncate font-mono text-xs break-all">
                {objectKey}
              </dd>
              <dt className="text-neutral-500">Size</dt>
              <dd>{formatSize(metadata.size)}</dd>
              <dt className="text-neutral-500">Modified</dt>
              <dd>
                {metadata.last_modified
                  ? format(
                      new Date(metadata.last_modified),
                      "yyyy-MM-dd HH:mm:ss",
                    )
                  : "—"}
              </dd>
              <dt className="text-neutral-500">ETag</dt>
              <dd className="font-mono text-xs truncate">
                {metadata.etag ?? "—"}
              </dd>
              {mode === "info" && metadata.content_type && (
                <>
                  <dt className="text-neutral-500">Content-Type</dt>
                  <dd className="truncate">{metadata.content_type}</dd>
                </>
              )}
            </dl>
          </section>

          {mode === "info" && (
            <>
              {/* ── Read-only headers ── */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400 mb-2">
                  Headers
                </h3>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
                  {[
                    ["Cache-Control", metadata.cache_control],
                    ["Content-Disposition", metadata.content_disposition],
                    ["Content-Encoding", metadata.content_encoding],
                    ["Content-Language", metadata.content_language],
                  ].map(([label, value]) => (
                    <React.Fragment key={label as string}>
                      <dt className="text-neutral-500">{label}</dt>
                      <dd className="truncate">
                        {value ? (
                          (value as string)
                        ) : (
                          <span className="text-neutral-400">—</span>
                        )}
                      </dd>
                    </React.Fragment>
                  ))}
                </dl>
              </section>

              {/* ── Read-only user metadata ── */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400 mb-2">
                  User Metadata
                </h3>
                {Object.keys(metadata.metadata).length === 0 ? (
                  <p className="text-xs text-neutral-400 italic">
                    No user metadata
                  </p>
                ) : (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
                    {Object.entries(metadata.metadata).map(([k, v]) => (
                      <React.Fragment key={k}>
                        <dt className="text-neutral-500 truncate">{k}</dt>
                        <dd className="truncate font-mono text-xs">{v}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                )}
              </section>
            </>
          )}

          {mode === "edit" && (
            <>
              {/* ── HTTP Headers ── */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400 mb-2">
                  Headers
                </h3>
                <div className="flex flex-col gap-2">
                  {(
                    [
                      ["Content-Type", contentType, setContentType],
                      ["Cache-Control", cacheControl, setCacheControl],
                      [
                        "Content-Disposition",
                        contentDisposition,
                        setContentDisposition,
                      ],
                      ["Content-Encoding", contentEncoding, setContentEncoding],
                      ["Content-Language", contentLanguage, setContentLanguage],
                    ] as [
                      string,
                      string,
                      React.Dispatch<React.SetStateAction<string>>,
                    ][]
                  ).map(([label, value, setter]) => (
                    <div
                      key={label}
                      className="grid grid-cols-[140px_1fr] items-center gap-2"
                    >
                      <label htmlFor={label} className="text-sm text-neutral-600 dark:text-neutral-400 truncate">
                        {label}
                      </label>
                      <Input
                        id={label}
                        autoFocus={label === "Content-Type"}
                        value={value}
                        onChange={(e) => setter(e.target.value)}
                        placeholder="—"
                        className="text-sm"
                      />
                    </div>
                  ))}
                </div>
              </section>

              {/* ── User Metadata ── */}
              <section>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
                    User Metadata
                  </h3>
                  <Button variant="ghost" size="sm" onClick={addRow}>
                    + Add
                  </Button>
                </div>
                <div className="flex flex-col gap-2">
                  {metaRows.map((row, index) => (
                    <div key={row.id} className="flex flex-col gap-0.5">
                      <div className="flex items-center gap-2">
                        <Input
                          aria-label={`Metadata key ${index + 1}`}
                          aria-invalid={!!keyErrors[row.id]}
                          aria-describedby={keyErrors[row.id] ? `metadata-error-${row.id}` : undefined}
                          value={row.key}
                          onChange={(e) =>
                            updateRow(row.id, "key", e.target.value)
                          }
                          placeholder="key"
                          className="text-sm flex-1"
                        />
                        <Input
                          aria-label={`Metadata value ${index + 1}`}
                          value={row.value}
                          onChange={(e) =>
                            updateRow(row.id, "value", e.target.value)
                          }
                          placeholder="value"
                          className="text-sm flex-1"
                        />
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => removeRow(row.id)}
                          aria-label="Remove"
                        >
                          <Trash2 className="w-3.5 h-3.5 text-red-500" />
                        </Button>
                      </div>
                      {keyErrors[row.id] && (
                        <p id={`metadata-error-${row.id}`} className="text-xs text-red-500 pl-1">
                          {keyErrors[row.id]}
                        </p>
                      )}
                    </div>
                  ))}
                  {metaRows.length === 0 && (
                    <p className="text-xs text-neutral-400 italic">
                      No user metadata
                    </p>
                  )}
                </div>
              </section>
            </>
          )}
        </fieldset>
      )}
    </Modal>
  );
}
