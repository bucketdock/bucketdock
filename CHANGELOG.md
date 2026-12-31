# Changelog

## [0.1.23](https://github.com/bucketdock/bucketdock/compare/v0.1.22...v0.1.23) (2026-12-31)


### Features

* adapt object table columns to the available space ([433a55d](https://github.com/bucketdock/bucketdock/commit/433a55da070cec357adb1764bb460d6d343fd7a5))
* add row selection, keyboard navigation and Space to preview files ([38ef560](https://github.com/bucketdock/bucketdock/commit/38ef560e79010b7364d8a84be746c2eda6b5b75a))
* preview Copy and Move paths and reconfirm changed destinations ([ac260b9](https://github.com/bucketdock/bucketdock/commit/ac260b93b98f9eed3312d7d79897363bfaf16987))
* show download and copy actions in the toolbar for selected items ([ffbe3ef](https://github.com/bucketdock/bucketdock/commit/ffbe3eff9a2ad137668504baa9a2b4caa5bd75fa))


### Bug Fixes

* keep keyboard focus in the object browser after ⌘[ and ⌘] ([07344a6](https://github.com/bucketdock/bucketdock/commit/07344a680c90c4e236b4a22e9a08182d32d39a0b))


### Documentation

* clarify credential storage, data handling and security reporting ([e872ebd](https://github.com/bucketdock/bucketdock/commit/e872ebd2587d194b9a92c58b4723d3c1863214a9))
* explain Copy and Move previews and conflict handling ([b3181b3](https://github.com/bucketdock/bucketdock/commit/b3181b3c9b8ce0bd91419230f870c876676bfe17))
* update the README for connection setup, browsing and transfers ([fb5ce42](https://github.com/bucketdock/bucketdock/commit/fb5ce42792d15fc8f63ac63d26d68c1facb00b7e))

## [0.1.22](https://github.com/bucketdock/bucketdock/compare/v0.1.21...v0.1.22) (2026-12-31)


### Features

* copy full object keys to the clipboard ([ddc9d13](https://github.com/bucketdock/bucketdock/commit/ddc9d139e3a0f22d8c88ad7a3732e4719d551486))
* copy S3 URIs to the clipboard ([a43c5c1](https://github.com/bucketdock/bucketdock/commit/a43c5c108f733db74c0395e5de4ea51fdf7c0fd9))
* reveal completed downloads in Finder ([0482733](https://github.com/bucketdock/bucketdock/commit/0482733d103f686daceddb33cc5dc050eca4a795))
* show Add Connection when no connections are saved ([cad63d2](https://github.com/bucketdock/bucketdock/commit/cad63d23bfa6e2e4d8201e9921485fc28d280f4a))


### Bug Fixes

* keep dialog actions visible at the minimum window size ([7231d8c](https://github.com/bucketdock/bucketdock/commit/7231d8c397fd08ecc6447aee6b6fd051ffc031aa))
* keep saved connections usable when local storage is unavailable ([cc95900](https://github.com/bucketdock/bucketdock/commit/cc9590020bffbbd24e4c16cf74c3c8436cb57f0b))
* skip onboarding when connections.json cannot be read ([80f27c7](https://github.com/bucketdock/bucketdock/commit/80f27c7091c8742dbbacebb59984fef3ad23c38f))

## [0.1.21](https://github.com/bucketdock/bucketdock/compare/v0.1.20...v0.1.21) (2026-12-31)


### Features

* add paginated recursive S3 search under the current prefix ([47eb387](https://github.com/bucketdock/bucketdock/commit/47eb38785b61e904adac3ad9c53de1683a0ff886))
* search file names and paths with progress, cancellation and retry ([b27f195](https://github.com/bucketdock/bucketdock/commit/b27f19561bbefb45b824167082c0c8c65ad58a6b))


### Bug Fixes

* clear stale search results and selections after transfers and renames ([e6c6f78](https://github.com/bucketdock/bucketdock/commit/e6c6f787524380f624e5bd07c3b3deb5cf115100))
* preserve keyboard focus and search scope when using Return and Escape ([7587db5](https://github.com/bucketdock/bucketdock/commit/7587db5750f06ee59c6663ca33ce87867f52c72e))

## [0.1.20](https://github.com/bucketdock/bucketdock/compare/v0.1.19...v0.1.20) (2026-12-30)


### Features

* paginate object listings and fetch content types for visible rows ([d420bbc](https://github.com/bucketdock/bucketdock/commit/d420bbc3fad876ac444e8c1075d2d5cc09d2fef2))
* support larger multipart uploads and abort incomplete transfers ([e3f8e9e](https://github.com/bucketdock/bucketdock/commit/e3f8e9e1cbe5ecdc87731945a896bd73d0913f4e))


### Bug Fixes

* keep dialog actions visible and restore keyboard focus ([98e95dc](https://github.com/bucketdock/bucketdock/commit/98e95dce04b04550c9b633738e0fc0dff2f6c953))
* limit concurrent transfers and handle cancellations and partial failures ([142ef78](https://github.com/bucketdock/bucketdock/commit/142ef786f9508e2040f92476ff978df851c1597e))
* preserve metadata and verify destination versions before removing originals ([d3e4ca1](https://github.com/bucketdock/bucketdock/commit/d3e4ca18aa3db77a08f61b534686dbd6b881df26))
* preview media locally and generate temporary links only on request ([8e624a9](https://github.com/bucketdock/bucketdock/commit/8e624a9e6b0667aeb0b5fd97f63ade16f1d4b90f))
* test edited connection settings and report access for each bucket ([81fabd6](https://github.com/bucketdock/bucketdock/commit/81fabd6f635c47426f72eb9b691894b5c3b9be89))


### Performance

* group transfers and refresh affected listings once per batch ([50a1452](https://github.com/bucketdock/bucketdock/commit/50a1452e258f8f9b612479856ba07996848f5aa4))

## [0.1.19](https://github.com/bucketdock/bucketdock/compare/v0.1.18...v0.1.19) (2026-12-30)


### Bug Fixes

* bind deletes and renames to reviewed object versions ([3b45694](https://github.com/bucketdock/bucketdock/commit/3b4569485eb1d6618daa6e3e94b2f553621efdfb))
* discard stale destinations and stop cancelled transfer planning ([f452363](https://github.com/bucketdock/bucketdock/commit/f4523636b3c5d836ed531e7f2b3bae0afd70e9ed))
* guard transfer retries and honor early cancellation requests ([095a28b](https://github.com/bucketdock/bucketdock/commit/095a28b2593a3160a6d341f761adae39435a62fa))
* isolate bucket requests and navigation by connection profile ([adb8827](https://github.com/bucketdock/bucketdock/commit/adb88279902f90f6736d1e2be1f133d86d5c0439))
* keep bucket refresh errors tied to the active profile ([5e2b164](https://github.com/bucketdock/bucketdock/commit/5e2b164d7b762c6d1213461dc5fb6ecdaa9d2972))
* keep local edits made during downloads ([da72790](https://github.com/bucketdock/bucketdock/commit/da72790dd874968f450fe4f75dc51d3e134199d7))
* keep nested destinations visible and block transfers during folder creation ([f82d66b](https://github.com/bucketdock/bucketdock/commit/f82d66b41fdd3b9035498c82226417b825a12bcd))
* keep transfer conflicts and actions visible in small windows ([6a44c9f](https://github.com/bucketdock/bucketdock/commit/6a44c9f58904ab54e2175e9fbe9027ff5fce2a4b))
* preserve distinct file paths and report folder upload errors ([90056cf](https://github.com/bucketdock/bucketdock/commit/90056cf85cef55ab631cfb676437b7069a3a464c))
* preserve download paths and publish completed files atomically ([33ad550](https://github.com/bucketdock/bucketdock/commit/33ad5507e599316623df75153e229ab6aa8c651e))
* preserve saved credentials through failed writes and migrations ([85c8fb9](https://github.com/bucketdock/bucketdock/commit/85c8fb9ca9b9defb240f1d95090b6923d2f32d9a))
* prevent copy and move conflicts with implicit folders and storage aliases ([07b1079](https://github.com/bucketdock/bucketdock/commit/07b1079754b85d1c2092b6671d2bffefe86693d0))
* prevent single and multipart uploads from overwriting existing objects ([aa19e57](https://github.com/bucketdock/bucketdock/commit/aa19e570578fa8aa06aff8a5bd551b7993816f3d))
* prevent stale metadata edits and preserve unedited headers ([53aee7e](https://github.com/bucketdock/bucketdock/commit/53aee7ecb3d3faf1c1c887633dab545aaf0ecb76))
* protect saved credentials when connection settings are invalid ([addf781](https://github.com/bucketdock/bucketdock/commit/addf78163d10d441a99f90459b9433b4517736ec))
* recover saved credentials after interrupted Keychain updates ([1ff8df0](https://github.com/bucketdock/bucketdock/commit/1ff8df0ee88d47b97eb3bde25d666523aa4b130b))
* reject partial downloads before replacing local files ([a7f053b](https://github.com/bucketdock/bucketdock/commit/a7f053b2a07427acc29aaa2c8d99b78b7bb27699))
* reject unusable ETags before deleting or renaming objects ([6638b07](https://github.com/bucketdock/bucketdock/commit/6638b077fc6a52eb72b31d94e2e0c5f4d2d0ec0c))
* require fresh approval for new copy and move conflicts ([fbcc654](https://github.com/bucketdock/bucketdock/commit/fbcc65436defacc7a6bfbc7ee3a59eb85d481211))
* resolve copy and move conflicts without overwriting existing objects ([dea6f05](https://github.com/bucketdock/bucketdock/commit/dea6f05120919bc038d941fbcbc9fd51f6ea9add))
* restrict filtered selections and deletions to reviewed objects ([07303fd](https://github.com/bucketdock/bucketdock/commit/07303fd610bf51b2970e673561288b283d0fbc12))
* validate saved bucket selections against the active profile ([5b7c4c5](https://github.com/bucketdock/bucketdock/commit/5b7c4c51d0b87e3b7fcfa68191998a37e5bb0afd))
* verify move and rename copies before deleting unchanged sources ([8211ccf](https://github.com/bucketdock/bucketdock/commit/8211ccf9b5bd80f96670302823929b0c1e151bf1))
* verify source versions before uploading copies and moves ([3a38a15](https://github.com/bucketdock/bucketdock/commit/3a38a15b826ea5c1f12bb625a60711e5dc1fd3b4))


### Refactors

* remove unused copy destination helpers ([0bf2028](https://github.com/bucketdock/bucketdock/commit/0bf202866e71e2a3a63de96e06d2fd06bb8d3050))
* remove unused transfer commands and listing wrappers ([2de6966](https://github.com/bucketdock/bucketdock/commit/2de69669239bcc566298a35f550de9066708a0cc))
* simplify browser state and refresh listings after transfers ([8b23302](https://github.com/bucketdock/bucketdock/commit/8b2330213825523b7605f95dabef0e81fe8d4d1d))

## [0.1.18](https://github.com/bucketdock/bucketdock/compare/v0.1.17...v0.1.18) (2026-12-18)


### Features

* add basic update check ([cc0e0a5](https://github.com/bucketdock/bucketdock/commit/cc0e0a53dac3ee67a619dcf0477551fd4780898f))

## [0.1.17](https://github.com/bucketdock/bucketdock/compare/v0.1.16...v0.1.17) (2026-12-18)


### Bug Fixes

* update packages ([69c2927](https://github.com/bucketdock/bucketdock/commit/69c29278296cb6f3df9f235e832a2e34c0923cbe))

## [0.1.16](https://github.com/bucketdock/bucketdock/compare/v0.1.15...v0.1.16) (2026-12-07)


### Bug Fixes

* update packages, fix packages vulnerabilities ([5ae76ac](https://github.com/bucketdock/bucketdock/commit/5ae76ac4f0c39efe323cc25a0780cc22c7921309))

## [0.1.15](https://github.com/bucketdock/bucketdock/compare/v0.1.14...v0.1.15) (2026-11-08)


### Bug Fixes

* add more regression tests ([3e726d7](https://github.com/bucketdock/bucketdock/commit/3e726d793c4a3aeb62f6603df908f3d4c1857867))
* keep previous smoke.yml github workflow ([5840804](https://github.com/bucketdock/bucketdock/commit/5840804b451fbba31e6817f302b3f1caa10429b3))
* resolve lint errors and enforce ci checks ([7238ea2](https://github.com/bucketdock/bucketdock/commit/7238ea2aa9dc15098c77a17dbdb7489e25b514e3))
* resolve lint errors and enforce ci checks ([587b66d](https://github.com/bucketdock/bucketdock/commit/587b66d02482c812ba5cbf6ec896dc2350c26903))
* update dependencies to resolve security vulnerabilities ([5581522](https://github.com/bucketdock/bucketdock/commit/55815225717ac5eb773ad84ac60536f4ec38a436))
* update dependencies to resolve security vulnerabilities ([2767994](https://github.com/bucketdock/bucketdock/commit/2767994faea8ef559035d715dfb8f9d2690140ed))

## [0.1.14](https://github.com/bucketdock/bucketdock/compare/v0.1.13...v0.1.14) (2026-09-21)


### Bug Fixes

* [#15](https://github.com/bucketdock/bucketdock/issues/15) trailing slash stripped ([366d459](https://github.com/bucketdock/bucketdock/commit/366d45988d32c88e9ea04399326036de64739c10))
* [#15](https://github.com/bucketdock/bucketdock/issues/15) trailing slash stripped ([366d459](https://github.com/bucketdock/bucketdock/commit/366d45988d32c88e9ea04399326036de64739c10))
* [#15](https://github.com/bucketdock/bucketdock/issues/15) trailing slash stripped ([8b336bb](https://github.com/bucketdock/bucketdock/commit/8b336bba9690940da041d70fb31dd2142e385e32))

## [0.1.13](https://github.com/bucketdock/bucketdock/compare/v0.1.12...v0.1.13) (2026-05-30)


### Features

* add more tests ([27908f0](https://github.com/bucketdock/bucketdock/commit/27908f075b6b7e759bc8e0cc896d4f20c8950667))
* improve filter apply also for subelements ([d4ee928](https://github.com/bucketdock/bucketdock/commit/d4ee928f0fee93f299f70de1e245f0e0841d56e1))
* improve items selection, add calculation folder size and deletion in header menu ([537d507](https://github.com/bucketdock/bucketdock/commit/537d507b7731c47eeb690fc8c0e4088ac2134984))


### Bug Fixes

* fix column width setting ([77dbaff](https://github.com/bucketdock/bucketdock/commit/77dbaff6cbcbbebcbabc13594a61e3eafe3e7cac))

## [0.1.12](https://github.com/bucketdock/bucketdock/compare/v0.1.11...v0.1.12) (2026-05-28)


### Features

* add filter to move/copy files, indicate when big/many files copied/moved ([43d0168](https://github.com/bucketdock/bucketdock/commit/43d0168b935920af1da7c0bafe299cda0ca70b1e))
* add folder size calculation from conext menu, file/folder name resizing ([7bdd297](https://github.com/bucketdock/bucketdock/commit/7bdd2972a0c56b1a67eb1c30d700641bd91bb900))
* add Hetzner to providers ([292ce07](https://github.com/bucketdock/bucketdock/commit/292ce07a8f4f00c373b5b14ff0bef971ac9b9a9b))

## [0.1.11](https://github.com/bucketdock/bucketdock/compare/v0.1.10...v0.1.11) (2026-05-10)


### Features

* add move button, move breadcrumb to bottom, imprpve object browser ([906ea06](https://github.com/bucketdock/bucketdock/commit/906ea06e4b59724661cafc479d71e8dac86f2f0d))
* remove website and move to separate repository ([a1dbd73](https://github.com/bucketdock/bucketdock/commit/a1dbd73c5625b504ef5a2eaba799cf35dc16abac))


### Bug Fixes

* fix tests ([0457a7c](https://github.com/bucketdock/bucketdock/commit/0457a7c577e048955ca14e58f637fc3a9582ac40))

## [0.1.10](https://github.com/bucketdock/bucketdock/compare/v0.1.9...v0.1.10) (2026-05-06)

### Bug Fixes

- pages ([e1a4dd0](https://github.com/bucketdock/bucketdock/commit/e1a4dd060dbce55d984b787f7343d5cbb0c0c314))

## [0.1.9](https://github.com/bucketdock/bucketdock/compare/v0.1.8...v0.1.9) (2026-05-03)

### Bug Fixes

- fix refresh file list after folder creation, simplify file coping ([efaaf2c](https://github.com/bucketdock/bucketdock/commit/efaaf2c9f9abc14f8e6bab355f324ff352761ab0))

## [0.1.8](https://github.com/bucketdock/bucketdock/compare/v0.1.7...v0.1.8) (2026-05-03)

### Features

- add select folder when copying, fix window moving, add detailed info on connection error ([e4848f1](https://github.com/bucketdock/bucketdock/commit/e4848f12819145be6357147b03f9d85130050af1))
- added inline filter, preview, copy files/folder between buckets ([3c6536d](https://github.com/bucketdock/bucketdock/commit/3c6536d0e8b34b3df96eacdb71ec1bdfdbf7cf69))

### Bug Fixes

- README.md updates ([e1f1533](https://github.com/bucketdock/bucketdock/commit/e1f15333abbc8bc95b4f7b29c2c2776ae0ac07df))

## [0.1.7](https://github.com/bucketdock/bucketdock/compare/v0.1.6...v0.1.7) (2026-05-03)

### Bug Fixes

- github workflow ([8789135](https://github.com/bucketdock/bucketdock/commit/8789135fd299ac08fc83cf4f7b3a7c541dbe1bc8))

## [0.1.6](https://github.com/bucketdock/bucketdock/compare/v0.1.5...v0.1.6) (2026-05-02)

### Bug Fixes

- fix github workflow ([e63113a](https://github.com/bucketdock/bucketdock/commit/e63113ae3ddf4b15c614d33402d1b5650df7579b))

## [0.1.5](https://github.com/bucketdock/bucketdock/compare/v0.1.4...v0.1.5) (2026-05-02)

### Bug Fixes

- fix links in README.md ([37f4b82](https://github.com/bucketdock/bucketdock/commit/37f4b826b51778e2f788289124b92d9628c6c3d6))
- fix website links ([9297bc5](https://github.com/bucketdock/bucketdock/commit/9297bc5ec7397708eb9e9a30735ea3367b034e2a))

## [0.1.4](https://github.com/bucketdock/bucketdock/compare/v0.1.3...v0.1.4) (2026-05-02)

### Bug Fixes

- iniate relese creation ([3802ab0](https://github.com/bucketdock/bucketdock/commit/3802ab0f29b9c86c35c6fd7deda7ac359a0e8492))

## [0.1.3](https://github.com/bucketdock/bucketdock/compare/v0.1.2...v0.1.3) (2026-05-02)

### Features

- improve installation instructions ([66a7a4f](https://github.com/bucketdock/bucketdock/commit/66a7a4f9dbb263288d013baa191f8bbfd96ce62e))

## [0.1.2](https://github.com/bucketdock/bucketdock/compare/v0.1.1...v0.1.2) (2026-05-01)

### Bug Fixes

- package versions ([34177a6](https://github.com/bucketdock/bucketdock/commit/34177a6fa01df0816da29cf0d766340517d4b00c))

## [0.1.1](https://github.com/bucketdock/bucketdock/compare/v0.1.0...v0.1.1) (2026-05-01)

### Features

- add basic coping from bucket to bucket, basic progress ([4cc0a89](https://github.com/bucketdock/bucketdock/commit/4cc0a892ab5e91c0b66bc8e6b89f6b437a15e554))
- add basic website ([8dfa608](https://github.com/bucketdock/bucketdock/commit/8dfa60869a74c2f903e50d17f369084145197e29))
- add github workflows ([70b00a3](https://github.com/bucketdock/bucketdock/commit/70b00a345a6c94fb555a5b7354e5d01a19292c7a))
- basic README.md ([ef07acb](https://github.com/bucketdock/bucketdock/commit/ef07acbaa22a0c60ddffd22d7b074c2dd47d023d))
- fix determining keys, improve readme ([a58c5ae](https://github.com/bucketdock/bucketdock/commit/a58c5ae2569cb7c0d0ad71de67e0c47d8056c232))
- improve README.md ([7361da3](https://github.com/bucketdock/bucketdock/commit/7361da3160c43bf1e9ecaab7b65124b8089b882e))
- use tauri, add basic functionality ([a99e203](https://github.com/bucketdock/bucketdock/commit/a99e203bb65b063cbd63026b3b62c2ae33b3d4d8))
