"use client";

import * as React from "react";
import { toast } from "sonner";

import {
  getPresignedUrl,
  readObjectPreview,
  type ObjectPreview,
} from "@/lib/tauri";
import { Modal } from "@/components/ui/modal";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";

const TEXT_LIMIT = 4 * 1024 * 1024;
const MEDIA_LIMIT = 32 * 1024 * 1024;

type PreviewKind = "image" | "text" | "audio" | "video" | "pdf" | "other";

const TEXT_EXT = new Set([
  "txt",
  "md",
  "json",
  "csv",
  "tsv",
  "log",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "rs",
  "py",
  "go",
  "rb",
  "java",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "sh",
  "bash",
  "zsh",
  "ini",
  "env",
  "sql",
  "graphql",
  "lock",
]);
const MEDIA_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/mp4",
  pdf: "application/pdf",
};

function fileType(key: string, contentType?: string | null): { kind: PreviewKind; mime: string } {
  const ext = /\.([a-z0-9]+)$/i.exec(key)?.[1].toLowerCase() ?? "";
  const stored = contentType?.split(";")[0].trim().toLowerCase();
  const generic = !stored || stored === "application/octet-stream" || stored === "binary/octet-stream";
  const inferred = Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext] : "";
  const mime = generic ? inferred : stored;
  if (mime === "application/pdf") return { kind: "pdf", mime };
  for (const kind of ["image", "audio", "video"] as const) {
    if (mime.startsWith(kind + "/")) return { kind, mime };
  }
  if (TEXT_EXT.has(ext) || mime.startsWith("text/") || mime === "application/json") {
    return { kind: "text", mime };
  }
  return { kind: "other", mime };
}

function decodeBytes(b64: string) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type Preview =
  | { kind: "text"; text: string; complete: boolean }
  | { kind: "audio" | "image" | "video" | "pdf"; url: string }
  | { kind: "other"; message: string };

function renderablePreview(key: string, data: ObjectPreview): Preview {
  const { kind, mime } = fileType(key, data.content_type);
  if (kind === "other") return { kind, message: "No inline preview is available for this file type." };
  if (kind === "text") {
    const bytes = decodeBytes(data.body_b64);
    return {
      kind,
      text: new TextDecoder().decode(bytes.subarray(0, TEXT_LIMIT)),
      complete: data.complete && bytes.length <= TEXT_LIMIT,
    };
  }
  if (!data.complete || !data.size) {
    return { kind: "other", message: data.size > MEDIA_LIMIT
      ? "This file exceeds the 32 MiB inline preview limit."
      : "A complete media preview is unavailable." };
  }
  const bytes = decodeBytes(data.body_b64);
  if (kind === "pdf" && new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") {
    return { kind: "other", message: "This file does not have a PDF header." };
  }
  return { kind, url: URL.createObjectURL(new Blob([bytes], { type: mime })) };
}

interface Props {
  open: boolean;
  onClose: () => void;
  onDownload?: () => void;
  connectionId: string;
  bucket: string;
  objectKey: string;
}

export function FilePreviewModal(props: Props) {
  if (!props.open) return null;
  return (
    <FilePreview
      key={JSON.stringify([props.connectionId, props.bucket, props.objectKey])}
      {...props}
    />
  );
}

function FilePreview({ open, onClose, onDownload, connectionId, bucket, objectKey }: Props) {
  const [preview, setPreview] = React.useState<Preview | null>(null);
  const [opening, setOpening] = React.useState(false);
  const mounted = React.useRef(false);
  const fileName = objectKey.split("/").filter(Boolean).pop() ?? objectKey;

  React.useEffect(() => {
    let active = true;
    mounted.current = true;
    let url: string | undefined;
    const limit = fileType(objectKey).kind === "text" ? TEXT_LIMIT : MEDIA_LIMIT;
    void readObjectPreview(connectionId, bucket, objectKey, limit)
      .then((data) => {
        if (!active) return;
        const result = renderablePreview(objectKey, data);
        if ("url" in result) url = result.url;
        setPreview(result);
      })
      .catch(() => {
        if (active) setPreview({ kind: "other", message: "Could not load a preview of this file." });
      });
    return () => {
      active = false;
      mounted.current = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [connectionId, bucket, objectKey]);

  // A signed URL grants access to the object. Create it only on request,
  // and never put it in the document or in an error message.
  async function openInBrowser() {
    if (opening) return;
    setOpening(true);
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      if (!mounted.current) return;
      const url = await getPresignedUrl(connectionId, bucket, objectKey, 300);
      if (mounted.current) await openUrl(url);
    } catch {
      if (mounted.current) toast.error("Could not open a temporary link. Try downloading the file.");
    } finally {
      if (mounted.current) setOpening(false);
    }
  }

  function cannotPlay() {
    setPreview({ kind: "other", message: "This media format could not be displayed." });
  }

  function body() {
    if (!preview) return <Spinner className="w-6 h-6 mx-auto my-12 text-neutral-400" />;
    switch (preview.kind) {
      case "image":
      case "pdf":
        // WebKit can draw the first PDF page as an image. A sandboxed PDF
        // iframe silently displays a blank page and never fires onError.
        return (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element -- Render local blob URLs without optimization. */}
            <img
              src={preview.url}
              alt={fileName}
              onError={cannotPlay}
              className="max-h-[60vh] mx-auto rounded-md bg-white object-contain"
            />
            {preview.kind === "pdf" && (
              <p className="mt-2 text-center text-xs text-neutral-500">
                First page only. Open in browser or download to read the full PDF.
              </p>
            )}
          </>
        );
      case "video":
        return <video src={preview.url} aria-label={fileName} onError={cannotPlay} controls className="max-h-[60vh] w-full rounded-md bg-black" />;
      case "audio":
        return <audio src={preview.url} aria-label={fileName} onError={cannotPlay} controls className="w-full" />;
      case "text":
        return (
          <>
            {!preview.complete && <p className="mb-2 text-xs text-amber-600">Showing only the first 4 MiB.</p>}
            <pre className="text-xs font-mono whitespace-pre-wrap wrap-anywhere p-3 rounded-md bg-black/4 dark:bg-white/5">
              {preview.text}
            </pre>
          </>
        );
      case "other":
        return <p role="status" className="text-sm text-neutral-500 dark:text-neutral-400">{preview.message}</p>;
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeOnSpace
      title={fileName}
      className="max-w-3xl"
      footer={(
        <>
          <Button variant="secondary" size="sm" disabled={opening} onClick={openInBrowser}>
            {opening ? "Opening…" : "Open in browser"}
          </Button>
          {onDownload && <Button size="sm" onClick={onDownload}>Download</Button>}
        </>
      )}
    >
      {body()}
    </Modal>
  );
}
