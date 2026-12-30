"use client";

import * as React from "react";
import { toast } from "sonner";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useConnectionInTransfer } from "@/store/transfers-store";
import { InfoHint } from "@/components/ui/info-hint";
import { AlertTriangle } from "lucide-react";
import {
  addConnection,
  updateConnection,
  testConnection,
  type ConnectionTest,
  type Connection,
  type ConnectionInput,
  type Provider,
} from "@/lib/tauri";
import { friendlyConnectionError, summarizeConnectionTest } from "@/lib/connection-errors";
import { useAppStore } from "@/store/app-store";

interface Props {
  open: boolean;
  onClose: () => void;
  initial?: Connection;
}

const r2Host = /^https:\/\/([a-z0-9]+)(\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com\/?$/i;

function parseR2Account(endpoint: string) {
  const match = endpoint.trim().match(r2Host);
  return { id: match?.[1] ?? "", jurisdiction: match?.[2] ?? "" };
}

function TestResult({ result }: { result: ConnectionTest | string }) {
  const panel = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => { panel.current?.focus(); }, []);

  const { summary, failures } = typeof result === "string"
    ? { summary: result, failures: [] }
    : summarizeConnectionTest(result);
  const failed = typeof result === "string" || failures.length > 0;
  return (
    <div
      tabIndex={0}
      ref={panel}
      role={failed ? "alert" : "status"}
      className={failed ? "text-xs text-amber-800 dark:text-amber-300" : "text-xs text-emerald-700 dark:text-emerald-400"}
    >
      <p className="font-medium break-words">{summary}</p>
      {failures.length > 0 && (
        <ul className="mt-1 space-y-1">
          {failures.map(({ name, error }) => (
            <li key={name} className="break-words">
              <strong>{name}</strong> · {friendlyConnectionError(error, { hasBucketFilter: true })}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function ConnectionFormModal(props: Props) {
  if (!props.open) return null;
  return <ConnectionForm key={props.initial?.id ?? "new"} {...props} />;
}

function ConnectionForm({ open, onClose, initial }: Props) {
  const isEdit = !!initial;
  const inUse = useConnectionInTransfer(initial?.id);

  const [name, setName] = React.useState(initial?.name ?? "");
  const [provider, setProvider] = React.useState<Provider>(initial?.provider ?? "aws");
  const [region, setRegion] = React.useState(initial?.region ?? "us-east-1");
  const [endpoint, setEndpoint] = React.useState(initial?.endpoint ?? "");
  const [account, setAccount] = React.useState(() => parseR2Account(endpoint));
  const [accessKeyId, setAccessKeyId] = React.useState(initial?.access_key_id ?? "");
  // Secrets are never returned to the UI. Empty submit keeps the saved secret.
  const [secretAccessKey, setSecretAccessKey] = React.useState("");
  const [bucketFilter, setBucketFilter] = React.useState(initial?.bucket_filter ?? "");

  const [pending, setPending] = React.useState<"save" | "test" | null>(null);
  const [testResult, setTestResult] = React.useState<ConnectionTest | string | null>(null);
  const busy = pending !== null;

  function changeProvider(next: Provider) {
    setProvider(next);
    setRegion("us-east-1");
    if (next === "r2") {
      const nextAccount = parseR2Account(endpoint);
      setAccount(nextAccount);
      if (!nextAccount.id) setEndpoint("");
    }
  }

  function changeR2AccountId(value: string) {
    // Keep the jurisdiction while the user clears and replaces the account ID.
    setAccount({ ...account, id: value });
    const id = value.trim();
    setEndpoint(id ? `https://${id}${account.jurisdiction}.r2.cloudflarestorage.com` : "");
  }

  const showEndpoint = provider !== "aws";
  const endpointUrl = provider === "r2" ? endpoint.trim().toLowerCase() : endpoint.trim();
  const invalidR2 = provider === "r2" && !!endpointUrl && !r2Host.test(endpointUrl);
  // Test and Save use the same normalized fields, including any blank secret.
  const draft: ConnectionInput = {
    name: name.trim(),
    provider,
    region: provider === "r2" ? "auto" : provider === "hetzner" ? "us-east-1" : region.trim(),
    endpoint: showEndpoint ? endpointUrl : null,
    access_key_id: accessKeyId.trim(),
    secret_access_key: secretAccessKey.trim(),
    bucket_filter: bucketFilter.trim() || null,
  };
  const isValid =
    !!draft.name && !!draft.region && !!draft.access_key_id &&
    (isEdit || !!draft.secret_access_key) && (!showEndpoint || !!draft.endpoint) && !invalidR2;
  const errorContext = { hasBucketFilter: !!draft.bucket_filter };

  async function handleTest() {
    if (!isValid || busy) return;
    setTestResult(null);
    setPending("test");
    try {
      setTestResult(await testConnection(draft, initial?.id));
    } catch (err: unknown) {
      setTestResult(`Test failed · ${friendlyConnectionError(err, errorContext)}`);
    } finally {
      setPending(null);
    }
  }

  async function handleSave() {
    if (!isValid || busy || inUse) return;
    setPending("save");
    try {
      if (initial) {
        const updated = await updateConnection(initial.id, draft);
        useAppStore.getState().updateConnectionLocal(updated);
        toast.success("Connection updated");
      } else {
        const created = await addConnection(draft);
        useAppStore.getState().addConnectionLocal(created);
        toast.success("Connection added");
      }
      onClose();
    } catch (err: unknown) {
      toast.error(`Failed to save · ${friendlyConnectionError(err, errorContext)}`);
    } finally {
      setPending(null);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? "Edit Connection" : "Add Connection"}
      className="max-w-lg"
      busy={busy}
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={handleTest} disabled={!isValid || busy}>
            {pending === "test" && <Spinner className="w-3.5 h-3.5" />}
            {pending === "test" ? "Testing…" : "Test"}
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={handleSave} disabled={!isValid || busy || inUse}>
            {pending === "save" && <Spinner className="w-3.5 h-3.5" />}
            {isEdit ? "Save" : "Add"}
          </Button>
        </>
      }
    >
      <fieldset disabled={busy} onChange={() => setTestResult(null)} className="flex min-w-0 flex-col gap-4">
        {inUse && <p role="status" className="text-sm text-amber-600">
          Finish or cancel transfers on this connection before saving changes.
        </p>}
        {/* Name */}
        <div>
          <Label htmlFor="conn-name">Name *</Label>
          <Input
            id="conn-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="My S3 bucket"
          />
        </div>

        {/* Provider */}
        <div>
          <Label htmlFor="conn-provider">Provider *</Label>
          <Select
            id="conn-provider"
            value={provider}
            onChange={(e) => changeProvider(e.target.value as Provider)}
          >
            <option value="aws">AWS S3</option>
            <option value="r2">Cloudflare R2</option>
            <option value="hetzner">Hetzner Object Storage</option>
            <option value="custom">S3-Compatible</option>
          </Select>
        </div>

        {/* Region */}
        {provider !== "hetzner" && (
          <div>
            <Label htmlFor="conn-region">Region *</Label>
            <Input
              id="conn-region"
              value={provider === "r2" ? "auto" : region}
              readOnly={provider === "r2"}
              onChange={(e) => setRegion(e.target.value)}
              placeholder="us-east-1"
            />
          </div>
        )}

        {/* Endpoint fields (R2 / custom) */}
        {showEndpoint && (
          <>
            {provider === "r2" && (
              <div>
                <Label htmlFor="conn-account-id">Account ID</Label>
                <Input
                  id="conn-account-id"
                  value={account.id}
                  onChange={(e) => changeR2AccountId(e.target.value)}
                  placeholder="abcdef1234567890abcdef1234567890"
                />
              </div>
            )}
            <div>
              <Label htmlFor="conn-endpoint">
                {provider === "r2"
                  ? "Endpoint (auto-filled, or paste full URL)"
                  : "Endpoint *"}
              </Label>
              <Input
                id="conn-endpoint"
                value={endpoint}
                aria-invalid={invalidR2}
                aria-describedby={invalidR2 ? "conn-endpoint-error" : undefined}
                onChange={(e) => {
                  const value = e.target.value;
                  setEndpoint(value);
                  if (provider === "r2") setAccount(parseR2Account(value));
                }}
                placeholder={
                  provider === "r2"
                    ? "https://<account>.r2.cloudflarestorage.com"
                    : provider === "hetzner"
                      ? "https://fsn1.your-objectstorage.com"
                      : "https://s3.example.com"
                }
              />
              {invalidR2 && (
                <p id="conn-endpoint-error" className="mt-1 text-xs text-red-600 dark:text-red-400">
                  Paste the HTTPS account endpoint, including any jurisdiction. Enter bucket names separately below.
                </p>
              )}
            </div>
          </>
        )}

        {/* Access Key ID */}
        <div>
          <Label
            htmlFor="conn-access-key"
            className="flex items-center gap-1.5"
          >
            Access Key ID *
            <InfoHint tone="info" label="Where is this stored?">
              The Access Key ID and other connection details are saved in
              <code className="mx-1 font-mono text-[10px]">
                ~/Library/Application Support/BucketDock/connections.json
              </code>
              (readable only by your macOS user). The secret key is{" "}
              <strong>not</strong> stored there.
            </InfoHint>
          </Label>
          <Input
            id="conn-access-key"
            value={accessKeyId}
            onChange={(e) => setAccessKeyId(e.target.value)}
            placeholder="AKIAIOSFODNN7EXAMPLE"
          />
        </div>

        {/* Secret Access Key */}
        <div>
          <Label htmlFor="conn-secret" className="flex items-center gap-1.5">
            Secret Access Key{!isEdit && " *"}
            <InfoHint tone="security" label="How is my secret stored?">
              Stored in the macOS <strong>Keychain</strong> (encrypted, gated by
              your login password). BucketDock signs requests locally. Your
              secret stays on this Mac.
            </InfoHint>
          </Label>
          <Input
            id="conn-secret"
            type="password"
            value={secretAccessKey}
            onChange={(e) => setSecretAccessKey(e.target.value)}
            placeholder={
              isEdit ? "•••••••• saved · type to replace" : "••••••••"
            }
            autoComplete="off"
            spellCheck={false}
          />
          {!invalidR2 && draft.endpoint?.toLowerCase().startsWith("http://") && (
            <div className="mt-2 flex gap-2 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-2 text-[11px] leading-snug text-amber-800 dark:text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" />
              <span>
                Insecure endpoint. <code className="font-mono">http://</code>{" "}
                leaves requests and file contents unencrypted. Use HTTPS
                whenever possible.
              </span>
            </div>
          )}
        </div>

        {/* Bucket filter */}
        <div>
          <Label htmlFor="conn-filter" className="flex items-center gap-1.5">
            Buckets
            <InfoHint tone="info" label="When to use this">
              For <strong>scoped tokens</strong> (e.g. a Cloudflare R2 token
              limited to specific buckets), enter the bucket name(s) explicitly
              here — comma or space separated. The app will skip the
              account-wide <code>ListBuckets</code> call (which scoped tokens
              cannot perform) and use these names directly. Leave blank to
              auto-list all buckets.
            </InfoHint>
          </Label>
          <Input
            id="conn-filter"
            aria-describedby="conn-filter-help"
            value={bucketFilter}
            onChange={(e) => setBucketFilter(e.target.value)}
            placeholder="my-bucket, another-bucket"
          />
          <p id="conn-filter-help" className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
            Required for bucket-scoped keys. Separate names with commas. Leave blank to list all buckets.
          </p>
        </div>

        {testResult !== null && <TestResult result={testResult} />}
      </fieldset>
    </Modal>
  );
}
