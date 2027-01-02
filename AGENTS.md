# TAS — Repository Knowledge

## Project Overview
TAS (Telegram as Storage) is an experimental Node.js CLI that uses Telegram Bot API as an encrypted file transport. It is not unlimited storage or a durability service. Files are compressed, encrypted (AES-256-GCM), chunked, and uploaded to private bot chats.

## Architecture
- `src/cli.js` — Commander-based CLI entry point (all commands)
- `src/index.js` — Core upload/download pipeline (streaming)
- `src/telegram/client.js` — Telegram Bot API wrapper with retry + rate limiting
- `src/telegram/network.js` — Classifies network failures vs rejected tokens; raises Node's 250 ms connect limit
- `src/telegram/pool.js` — Stable multi-bot routing and per-bot ownership
- `src/storage/` — Storage beyond Telegram: `client.js` (a Telegram-shaped client over a backend), `s3.js` (SigV4 S3 client, no SDK), `folder.js`, `drives.js` + `oauth.js` (Google Drive, Dropbox, OneDrive and their sign-in flows), `app-keys.js` (the app ID and secret prompts). A bot entry with `type` `s3` or `folder` is routed by the pool like a bot; its id is stored as both message id and file id
- `src/uploads/send-chunks.js` — Sends staged chunks to their storages several at a time (`tas push` and `tas resume` share it); `src/utils/parallel.js` has the per-storage limits, `--parallel` parsing and the `Semaphore`; `src/utils/prefetch.js` fetches chunks ahead of a reader for downloads
- `src/manifest.js` — Encrypted remote index backup/rebuild; the newest copy is pinned in the chat
- `src/recover.js` — Rebuild a vault from a bot token and the password (pinned recovery point)
- `src/proof/` — `tas drill`: chunk fingerprints, sampling windows and ledger (`drill.js`), exact upper bound on damaged chunks (`bound.js`), parallel census (`census.js`)
- `src/crypto/encryption.js` — AES-256-GCM encryption with PBKDF2-SHA512 key derivation
- `src/db/index.js` — SQLite (better-sqlite3) index for files, chunks, tags, sync, shares
- `src/utils/` — Compression (gzip), 19MiB chunking, logical paths, progress bars, throttling, branding
- `src/utils/download-stream.js` — Shared Telegram→Decrypt→Decompress pipeline (used by index.js, server.js, mount.js)
- `src/utils/history.js` — History switch (`config.history`) and parsing of `--at` times
- `src/share/server.js` — HTTP server for temporary file sharing (binds 127.0.0.1 by default)
- `src/sync/sync.js` — Folder sync engine with fs.watch
- `src/fuse/mount.js` — FUSE filesystem mount (fuse-native)

## Key Technical Details
- Data directory: `~/.tas` (or `TAS_DATA_DIR` env var)
- Config version 3: bot pool with individually encrypted tokens, chmod 600
- Config versions 1/2 remain backward compatible
- Config version 1 (legacy): plaintext bot token — backward compatible
- PBKDF2 iterations: 600,000 (OWASP 2025 recommendation)
- Chunk payload size: 19MiB (keeps hosted Bot API documents under its 20MB getFile limit)
- File header: 64-byte "WAS1" routing header; new uploads omit filename/original size
- Password hash comparison uses `crypto.timingSafeEqual()` (both PBKDF2 and legacy paths)

## Testing
- `npm test` runs all tests via `node --test tests/*.test.js`
- 307 tests cover the website's copy of the marks, chunks on the way several at a time (limits, order, failures, Telegram's start spacing and flood rule, a fake server that is slow per connection), storage beyond Telegram (S3, folders, Google Drive, Dropbox, OneDrive), big chunks on a local Bot API server, chunk fingerprints, the drill's sampling statistics, recovery from a pinned message (fake Bot API over HTTP), a full push/drill/wipe/recover/pull run through the CLI, file history and past-state mounts, connection retries, bot token renewal, encryption, WAS1 headers, compression, modern macFUSE detection, desktop and SMB FUSE compatibility, nested FUSE paths (including 60k entries), legacy chunk recovery, local Bot API endpoints, schema migrations, multi-bot routing, automatic resume, interruptible scan startup, single-process sync ownership, atomic downloads, contained restore paths, password files, rate queues, manifests, uploads, tags, sync DB, and concurrent share limits
- Telegram network tests use local fakes (`tests/helpers/fake-bot-api.js` speaks the Bot API over HTTP, `tests/helpers/memory-pool.js` is an in-memory pool); the suite never requires a live bot token

