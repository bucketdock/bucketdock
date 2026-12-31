# BucketDock security

## Reporting a vulnerability

[Report a vulnerability privately on GitHub](https://github.com/bucketdock/bucketdock/security/advisories/new).
Include your BucketDock and macOS versions, the provider type, what happened,
and steps to reproduce the problem using sample data.

Keep security details out of public issues. Remove access keys, signed URLs,
bucket names, object paths, and personal data from logs and screenshots
before sharing them, even in a private report.

If a key may have leaked, revoke it with your storage provider and issue a
replacement. Deleting a connection in BucketDock only removes it locally.

## Credentials and local data

- **Secret access keys** share one macOS Keychain entry. The service is
  `com.bucketdock.app` and the account is `bucketdock://secrets-v2`.
  BucketDock looks up each secret by connection ID. At startup, it tries to
  migrate older entries and verifies the new entry before removing old ones.
- **Connection settings** are stored as plain JSON in
  `~/Library/Application Support/BucketDock/connections.json`. This includes
  connection IDs and names, providers, endpoints, regions, access key IDs,
  bucket lists, and an optional revision ID used for recovery. The secret key
  field is excluded. Keep credentials out of connection names and endpoint URLs.
- **WebView local storage** remembers the last connection ID, bucket, and
  folder, along with sidebar and column widths. Restoring that location can
  contact the provider when the app starts.

The connection form passes a secret you type to Rust when you test or save.
Rust keeps loaded credentials in memory and omits saved secrets from the
profiles it returns to the interface. Closing the window hides the app.
Choose **Quit BucketDock** or press `Cmd+Q` to end the session.

Only approve a Keychain prompt if you expected BucketDock to request
access. Anyone using an unlocked BucketDock session can act with the
permissions of its saved keys. Give each key only the access it needs.

Development builds and the installed app use the same
[connection settings and Keychain entry](src-tauri/src/connections.rs).
Use separate test credentials when developing locally.

## Requests to your storage provider

The Rust backend uses the AWS SDK to [sign requests](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv.html)
on your Mac and send them directly to your provider. The SDK sends the
access key ID and signature without transmitting the secret access key.

**Use HTTPS.** Amazon S3 uses HTTPS by default and Cloudflare R2 requires an
HTTPS account endpoint. The Hetzner and S3-Compatible forms accept HTTP with
a warning. Even signed requests can expose file names, metadata, and file
contents over [unencrypted HTTP](https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingEncryptionInTransit.html).

Check the endpoint before choosing **Test**. When you edit a connection,
the test uses the settings in the form, including the new endpoint. Leaving
the secret blank reuses the saved secret to sign the request. **Test** checks
listing access only. The **Buckets** field limits which buckets the app
lists. Set access restrictions with your provider.

## Search, previews, and browser links

**Recursive search** lists objects under the current prefix and matches the
search term on your Mac. It does not download file contents. Visible files
can trigger additional metadata requests for the **Type** column.

**Inline previews** fetch data through Rust and display it locally. The app
can show up to 4 MiB of text and supports images, audio, video, and PDFs up
to 32 MiB. Previewing a file does not create a shareable link.

**Open in browser** requests a [presigned URL](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
with a five-minute lifetime and opens it in your default browser. Anyone
with the link can request the object while the link is valid. Your browser
may keep the URL in its history. Treat the full link as sensitive.

## Transfers and deletion

- [Downloads](src-tauri/src/downloads.rs) use a temporary `.part` file next
  to the destination. BucketDock checks the byte count before renaming it.
  Folder and batch downloads reject unsafe paths and keep existing files.
  Saving one file can replace the file you select in the Save dialog.
- **Copy to** and **Move to** can copy objects up to 5 GB directly within
  one Amazon S3 connection. Other copies through these actions write the
  full object to your Mac’s temporary directory before uploading it.
  BucketDock adds no encryption to local files. It attempts to remove
  temporary files, but an interruption can leave data on disk.
- Check who can read the destination bucket before copying sensitive data.
  The destination can have different access rules from the source.
- A [move](src-tauri/src/s3/relocation.rs) verifies all copies before deleting
  any originals. BucketDock checks size, supported headers, custom metadata,
  and the destination ETag returned by the write. It rechecks both locations
  before each deletion. These checks do not compare file contents byte for byte.
- [Delete](src-tauri/src/s3/deletion.rs) uses the object keys and ETags from
  the list you reviewed. It leaves out any keys added after that review.
  A move or deletion can stop partway through. Review what remains before
  trying again.
- Canceling a transfer leaves completed requests in place. BucketDock tries
  to abort unfinished multipart uploads. If cleanup fails, uploaded parts
  can remain with your provider.

## Desktop permissions

The packaged app loads its interface from bundled files. Its
[content security policy](src-tauri/tauri.conf.json) limits script sources
and restricts WebView connections to the app and Tauri’s local communication
channel. Rust makes the storage requests.

The [main window](src-tauri/capabilities/default.json) has `core:default`,
`core:window:allow-start-dragging`, `dialog:default`, and `opener:default`.
[Registered commands](src-tauri/src/lib.rs) handle storage operations and
local file transfers. BucketDock has no built-in usage analytics. The app
enables the logging plugin only in builds with debug assertions.

## Updates and releases

BucketDock checks for updates only when you choose **Check for Updates**.
It requests public release information from `api.github.com` over HTTPS.
The [update check](src-tauri/src/updates.rs)
compares versions and installer names locally without sending connection
settings or storage credentials. It asks before opening a download or
release page in your browser. Installation is manual. Links in the **Help**
menu also open the website or GitHub in your browser.

Use [official releases](https://github.com/bucketdock/bucketdock/releases)
and check the notes for your version. Developer previews may lack an Apple
Developer ID signature and notarization. See the [installation guide](https://bucketdock.com/install/).

The project tracks dependency versions in [pnpm-lock.yaml](pnpm-lock.yaml)
and [Cargo.lock](src-tauri/Cargo.lock).
