# <img src="src-tauri/icons/32x32.png" alt="BucketDock icon" width="32" height="32" /> BucketDock

BucketDock is an open-source S3 client for macOS. Browse buckets, search across
folders, preview files, and copy data between Amazon S3, Cloudflare R2, Hetzner
Object Storage, and other S3-compatible services.

[Download for macOS](https://bucketdock.com/install/) ·
[Documentation](https://bucketdock.com/docs/) ·
[Build from source](#development)

![BucketDock showing an expanded folder in a Hetzner bucket and the transfer queue](bucketdock-app-screenshot.png)

## Install on macOS

Find the newest [GitHub release](https://github.com/bucketdock/bucketdock/releases)
with a disk image for your Mac under **Assets**.

| Mac | Filename ending |
| --- | --- |
| Apple silicon | `_aarch64.dmg` |
| Intel | `_x64.dmg` |

Open the disk image and drag BucketDock into Applications.

Recursive search requires [version 0.1.21](https://github.com/bucketdock/bucketdock/releases/tag/v0.1.21)
or later. If the release only lists source code, you can [build it locally](#development).

The developer preview is not signed with an Apple Developer ID or notarized.
If macOS can’t verify the developer, see the [first-launch guide](https://bucketdock.com/install/).
If macOS reports that the app is damaged, discard that copy and download it
again from the official release. See [Apple’s guidance on downloaded apps](https://support.apple.com/en-us/102445).

### Updating BucketDock

Choose **BucketDock > Check for Updates**. Click **Download Update** to
download the matching disk image in your browser. Finish any transfers and
quit BucketDock. Open the disk image, drag the new app into Applications,
and choose **Replace**.

If you see **View Release**, the newer version has no installer for your Mac
yet. You can keep using your current version and check again later.

## Provider setup

Click **Add Connection** on the welcome screen or **+** in the sidebar.
Name the connection and choose a provider.
Enter the **Access Key ID** and **Secret Access Key** from your provider.

- **AWS S3** uses the endpoint for the region you enter, such as `eu-central-1`.
- **Cloudflare R2** fills in the endpoint from your **Account ID** and sets
  the region to `auto`. For a jurisdiction-specific bucket, paste the full
  endpoint for that jurisdiction. Use a separate connection for each endpoint.
- **Hetzner Object Storage** uses the endpoint for your bucket’s location,
  such as `https://fsn1.your-objectstorage.com`. BucketDock sets the region.
- **S3-Compatible** accepts the endpoint and region supplied by your provider.
  A self-hosted service might use `https://s3.example.com` and `us-east-1`.

If your key is limited to specific buckets, enter their exact names in
**Buckets**, separated by commas or spaces. Leave this field blank if the
key can list all buckets in the account.

Click **Test**. BucketDock tries to list objects in each named bucket.
If **Buckets** is blank, it tries to list the account’s buckets instead.
Uploads and deletions require separate permissions. Click **Add** to save
the connection.

Right-click a connection to **Edit**, **Test**, or **Delete** it. In the edit
form, **Test** uses the values you’ve entered. Leave **Secret Access Key**
blank to reuse the saved secret. Click **Save** to keep your changes.

## Browse and search

Open a bucket from the sidebar or the bucket grid. Click the arrow beside a
folder to expand it in place, or double-click the folder to open it. Choose
**Load more** for the next page. Each expanded folder has its own pages.

- Click a column heading to sort loaded rows. Drag the divider between two
  columns to resize them. As the pane narrows, BucketDock hides **Storage**,
  then **Type**, then **Modified** to keep names, sizes, and row actions visible.
- **Type** displays the object’s `Content-Type`. BucketDock requests it in
  batches for visible files and shows the file extension or a dash until it’s known.
- **Storage** shows the storage class. Hover over a date in **Modified** to
  see the full timestamp and how long ago the file changed.
- Click the dash in a folder’s **Size** column to calculate its size,
  including all subfolders.

### Copy an object key or S3 URI

Right-click a file, folder, or search result and choose **Copy Object Key**
for the full path within the bucket, such as `photos/2025/sunset.jpg`.
**Copy S3 URI** includes the bucket name, such as
`s3://my-bucket/photos/2025/sunset.jpg`. Folder prefixes keep their trailing
slash. Neither action grants access to the object.

### Recursive search

**Filter** narrows the rows you’ve already loaded. To search the whole
bucket, start at its root. Open a folder first to limit the search to that
folder and its subfolders.

Press `Cmd+F`, type part of a file name or relative path, then press
`Return` or click **Search**. Search ignores case, so `sunset` finds both
`photos/2025/sunset.jpg` and `photos/2024/Sunset.jpg`. At the bucket root,
`2025/sun` matches only the first file.

Search doesn’t download file contents. Your provider may charge for
listing objects and reading metadata.

- BucketDock scans up to ten pages at a time. If it finds 1,000 new matches
  sooner, it finishes that page and pauses. Choose **Search more** to continue.
- **Cancel** keeps matches from completed pages. **Resume** continues from
  there. If a page fails, choose **Retry** to request it again.
- If a transfer changes the results, choose **Refresh** to start over.
- Choose **Close search** to restore your previous filter and expanded folders.
  To browse a result’s location, right-click it and choose **Open containing
  folder**. This clears the filter.

### Select and delete items

Click a row to select it. Cmd-click to add or remove individual items, or
Shift-click to select a range. You can also use the checkboxes.

Choose **Download** or **Copy to…** in the toolbar to act on the selection.
If the window is too narrow for either button, find that action under
**More actions** (…). Right-clicking a row clears the selection and opens
a menu for that item alone.

**Select All** checks loaded files and folders at the current level. While
filtering or searching, it checks only the matching files loaded so far.

**A checked folder includes everything inside it**, even files on pages
you haven’t loaded. Press `Delete` to review the bucket, paths, object count,
and total size before confirming. If deletion stops partway through, refresh
the list and review the remaining objects before trying again.

### Preview files and edit metadata

Double-click a file or select its row and press `Space` to preview it.
Press `Space` again to close the preview. BucketDock can display up to
4 MiB of text or a supported image, audio file, video, or PDF up to 32 MiB.
PDF previews show the first page.
For larger files or a full PDF, choose **Download** or **Open in browser**.
Only the browser option creates a presigned URL. It expires after five minutes.

Right-click a file and choose **Get Info** to see its key, size, modification
date, ETag, headers, and custom metadata. **Edit Headers** lets you change
`Content-Type`, `Cache-Control`, `Content-Disposition`, `Content-Encoding`,
`Content-Language`, and custom metadata on objects up to 5 GB.

## File transfers

Drag files into the current folder or choose **File > Upload Folder**.
Folder uploads skip symbolic links and empty folders. Large uploads use
multipart requests with a part size based on the file size. Provider limits
still apply.

Choose **Download** to save one file or a selection. For folders and multiple
files, BucketDock keeps the folder structure, skips empty folders, and adds
a number to incoming files if a local name is already taken.

### Copy and move

Choose **Copy to** or **Move to**, then select a connection, bucket, and
destination folder. Use **Load more** to see more folders or **New Folder**
to create one. If a name is taken, **Keep both** adds a number to the
incoming name. **Skip** leaves the conflicting item at the source. Skipping
a folder skips everything inside it.

For folders, multiple items, or name conflicts, review the source and
destination paths, numbered names, and skipped objects before confirming.
If a destination becomes unavailable and a path changes, BucketDock asks
you to confirm again. A single file with no conflict goes straight to the
queue when you choose **Copy** or **Move**.

<details>
<summary>View the destination picker</summary>

![Choosing a destination bucket and folder in the Copy dialog](bucketdock-files-copy-screenshot.png)

</details>

Within one Amazon S3 connection, BucketDock can copy objects up to 5 GB
directly on S3. Other bucket transfers use temporary disk space on your Mac.

BucketDock verifies the size, supported headers, and custom metadata of
each copy. A move waits for every copy to pass verification before deleting
any originals. If cleanup stops, some originals may already be gone and
others may still exist in both buckets. Check both locations before retrying.

Use **Rename** to change a name or enter a path relative to the item’s
parent folder, such as `archive/photo.jpg`. Renaming a folder copies its
contents before deleting the originals. Each object must be 5 GB or smaller.

See [how to copy a folder from Amazon S3 to Cloudflare R2](https://bucketdock.com/copy-between-buckets/).

### Transfer queue

BucketDock runs up to four transfers at once and queues the rest.
Open **Transfers** to check progress, cancel one transfer, or choose
**Cancel batch** for the group. Canceling leaves completed work in place.

- Completed downloads show the saved filename, including any number added to
  avoid a name conflict. Hover over the name for the full local path or click
  the magnifying glass to **Reveal in Finder**.
- Use **Retry** for one failed upload, download, or copy. Choose
  **Retry failed** for a batch. If you edited the connection, start a new transfer.
- **Retry cleanup** rechecks both locations and retries only unconfirmed
  deletions from a verified move. It’s available until you quit the app,
  remove the entry, or change either connection.
- **Clear finished** removes completed and canceled entries. Failures stay
  visible for review.

Closing the window keeps BucketDock running. Click the Dock icon to reopen
it. Wait for transfers to finish before quitting with `Cmd+Q`.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Cmd+N` | Add a connection |
| `Cmd+Shift+N` | Create a folder |
| `Cmd+U` | Upload files |
| `Cmd+F` | Focus the filter or search field |
| `↑` or `↓` | Move the selection up or down in the file list |
| `Shift+↑` or `Shift+↓` | Extend or shrink a selection |
| `Space` | Open or close a preview for one selected file |
| `Return` | Start a search from the field or open one selected folder in the list |
| `Esc` | Close a preview, clear the selection in the list, or exit search |
| `Cmd+R` | Refresh the list or restart a paused or completed search |
| `Cmd+[` and `Cmd+]` | Go back and forward within a bucket |
| `Cmd+A` | Select loaded items at the current level or matching files in the list |
| `Cmd+I` | Show Get Info for one selected file |
| `Delete` or `Backspace` | Review the selection before deleting |

In the file list, `Ctrl` also works in place of `Cmd` for `A`, `I`, `[`, and `]`.

## Architecture

The Next.js frontend calls Rust through Tauri commands. Rust signs storage
requests and sends them directly to your provider using the AWS SDK for S3.
The app contacts GitHub when you choose **Check for Updates**.

### Local data and secrets

BucketDock stores connection names, providers, endpoints, regions, access key
IDs, and bucket lists in
`~/Library/Application Support/BucketDock/connections.json`.

Secret access keys share one macOS Keychain entry under service
`com.bucketdock.app` and account `bucketdock://secrets-v2`. BucketDock
migrates older per-connection Keychain entries on startup. Saved secrets
are never sent back to the frontend.

BucketDock remembers your last connection, bucket, and folder. It also
saves sidebar and column widths and follows the system appearance.

## Development

### Prerequisites

- macOS with Xcode or the Xcode Command Line Tools. See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).
- Node.js 26.15.1 or a later 26.x release to match CI. See [package.json](package.json) for all supported versions.
- pnpm 10.34.10 (pinned in `package.json`)
- Rust 1.94.1 or later. The release check uses `rustup` to install both Mac targets.

### Install dependencies

Run this from the root of your checkout or extracted source archive.

```bash
pnpm install --frozen-lockfile
```

### Run the desktop app

```bash
pnpm tauri dev
```

This starts Next.js on port `1420` and launches the Tauri window. For
frontend work alone, run `pnpm dev --port 1420`. Storage operations require
the desktop app.

### Build

Stop the development server before building or testing. Development and
production builds share the same output directory.

```bash
pnpm tauri build
```

Next.js exports the frontend to `out/`. Tauri writes the app and disk image
under `src-tauri/target/release/bundle/`.

### Tests

Run the local checks before opening a pull request or pushing changes.

```bash
pnpm check
```

This installs dependencies from the frozen lockfile and runs the same checks
as the [smoke workflow](.github/workflows/smoke.yml). To run a single check,
use its command below.

```bash
pnpm lint
pnpm test
pnpm build
cargo check --manifest-path src-tauri/Cargo.toml --locked --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --locked --no-fail-fast
```

ESLint allows zero warnings. The production build includes TypeScript
checks. For changes to dependencies, build configuration, Rust, packaging,
or GitHub workflows, run the full release check.

```bash
pnpm check:release
```

This runs all the checks above, then builds unsigned app and disk image
bundles for Apple silicon and Intel in sequence. It does not publish
anything or verify signing, notarization, GitHub access, or live storage
operations.

Both GitHub workflows use Node.js `^26.15.1` and the pnpm version pinned
in `package.json`. After the smoke checks pass, Release Please manages the
version and changelog pull request. Merging that pull request triggers the
[release workflow](.github/workflows/release.yml) to publish the release
and build the Mac installers.

## Troubleshooting Cloudflare R2

### AccessDenied

A key can have access to one bucket without permission to list all buckets.
Enter the exact name in **Buckets** to skip the account-wide `ListBuckets`
request. If the test still fails, check that the key can list objects in that
bucket.

### SignatureDoesNotMatch

Check the account ID and endpoint. For a standard R2 bucket, use
`https://<ACCOUNT_ID>.r2.cloudflarestorage.com` and enter the bucket name
separately in **Buckets**. The region should be `auto`. Check that both keys
come from the same token. See the [R2 setup guide](https://bucketdock.com/cloudflare-r2/)
for jurisdiction-specific endpoints.

### Saved connection works only while editing

If **Test** passes only when you type the secret, the saved secret may be
missing, out of date, or inaccessible. Check Keychain access, then choose
**Edit**, enter the matching secret, and click **Save**. Right-click the
connection in the sidebar and choose **Test** to check the saved settings.

## Preview limitations

The preview doesn’t support object tags or bucket policy inspection.

## License

The source code is licensed under the [Apache License 2.0](LICENSE).
See [BRAND.md](BRAND.md) for the name, logo, icon, domain, and official
release assets.