## Docs
- `README.md` is one page on purpose: logo, one moving picture, start, five commands, Google Drive, the catch, links. New features get a line in `docs/`, not a section in the README. No badges, no emoji
- `docs/guide.md` (daily use), `storage.md` (drives, buckets, folders, more bots), `recovery.md` (recover, drill), `security.md`, `commands.md` (every command and flag, keep it equal to `--help`), `automation.md` (cron, systemd, Docker, CI). `.nojekyll` keeps the Markdown files as they are
- `assets/tas.svg` is `crest('tas')` from `src/utils/ui.js`. `assets/hero-*.webp` is the README picture (dark is transparent, light is white and also the fallback on npm, still is for reduced motion). `assets/demo.gif` and `docs/terminal.png` are also shown by the npm page of older versions, so replace them in place and never delete them
- `docs/index.html` is the website, with `docs/css`, `docs/js`, `docs/fonts` and `docs/og.png`: no build step and nothing loaded from other sites. `docs/js/seal.js` is a browser copy of `seal()` and `crest()` in `src/utils/ui.js`; `tests/site.test.js` fails when the two differ, so change both
- The wording that tas is not a backup, that Telegram can end access, and the link to the Bot Developer Terms must stay in the README and on the website

## Common Pitfalls
- `findByName`/`findByHash` use LIKE queries — wildcards must be escaped
- `cleanExpiredShares` compares ISO date strings directly (not SQL date functions)
- Share server HTML must escape filenames to prevent XSS
- Content-Disposition headers need RFC 6266 encoding for Unicode filenames
- FUSE `fileCache` is module-level with LRU eviction at 100 entries
- macOS mount uses current macFUSE only after `src/fuse/macfuse.cjs` rebuilds the addon against the system library; `tas doctor` must pass a real smoke mount before use
- Replacing, renaming or deleting a file must go through `supersedeFile`, `renameFile` or `retireFile`, and Telegram messages may only be deleted after `unreferencedChunks` — old versions and current files can share chunks
- Disabled bots must remain configured while chunks or the remote manifest depend on them
- A chunk's SHA-256 fingerprint is taken after the WAS1 header is patched with its index and total, never before. Fingerprints live in `chunk_checks`, keyed by (bot, message id), because chunk rows move between `chunks` and `version_chunks`
- Only the drill's own random draws (`sampled_at`) count as proof. Downloads and `verify --deep` set `last_read_at` and learn fingerprints but are not a random sample. A fingerprint learned from a first read counts one day later
- Anything `tas drill --notify` sends to Telegram carries counts only, never a file name. Telegram reads that message
- `TAS_TMP_DIR` is removed by an upload as soon as it is empty, so code that puts a scratch folder there must create the parent first
- The recovery point stays with one bot (`recoveryBotId` in `manifest.js`), so one token can find it; `tas recover` and the drill still try every bot they are given. `writeRemoteManifest` pins the new manifest, then unpins and deletes the previous one. Pinning is best effort: a chat that refuses pins still has its recovery point, and `config.remoteManifest.pinned` says which
- Only Telegram bots can hold the recovery point (`recoveryBotId`); storage entries have no chat, so config checks and `buildVaultConfig` must skip them. Their keys are encrypted in `encryptedBotToken` as JSON and never go in the manifest
- A drive's sign-in can end (`invalid_grant`, 7 days for a Google app in Testing) or its app can be rejected (`invalid_client`): `TokenSource` marks the error (`signInEnded`), `StorageClient.guard` adds what to run, and `tas bot relogin` renews the credentials under the same entry ID, because chunks are found by that ID. Adding the drive again would make a second ID and strand the old chunks
- Chunks travel several at a time. In `TelegramClient` a send takes a permit first (`maxParallelSends`), then its turn at `_startSlot`, so sends overlap but START one at a time at least `sendSpacingMs` apart; do it in the other order and two sends can start together when two permits free up together. A 429 sets `_pausedUntil` and drops the limit to 1. Uploads take chunks per storage in order (`sendChunks`); downloads BEGIN chunks in order per storage (`createChunkReader`). A pool or client without `uploadParallel` / `downloadParallel` (most test fakes) gets one at a time, in order. `limitRate` is for the whole upload, so it also means one at a time
- A `TokenSource` refresh is shared by every request that asks while it is under way; with chunks in parallel, six requests must not make six refreshes
- Version in `src/utils/branding.js` must match `package.json` version
- `Chunker` class in `chunker.js` is dead code — superseded by streaming chunker in `index.js`
