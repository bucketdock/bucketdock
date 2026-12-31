# <img src="src-tauri/icons/32x32.png" alt="BucketDock icon" width="32" height="32" /> BucketDock

**BucketDock — your S3 browser, on your macOS desktop.**

BucketDock is built for AWS S3, Cloudflare R2, Hetzner Object Storage, and other S3-compatible providers when you want a desktop UI instead of the CLI or a browser dashboard.

<img src="bucketdock-app-screenshot.png" alt="BucketDock application screenshot"/>
<img src="bucketdock-files-copy-screenshot.png" alt="BucketDock application files/folders copy screenshot"/>

## macOS notice

This is an unsigned developer-preview build. It is not signed with Apple Developer ID and is not notarized.

macOS may say: "the app is damaged or cannot be opened". To run it:

```bash
xattr -dr com.apple.quarantine /Applications/BucketDock.app
open /Applications/BucketDock.app
```

For screenshots and step-by-step first-launch help, see the
[download and install guide](https://bucketdock.com/install.html).

### macOS Gatekeeper note

Current builds are ad-hoc signed but not Apple-notarized. macOS may block them after download. This is expected for early developer-preview builds.

Official signed and notarized builds are planned later.

### Updating BucketDock

Choose **BucketDock → Check for Updates…** to check GitHub for a newer release.
**Download Update** opens the matching DMG in your browser. Finish any transfers,
quit BucketDock, then open the DMG and drag BucketDock into Applications.
Choose **Replace** when prompted.

## Implemented Features

### Connections

- Multiple saved connections
- Providers: AWS S3, Cloudflare R2, Hetzner Object Storage, generic S3-compatible endpoints
- Test draft settings before saving. A blank secret on an existing connection uses the saved secret. Tests report access to each named bucket.
- Optional fixed bucket list for scoped credentials
- Edit and delete connection profiles

### Bucket And Object Browsing

- Bucket sidebar per connection
- Folder-like navigation over object prefixes
- Folder rows have a Finder-style disclosure triangle (>) that expands the folder inline and lists its children indented under the parent — without navigating into the folder
- Use **Load more** in the browser, expanded folders and destination picker. Filtering, sorting and Select All cover loaded rows. A selected folder includes its entire subtree for recursive actions.
- Context menus for common actions
- Empty states and loading skeletons
- **Filter** narrows loaded rows as you type. Press **Return** or click **Search** to find files in the current folder and its subfolders. Start at the bucket root to search the whole bucket. Search matches any part of a file name or relative path, ignoring case. It does not read file contents.
- Recursive search lists objects one page at a time. It pauses after ten pages or the page that reaches 1,000 new matches. Choose **Search more** to continue.
- **Cancel** keeps the results from completed pages. A request already in progress may finish, but its results are ignored. **Resume** retries that page. If a change affects your results, use **Refresh** to restart the search.
- Right-click a result and choose **Open containing folder** to browse its location. Press **Esc** to return to the previous filter and expanded folders.
- Sortable columns: Name, Type, Storage Class, Size, Modified
- The Name column is resizable so long filenames and folder names do not force the table wider than needed
- The Type column fetches `Content-Type` for visible files in batches. The file extension or `—` appears while the type is unknown.
- Per-row actions menu (…) for keyboard- and mouse-friendly access
- Modified column shows a short relative time with a full timestamp on hover
- Right-pane Finder-style bucket grid when a connection is selected without a bucket

### Copy an object key or S3 URI

Right-click a file, folder, or search result and choose **Copy Object Key**
for the full path within the bucket, such as `photos/2025/sunset.jpg`.
**Copy S3 URI** includes the bucket name, such as
`s3://my-bucket/photos/2025/sunset.jpg`. Folder prefixes keep their trailing
slash. Neither action grants access to the object.

### Object Operations

- Upload files
- Upload folders recursively
- Drag-and-drop file upload into the current prefix
- Download a file
- Download multiple selected items
- Download folders recursively
- Create folder placeholder objects
- Rename objects (use a slash to move into a sub-prefix in the same bucket, e.g. `images/photo.jpg`)
- Rename / move folders (copy-and-delete across an entire prefix)
- Delete single objects
- Delete multiple selected objects
- Delete prefixes recursively
- Delete confirmation lists every item that will be removed
- Preview up to 4 MiB of text and supported media up to 32 MiB inline. PDF previews show the first page. For larger or unsupported files use **Download** or **Open in browser**. Opening in the browser generates a temporary link valid for five minutes.
- Copy files between buckets, including across different connections and providers
- Copy whole folders between buckets (recursive multi-file copy)
- Move files and folders between buckets. BucketDock verifies every copy and its supported metadata before removing any originals. An interruption during cleanup can leave copies in both locations or some originals already removed.
- Cross-provider copies use temporary disk space. Rename and Edit Headers support objects up to 5 GB each.
- Copy / Move destination picker with a folder tree, lazy-expanded children
  on click, and an inline "New Folder" action so you can carve out a fresh
  destination without leaving the dialog
- Calculate folder size recursively across all nested subfolders — either from the folder context menu ("Folder Size") or by clicking the `—` in the Size column of any folder row

### Transfer Queue

- Up to four transfers run at once. Additional jobs wait in the queue.
- Multipart uploads adjust part size for large files. Provider limits still apply.
- Per-transfer status (queued, running, done, failed, cancelled)
- Live progress bar for uploads (per-part for multipart), downloads, and copies
- Completed downloads show the saved filename, including any number added to
  avoid a name conflict. Hover over the name for the full local path or click
  the magnifying glass to **Reveal in Finder**.
- Cancel an individual transfer or a batch. Cancellation cannot reverse a request already accepted by storage.
- Retry failed uploads, downloads and copies. **Retry cleanup** rechecks both locations and attempts only unconfirmed removals from a verified move. It is available for that session until the row is removed or a connection changes. Review failed deletes again before retrying.
- **Clear finished** keeps failed rows for review.

### Metadata

- View object size, modified time, ETag, storage class, and key
- Dedicated "Get Info" view (read-only) and a separate "Edit Headers" editor
- Edit Content-Type
- Edit Cache-Control
- Edit Content-Disposition
- Edit Content-Encoding
- Edit Content-Language
- Edit custom user metadata

### Desktop Behavior

- Native macOS window via Tauri
- Native macOS application menu (File, Edit, View, Window, Help) with standard ⌘ accelerators and links to website / docs / GitHub
- Window draggable from the titlebar zone
- Native file and directory pickers
- macOS Keychain secret storage
- Light and dark appearance support
- Persistent sidebar width
- Persistent selected connection, bucket, and prefix state
- Friendly error messages on connection test / save (recognises `AccessDenied`, `SignatureDoesNotMatch`, `InvalidAccessKeyId`, `NoSuchBucket`, network failures)

## Not Implemented Yet

The following items are not implemented in the current codebase and should not be treated as shipped features:

- object tags
- bucket policy inspection

## Keyboard Shortcuts

Current object browser shortcuts:

- `Delete` or `Backspace` with a selection: delete selected items
- `Enter` with one selected folder: open that folder
- `Cmd+A` or `Ctrl+A`: select all visible items
- `Cmd+I` or `Ctrl+I`: open info for one selected file

## Architecture

BucketDock uses a split desktop architecture:

```text
Next.js frontend
  -> Tauri command bridge
    -> Rust backend
      -> AWS SDK for S3 / R2 / Hetzner / compatible providers
```

The frontend never talks directly to S3.

All storage requests are executed by the Rust backend through Tauri commands. That keeps request signing logic and secrets out of the browser runtime.

## Local Data And Secrets

Connection metadata is stored in:

```text
~/Library/Application Support/BucketDock/connections.json
```

Stored there:

- connection name
- provider
- endpoint
- region
- access key id
- optional bucket list

Secret access keys are stored separately in the macOS Keychain under the service name:

```text
com.bucketdock.app
```

If a connection was created before native Keychain persistence was enabled, edit that connection, enter the Secret Access Key again, and save it once so the secret is written into the macOS Keychain.

## Development

### Prerequisites

- macOS
- Node.js 26.15.1 or a later 26.x release to match CI. See [package.json](package.json) for all supported versions.
- pnpm 10.34.10 (pinned in `package.json`)
- Rust 1.94.1+ (required by the AWS SDK)
- Tauri prerequisites for macOS

Tauri setup instructions:

https://tauri.app/start/prerequisites/

### Install Dependencies

```bash
pnpm install
```

### Run The Desktop App

```bash
pnpm tauri dev
```

This starts the Next.js frontend on port `1420` and launches the Tauri shell.

### Run Only The Frontend

```bash
pnpm dev --port 1420
```

This is useful for UI work, but storage operations require the Tauri shell and Rust backend.

### Build

```bash
pnpm tauri build
```

The Next.js frontend is exported to `out/`, and Tauri bundles the macOS app from there.

Build artifacts are written under:

```text
src-tauri/target/release/bundle/
```

### Useful Backend Check

```bash
cargo check --manifest-path src-tauri/Cargo.toml
```

### Tests

Before handing off changes or pushing, stop any development server and run:

```bash
pnpm check
```

This installs dependencies from the frozen lockfile and runs the same frontend
and backend commands as GitHub's smoke workflow. The local `scripts/check.sh`
groups them into one command. GitHub shows each check as a separate named step.
Any failed check stops the command with a nonzero exit code.

The smoke and release workflows both use Node.js `^26.15.1` and the pnpm version
pinned in `package.json`. Run the checks on macOS with Rust and the Xcode
command-line tools installed.

For changes to dependencies, build configuration, Rust, packaging, or workflows,
run the full release check instead:

```bash
pnpm check:release
```

It includes all smoke checks, installs the Rust targets if needed, and builds
unsigned Apple Silicon and Intel `.app`/`.dmg` bundles sequentially in CI mode.
It does not publish anything or validate signing, notarization, GitHub access,
or live S3 operations. These commands must be run explicitly; no Git hook is
installed automatically.

The project ships two suites that both run in CI before any release build:

```bash
# Frontend unit tests (Vitest + jsdom): IPC bridge, app store, copy-to
# self-overwrite guard, MIME helper, secret-leak invariants.
pnpm test

# Backend unit tests (Rust): connection metadata round-trip, validation,
# bucket-filter parsing, S3 key percent-encoding, rename_prefix edges,
# keychain service / bundle account constants.
cargo test --manifest-path src-tauri/Cargo.toml
```

CI also requires `pnpm lint` (zero errors and zero warnings) and `pnpm build`.
The Next.js build is a separate check and does not replace ESLint. A lint
failure blocks the smoke workflow and the dependent release jobs.

Release Please opens a version/changelog PR from changes on `main`. Merging
that PR allows the release workflow to create the release and build the macOS
packages. The workflow YAML has no manual approval or environment gate;
GitHub review requirements and workflow-run approvals are repository or
organization settings, separate from this release-PR flow.

## Provider Setup

### AWS S3

Typical AWS S3 setup:

```text
Provider: AWS S3
Region: eu-central-1
Endpoint: leave empty
Buckets: leave empty to auto-list, or set one or more names
```

### Cloudflare R2

Use the account endpoint and keep the bucket name separate.

Standard R2 setup:

```text
Provider: Cloudflare R2
Endpoint: https://<ACCOUNT_ID>.r2.cloudflarestorage.com
Region: auto
Buckets: your-bucket-name
```

If you have access to more than one bucket, the `Buckets` field can contain a comma-, space-, newline-, or semicolon-separated list.

Important rules:

- Do not append the bucket name to the endpoint URL
- Keep region set to `auto`
- For bucket-scoped credentials, enter the exact bucket name in the `Buckets` field
- For jurisdiction-specific R2 endpoints, paste the full endpoint manually

Correct:

```text
Endpoint: https://<ACCOUNT_ID>.r2.cloudflarestorage.com
Buckets: media-assets
Region: auto
```

Incorrect:

```text
Endpoint: https://<ACCOUNT_ID>.r2.cloudflarestorage.com/media-assets
Buckets: media-assets
Region: auto
```

### Generic S3-Compatible Providers

Example:

```text
Provider: S3-Compatible
Endpoint: https://s3.example.com
Region: us-east-1
Buckets: my-bucket
```

### Hetzner Object Storage

Example:

```text
Provider: Hetzner Object Storage
Endpoint: https://fsn1.your-objectstorage.com
Region: hidden in the form
Buckets: my-bucket
```

## Troubleshooting Cloudflare R2

### SignatureDoesNotMatch

If opening a bucket fails with an error like:

```text
Failed to list objects: S3 error: service error: unhandled error (SignatureDoesNotMatch)
```

check the following first:

1. The endpoint must be the account endpoint, not an endpoint with the bucket appended.
2. The region must be exactly `auto`.
3. The bucket name must be entered separately in the `Buckets` field.
4. If the credentials are scoped to one specific bucket, that bucket must be listed explicitly.
5. Remove any trailing spaces from endpoint, access key id, bucket name, and secret.

For bucket-scoped R2 credentials, BucketDock skips the account-wide `ListBuckets` call and uses the configured bucket names directly.

### Saved Connection Works Only While Editing

If typing the secret into the edit form makes `Test` pass, but testing the saved connection fails, the saved secret is missing. Open `Edit Connection`, enter the Secret Access Key again, and click `Save` so BucketDock can write it into the macOS Keychain.

## License

BucketDock source code is licensed under the Apache License, Version 2.0.

See [LICENSE](./LICENSE) for details.

The BucketDock name, logo, icon, domain, and official release assets are not licensed for use in a way that suggests endorsement by the official project.
