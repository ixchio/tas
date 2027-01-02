# Changelog

All notable changes to TAS (Telegram as Storage) will be documented in this file.

## [3.8.0] - 2027-01-02

### Added — chunks travel several at a time
- **Uploads send several chunks together.** Until now tas sent one chunk, waited for Telegram or the drive to answer, then sent the next. Each storage now has its own crew (Telegram 3, Google Drive 3, OneDrive and Dropbox 2, buckets 4, folders 1), so a slow storage never holds back a quick one. A chunk is written down in the index the moment it arrives, so a push that stops half way still resumes from whatever had gone (`tas resume` sends what is left the same way).
- **Downloads fetch ahead.** The next chunks are on the way while the first ones are decrypted (Telegram 4, Google Drive 4, OneDrive and Dropbox 3, buckets 6, folders 2), within about 128 MB of memory, handed over in order. `tas pull`, `tas mount` and share links all use it, and a chunk that fails is reported when the reader reaches it, with nothing left running behind it.
- **Telegram's rules stay.** A send may overlap others, but sends still START one at a time, at least a second apart. A 429 (flood control) makes every send wait as long as Telegram asked, and from then on files go one at a time. Text messages take their turn too.
- **`--parallel n`** on `tas push`, `tas pull` and `tas resume` (1 to 16, for each storage), and `TAS_PARALLEL=n` for everything else. `--parallel 1` is the old one-at-a-time way. A speed limit still sends one chunk at a time.
- **A line after a big transfer** says how many chunks went, how many at a time, and how fast.
- Google Drive, OneDrive and Dropbox share one sign-in refresh between requests that ask at the same time, so six chunks on the way use one access token, not six.
- A download is hashed while it is written, so a big file is no longer read a second time only to check it.
- **303 passing tests**, 25 of them new: limits per storage, order, budget, failures and stops (up and down), Telegram's start spacing and flood rule, Drive with one token, a push and a pull against a fake server that is slow per connection, and a resumed upload.

Measured against a fake Bot API that gives each connection 1.4 MB/s up and 0.8 MB/s down, with 150 ms per request (the speeds of a real 45 MB test: 34 s up, 58 s down): the same 45 MB file went from 35 s to 18 s up and from 60 s to 26 s down. Against a fake server whose whole line is 1.4 MB/s up and 0.8 MB/s down, so one chunk already fills it, nothing changed (35 s and 60 s before, 35 s and 58 s after). Not measured against the real Telegram or Google, so the gain on a real line depends on whether one connection or the whole line is the limit.

### Changed — a new website
- **ixchio.github.io/tas is new.** Drop a file on it and it draws the mark tas gives that file, in your own browser. A switch at the top turns the whole page into what Telegram gets. It loads nothing from other sites, where the old page fetched its fonts from Google.

### Changed — a README of one page
- **The README is one page** with one moving picture: your files on the left, what Telegram gets on the right. Everything else moved to `docs/` and was checked against the program: the guide, more storage, recovery, security, every command, and automation.
- **Google Drive has its own part**: one command if you know what an OAuth client is, three steps if you do not, and how to sign in again. It uses Google's Personal mode for the app, which has nothing to publish and no 7 day logout.
- **The recording is new.** It shows a made-up vault and is 190 KB, where the old one was 8 MB.
- **The GitHub Actions example was wrong.** It ran `tas init` every night, which starts an empty vault each time, so earlier nights dropped out of the recovery point. It now opens the vault with `tas recover` and adds to it.

## [3.7.4] - 2027-01-02

### Added — renew a drive sign-in in place
- **`tas bot relogin [id]`** signs in again to a Google Drive, OneDrive or Dropbox storage and replaces its credentials under the same ID, so the chunks stored there are readable again. Before, adding the drive again made a second storage (`gdrive-2`) and left the old chunks tied to a sign-in that no longer worked. It reuses the stored app ID and secret, takes `--login`, `--redirect-port` and `--refresh-token` like `add-storage`, and `--new-app` (or `--client-id` and `--client-secret`) when the app itself was replaced.
- **It refuses a sign-in that cannot see what is stored there.** It checks a few stored chunks with the new sign-in. Another Google account, or another app, signs in fine but finds an empty drive; tas says so and keeps the old credentials unless `--force` is given.
- **A plain message when a sign-in has ended.** `invalid_grant` (revoked, unused for months, or the 7 days Google gives an app in Testing) now reads "The sign-in to Google Drive has ended. Run `tas bot relogin gdrive` ..." in pulls, drills, `verify` and `tas bot space`, and `invalid_client` (the app's ID or secret is no longer accepted) points to `--new-app`. Other failures are unchanged.
- The Google sign-in note now says that a "Web application" client gives `redirect_uri_mismatch`, and the README says Google Drive has now been used on a real account.
- **278 passing tests**, 7 of them new.

## [3.7.3] - 2027-01-02

### Changed — `tas bot add-storage` asks for the app ID and secret itself
- **No more shell tricks to hand tas the ID and secret.** When `--client-id` (or `--client-secret` for Google Drive) is missing and a person is at the keyboard, tas asks for it, and the secret stays hidden. Flags and `TAS_CLIENT_ID` and `TAS_CLIENT_SECRET` still work for scripts.
- **A paste that slipped is caught at once.** A Google client ID ends with `.apps.googleusercontent.com`. If the ID slot holds something else, or the secret slot holds the ID, tas says so (and the question asks again) before the password is requested, where before it said "needs --client-id" after the password.
- **271 passing tests**, 4 of them new.

## [3.7.2] - 2027-01-02

### Added — Browser sign-in for Google Drive, OneDrive and Dropbox
- **`--login browser`** prints a link. You sign in at the service's own page and it sends the browser back to tas on this computer (PKCE, a one-time code, listening on loopback only), so nothing is typed or pasted. `--login device` (a code typed at a web page) and `--login code` (Dropbox: paste the code) pick the other ways.
- **Google now works with a "Desktop app" client too.** The code sign-in only accepts the "TVs and Limited Input devices" type. When Google refuses it before any code is shown, tas says why and switches to the browser by itself. Naming `--login device` keeps the error instead.
- **Dropbox** matches the redirect address exactly, so its browser sign-in uses port 53682 (register `http://localhost:53682/`; `--redirect-port` changes it). **OneDrive** needs `http://localhost` registered under "Mobile and desktop applications"; Microsoft ignores the port. tas listens on IPv4 and IPv6 so `localhost` works either way.
- A page opened by anything but this tas command (another `state`) is refused, a refusal says what the service told tas, and nobody answering ends the wait after 5 minutes.
- **267 passing tests**, 8 of them new: the redirect is caught and PKCE checked, strangers and a taken port are handled, and the command-line choices run against the fake server for all three services.

Tested against fake servers, not the real services. The app registration steps are in the README table.

## [3.7.1] - 2027-01-02

Found on a real vault that had been set up again with a new chat in October.

### Fixed
- **`tas drill` no longer mixes up two chunks with the same Telegram message number.** A vault set up again with another chat keeps its old rows, and message numbers start over in each chat, so two different chunks could share one number. The drill merged them, read the wrong one and reported a healthy file as "changed". It now leaves such chunks alone, says how many it skipped, and checks the readable one again as soon as the unreadable entry is removed.
- **A chunk that was once marked gone is read again by the next drill** and the mark is cleared when its bytes come back, so one wrong "gone" no longer sticks for good.
- **The advice for an unreadable file is now complete:** remove the entry with `tas rm --hard <file>`, then `tas push` it again. `tas push` says the same when it refuses a file that is already stored.
- **259 passing tests**, 1 new, which fails without the fix.

## [3.7.0] - 2027-01-02

The stored format did not change. A Drive, Dropbox or OneDrive file is a chunk's place like a bucket object: an ID in the index.

### Added — Google Drive, Dropbox and OneDrive in the pool
- **`tas bot add-storage gdrive | onedrive | dropbox`** signs in once (Google and Microsoft show a code to type at a web page; Dropbox shows a link and asks for the code it gives) and keeps only a refresh token, encrypted with your password. You bring your own free app id with `--client-id` (and `--client-secret` for Google), so no shared app's limits can hurt you. `--refresh-token` skips the sign-in for scripts and headless machines.
- **Narrowest access each service offers:** only files tas created (Google Drive `drive.file`), only the app's own folder (OneDrive, Dropbox). Chunks sit in a `tas-vault` folder on Drive. Everything in them is already encrypted.
- **Routed like bots.** The pool spreads chunks over Telegram and every drive, and `tas mount` still shows one folder. Google Drive names its own files, and tas keeps that ID as the chunk's place.
- **`tas bot space`** shows used and total room for each drive and adds up what the services state. Telegram has no published limit and is listed without one.
- **258 passing tests**, 9 of them new, against a fake server that checks the token, the upload sessions, the 404 and 409 answers, the device flow and the code flow.

Tested against fake servers, not the real services. Dropbox takes chunks up to 150 MB and OneDrive up to 250 MB here; use a smaller `--chunk-size` if you made chunks bigger.

## [3.6.0] - 2027-01-02

The stored format did not change. A chunk's place is still a bot ID, a message ID and a file ID in the index, and storage other than Telegram uses the same three.

### Added — Storage beyond Telegram, routed like bots
- **`tas bot add-storage s3`** adds any S3-compatible bucket to the pool: Google Cloud Storage (with its interoperability keys), Backblaze B2, Cloudflare R2, Wasabi, AWS S3, MinIO. `--endpoint`, `--bucket`, `--region`, `--prefix`, `--access-key`, and the secret key from `--secret-key`, `TAS_S3_SECRET_KEY`, or a prompt. No SDK was added: requests are signed with AWS Signature Version 4, checked against the example in AWS's documentation.
- **`tas bot add-storage folder --path <dir>`** keeps chunks in a folder: a USB disk, a NAS share, or the folder Google Drive, OneDrive or Dropbox keeps in sync, which puts your files in those clouds with no login inside tas.
- **The same routing as bots.** Chunks are spread over every enabled bot and storage, each chunk remembers where it went, and `verify`, `drill --census`, pulls, mounts and deletes reach it there. The keys are encrypted with your password like bot tokens.
- **A test file goes in and comes back first.** A storage that cannot store and return it is refused and nothing is saved.
- **The recovery point stays in Telegram**, because only a Telegram chat can pin it and only a bot token can find it. `tas recover` says which storage must be added again, since its keys were never stored in Telegram. `tas bot list` shows each storage without its secret.
- **249 passing tests**, 6 of them new, against a fake S3 that recomputes each request's signature.

Not tried against a real bucket or a real Google Drive folder. Google Drive's own API (a login with OAuth) is not built: use its desktop folder with `folder` storage.

## [3.5.0] - 2027-01-02

The stored format did not change: every chunk already records its own size, and a chunk's 64-byte header says only its place in the file. TAS 3.4 reads what 3.5 stores, as long as it is given the same local Bot API server.

### Added — Big chunks through a local Bot API server
- **`tas bot endpoint <url> --chunk-size 256M`** — a bot on a local Bot API server (`telegram-bot-api --local`, Telegram's own program) takes uploads up to 2000 MB and has no download limit, so new files can be cut into chunks of 20 MiB up to 512 MiB instead of 19 MiB. A 1.73 TB vault of about 87,000 chunks would be about 3,400 at 512 MiB, and every walk of the vault (`verify`, `drill --census`, a recovery point) has that many fewer calls. `--chunk-size default` goes back to 19 MiB for new files.
- **A 21 MiB probe before anything is saved** — the command stores a 21 MiB file, gets it back, and deletes it. A server that would not return it is refused with a plain message, and nothing is saved.
- **Local reads** — a server started with `--local` answers `getFile` with the path of the file on its own disk. TAS reads that path when it can, and downloads as before when it cannot.
- **`tas bot endpoint --clear` says how many big chunks it leaves behind.** Telegram's hosted server hands out files only up to 20 MB, so those chunks can be read only through a local server. A pool uses the smallest chunk size of its enabled bots, and the recovery point stays under 19 MiB so that a bot token alone still finds it.
- Staging an upload no longer joins the whole pending buffer on every write, which would have made big chunks slow.
- **243 passing tests**, 6 of them new, against a fake Bot API that can behave like the hosted server or the local one.

Not tried against a real local Bot API server or real Telegram: this needs `telegram-bot-api` running, and the cloud cannot reach Telegram.

## [3.4.0] - 2027-01-02

Nothing about the stored format changed. TAS 3.3 lists, downloads, and verifies files that 3.4 uploaded, and rebuilds its index from a 3.4 recovery manifest.

### Added — Recovery from a bot token and a password
- **The newest recovery point is pinned in the chat** — each save pins the new manifest, unpins the old one, and deletes it. A bot cannot read a chat's history, but it can read the pinned message. The manifest also carries the vault's own details (its seal, name, and which bots and chats hold the chunks, never a token). Telegram leaves a small "pinned" line in the chat each time.
- **`tas recover --token <bot token>`** — rebuilds a vault on an empty computer from only a bot token and the password, with no `config.json`. `--more-token` adds the other bots of a pool, `--chat` skips the "say hi to your bot" step, and `--force` replaces an existing vault while keeping the old files beside the new ones.
- **A pool of bots keeps the recovery point with one bot** — it used to land in a randomly chosen bot's chat on every save. It now stays with the bot that held the last one, or else the primary. `tas recover` tries every token it is given.
- **`tas status` and `tas doctor` say whether the recovery point is pinned.** A vault last saved by TAS 3.3 or older has nothing pinned until its next push or `tas index backup`.

### Added — Proof that the files can come back
- **Chunk fingerprints** — every new chunk gets a SHA-256 fingerprint when it is uploaded. It is kept in the index and in the recovery point. Downloads that pass their whole-file hash, and `tas verify --deep`, teach the fingerprints of chunks stored before 3.4.
- **`tas drill`** — reads a random sample of chunks back (20 by default, `--chunks`, `--budget`) and compares each with its fingerprint. Draws are made without replacement inside a 30-day window, so drills add up to one random sample, and TAS says how sure that makes you, for example "95% sure that under 1.0% of the 87,000 fingerprinted chunks are damaged". A chunk that failed is read again at every drill until it matches.
- **`tas drill --census`** asks Telegram whether it still knows every chunk, 8 at a time, without downloading anything. A "not found" answer is asked a second time before it counts.
- **`tas drill --from-zero`** rebuilds the vault in a scratch folder from a bot token and the password alone, opens the smallest file through the rebuilt index, and checks its hash. It also tells you about files that are newer than the recovery point.
- **`tas drill --notify`** sends your chat a short message when something is wrong (`--notify always` also says all clear). It carries counts only, never a file name. `--history` shows the ledger, `--json` prints machine output, and the exit code is 0 for clean, 1 for problems, 2 when the drill could not run.
- **The home screen shows the proof** — the last drill and how much of the vault it vouches for.

### Changed
- **`tas verify` asks Telegram about 8 chunks at a time** instead of one by one, and remembers what it finds, so `tas doctor` and `tas drill` know about chunks Telegram has lost. In a vault of more than 300 files it lists only the files in trouble. `--deep` still downloads, decrypts, and hashes every file.
- **Data that does not shrink skips gzip** — TAS looks at a few slices of a file of 256 KiB or more and stores it as it is when none of them compresses. Measured on a 4 core cloud machine, gzip ran at about 41 MB/s on random data and made it 0.03% larger, and the look takes about 3 ms a file. Formats such as `.jpg` and `.zip` were skipped before.

### Tests
- **237 passing tests**, 73 of them new: the sampling statistics against a brute-force check, fingerprints at upload, resume, and download, the drill's windows and ledger, recovery from a pinned message against a local fake Bot API, and a whole run through the command line (push, drill, wipe, recover, pull, damage, alert).

## [3.3.0] - 2027-01-01

### Added — Time travel
- **`tas mount <path> --at "last tuesday"`** — opens everything as it was at a past moment, as a read-only folder. `tas list` and `tas pull` take `--at` too.
- **`tas restore <path>`** — brings back a deleted file or folder, or with `--at` an older version, without uploading anything. `-o <folder>` downloads the old files instead.
- **`tas history [path]`** — shows old versions. `tas history off` stops keeping them and `tas history clear` forgets them.
- **History in the recovery manifest** — `tas index rebuild` brings old versions back as well. If they do not all fit, the oldest are left out first and `tas doctor` says so.

### Added — A look of its own
- **Seals** — every file is shown with a small coloured mark drawn from its SHA-256, so a changed file looks different in `tas list`, `tas history`, `tas verify`, and everywhere else. Each vault has a larger seal of its own.
- **Upload and download line** — the file name turns into noise as it is encrypted and sent, and back into the name on the way down. Nothing moves when the output is not a terminal.
- **Plain `tas`** — shows the vault, the newest files, and what to type next, instead of the help text.
- **Shorter `tas init`** — three steps, and the bot token is checked before the password is asked.

### Changed
- **Old versions are kept by default** — overwriting a file, or deleting it through a mount, no longer deletes its Telegram messages. `tas delete --hard` erases a file with its old versions.
- **Refused deletions are reported** — Telegram does not let bots delete messages older than 48 hours. TAS used to ignore that silently.
- **Output text is different** — scripts that read it should use `--json`, which did not change. Errors go to stderr now. `NO_COLOR` is respected.

### Fixed
- **Failed rename onto an existing file** — if the recovery manifest could not be updated, the overwritten file was lost. Both files are now put back.
- **File names cannot control the terminal** — escape codes in a stored file name are no longer printed as they are.

## [3.2.0] - 2027-01-01

### Fixed — Telegram connection failures (#8)
- **Slow routes to Telegram connect** — Node before v25.2 gives each address of a host only 250 ms to answer, which makes every request fail with `fetch failed` on a slower route even though `curl` works. TAS now allows 5 seconds.
- **Network failures are retried** — connecting, uploading, and downloading now retry dropped connections, timeouts, DNS failures, and Telegram 5xx answers. These errors were not recognized before, so one dropped connection failed the command.
- **The real reason is shown** — `Invalid bot token` was printed for every failure. TAS now says whether Telegram rejected the token or could not be reached, with the underlying error code.
- **Reconnect after a failure** — a running sync or mount no longer remembers a failed bot connection until it is restarted.

### Added
- **`tas bot set-token [id]`** — saves a renewed @BotFather token without running `tas init` again. It refuses a token of a different bot, because only the original bot can read its stored files.
- **Safer `tas init`** — running it again asks first and keeps a copy of the previous config. It replaces the whole bot pool.
- **Doctor checks each bot** — every bot is tested and reported on its own, and chunks owned by a bot that is no longer configured are reported with the command that adds it back.
- **Tracked and stored counts (#7)** — `tas sync status` shows both and lists tracked files that have no stored copy, for example after `tas delete` or after a file was removed through the mount. `tas sync start --reupload-missing` uploads them again.

### Tests
- **141 passing tests**, including a local Bot API server that drops connections.

## [3.1.1] - 2026-10-08

### Fixed — sync startup regression (#6)
- **Responsive initial scans** — folder discovery now uses asynchronous filesystem calls and file hashing accepts an abort signal, so a large or slow mounted tree no longer blocks Ctrl+C handling.
- **Visible scan work** — startup reports discovered file and directory counts plus verification progress instead of appearing frozen after `Scanning`.
- **Early shutdown handlers** — SIGINT and SIGTERM handlers are installed before resume and the initial scan, and handled shutdowns exit cleanly so `Restart=on-failure` services do not revive them.
- **Single traversal startup** — watcher installation reuses directories collected by the initial scan instead of recursively walking the same tree a second time.
- **Honest watcher failures** — partial `fs.watch` setup now fails startup with the failed directory count and Linux inotify guidance instead of claiming sync is active.
- **Single sync owner** — an owner-only process lock prevents a service or old shell process from running beside another sync engine; `tas sync status` reports the active PID and dead locks recover automatically.

### Tests
- **130 passing tests** include active-scan cancellation, large-folder progress, watcher setup failure, and single-process ownership coverage.

## [3.1.0] - 2026-10-06

### Added — automatic sync recovery (#6)
- **Resume before scan** — `tas sync start` now resumes recoverable `pending_uploads` before its initial folder scan, then rebuilds missing sync state from the completed durable record instead of uploading the same bytes twice. Use `--no-resume` only when recovery must be deferred.
- **Automation-safe resume** — `tas resume --yes` skips the interactive action menu and `tas resume --clear` explicitly removes pending state and staged chunks.
- **Visible recovery state** — `tas sync status` now lists pending logical paths and chunk progress instead of showing only watched folders.
- **Stale staging cleanup** — sync startup removes TAS-owned staging directories that are older than 24 hours and no longer referenced by SQLite. Active and referenced uploads are never pruned.
- **Private password files** — `tas sync start --password-file <path>` makes the shipped systemd service functional without putting the password in the process list. POSIX files must be owner-only.

### Fixed — recovery and data safety
- **One pending owner per logical path** — push, mount, and sync no longer create another staged upload when that path already has interrupted state waiting for recovery.
- **Atomic downloads** — pull and sync-pull write to a private sibling file, verify SHA-256, and only then replace the destination. A network, decryption, or integrity failure leaves the previous local file intact.
- **Contained restore paths** — default pulls and sync restores normalize stored logical paths and refuse any value that could escape the selected destination directory.
- **Metadata-preserving replacements** — replacing a logical path now moves its tags and active share records to the new durable file row instead of silently deleting them through SQLite cascades.
- **Complete resume preflight** — recovery verifies the full chunk set and local staged files before sending a byte, preventing damaged state from creating additional Telegram orphans.
- **Graceful long-running shutdown** — removed the global signal handler that exited before mount, sync, and share could run their own cleanup handlers.
- **Partial share failures** — a streaming error after HTTP headers are sent now destroys the partial response instead of attempting an invalid second status line.
- **Concurrent share limits** — download slots are reserved atomically before streaming and released on failure, so simultaneous requests cannot exceed a one-use or capped share link.
- **Systemd data access** — the service template now grants write access to the actual `~/.tas` state directory.

### Fixed — legacy read recovery (#3)
- **Actionable legacy diagnostics** — `tas doctor` now reports zero-chunk records, incomplete chunk sets, and oversized legacy chunks with the exact recovery path.
- **Safe mount surface** — incomplete index records no longer appear in FUSE mounts, preventing file managers and SMB clients from repeatedly opening entries that cannot be read.
- **Clear read failures** — pull, share, and mount report missing chunks, partial chunk sets, and hosted download-limit failures before starting a download.

### Added — local Bot API configuration
- **`tas bot endpoint`** — configures and verifies a trusted local Bot API endpoint for the selected bot, including migration from v1 or v2 config to v3.
- **`tas index repair`** — inspects incomplete legacy records and can remove only zero-chunk local records after explicit confirmation. Partial records are preserved for manual recovery or an encrypted index rebuild.

### Tests
- **125 passing tests** cover automatic sync recovery, missing-stage preflight, duplicate-pending protection, stale staging cleanup, atomic download failure, contained restore paths, private password files, concurrent share limits, and partial HTTP streams alongside the existing crypto, FUSE, manifest, multi-bot, sync, and database suites.

## [3.0.3] - 2026-09-25

### Fixed — desktop and SMB mount interoperability (#3)
- **Complete directory surface** — FUSE now implements `statfs`, `access`, `opendir`, `releasedir`, flush/sync callbacks, stable inode metadata, and session extended attributes used by Linux file managers and Samba.
- **Secure shared mounts** — `tas mount <path> --allow-other` opts into access by other local users and services. On Linux TAS requires `user_allow_other` in `/etc/fuse.conf`; private single-user mounts remain the default.
- **Usable capacity reporting** — desktop clients receive real local staging-disk statistics rather than an empty or unsupported filesystem response. This is not presented as a Telegram quota.
- **Version consistency** — the CLI banner now matches the package version.

## [3.0.2] - 2026-09-25

### Fixed — Apple Silicon install recovery
- **Optional native source recovery** — if the legacy optional addon fails before TAS can patch it on arm64, postinstall restores only its source without lifecycle scripts, then rebuilds it against the user's installed macFUSE library. Failed rebuilds still leave every non-mount TAS command usable.

## [3.0.1] - 2026-09-25

### Fixed — current macFUSE mount support (#4)
- **System macFUSE build** — TAS no longer accepts the bundled OSXFUSE 3 library. On macOS it detects `/Library/Filesystems/macfuse.fs`, selects the installed `libfuse` headers and library, and rebuilds the optional `fuse-native` addon for the active CPU.
- **Apple Silicon support path** — the rebuilt addon uses macFUSE's supported v2 API surface rather than the legacy binary with no arm64 slice. TAS never installs, replaces, or removes a FUSE kernel extension.
- **Strict runtime guard** — TAS inspects the loaded native addon and refuses mount if it still links to `libosxfuse` or lacks a system-macFUSE build. `tas doctor` then performs the real mount → readdir → unmount smoke test.
- **Install guidance** — macOS requires current macFUSE and Xcode Command Line Tools before TAS is installed. A failed native build leaves push, pull, sync, and share available while mount stays disabled.

## [3.0.0] - 2026-09-24

### Fixed — FUSE and path correctness
- **Nested virtual directory tree (#3)** — sync-style names such as `subdir/file.txt` are now exposed as implicit directories. `readdir()` returns immediate children only; `getattr()` reports parent directories; file operations use exact normalized logical paths instead of fuzzy/basename lookup.
- **Disk-backed FUSE writes** — pending writes use private temp files instead of buffering the entire file in Node.js memory.
- **Safe truncate** — uncached remote content is downloaded before truncation; TAS no longer substitutes an empty buffer and silently destroys the rest of the file.
- **Duplicate-content paths** — migrated away from the legacy `UNIQUE(hash)` constraint, so identical bytes can exist at different logical paths without orphaning Telegram messages.
- **Safe unmount** — replaced interpolated shell commands with `execFileSync()` argument arrays.

### Changed — platform support (#4)
- **macOS mount is explicitly unsupported** in this release. `fuse-native@2.x` targets obsolete OSXFUSE APIs and is not considered compatible with current macFUSE/Apple Silicon. Push, pull, sync, share, and index recovery remain available.
- **Real FUSE diagnostics** — `tas doctor` calls `Fuse.isConfigured()` and, on supported Linux hosts, performs a temporary mount → async `readdir` → unmount smoke test. Importing the JS module alone no longer counts as success.

### Added — multi-bot and recovery
- **Config v3 bot pool** — `tas bot add/list/enable/disable/remove`, stable bot IDs, deterministic per-chunk routing, persisted `bot_id`, safe reads/deletes through the owning bot, and v1/v2 single-bot compatibility.
- **Explicit risk gate** — multi-bot setup requires acknowledgement and warns that it does not guarantee quota, durability, ban avoidance, or Terms compliance and must not be used to evade limits.
- **Encrypted remote manifest** — completed storage mutations publish a gzip-compressed AES-256-GCM manifest for files, chunks, ownership, and tags; ephemeral share tokens are excluded. `tas index backup` refreshes it and `tas index rebuild` authenticates and restores `index.db` while preserving a local backup.
- **Real resumable uploads** — encrypted chunks are staged on disk before network transfer, and normal uploads populate `pending_uploads`/`pending_chunks`. `tas resume` now continues actual interrupted uploads across bots.

### Security and protocol correctness
- **Opaque chunk metadata** — new uploads omit filename and original size from Telegram-visible WAS1 headers, use generic document names, and use opaque captions. Legacy chunks remain readable.
- **Hosted Bot API round-trip safety** — payload chunks are 19 MiB so the full document remains below the documented 20 MB `getFile` download limit. `tas doctor` flags legacy oversized chunks.
- **Serialized per-bot sends** — concurrent sync workers share one bot pool and one send queue per bot instead of bursting through independent client limiters.
- **Honest product claims** — removed “unlimited,” “free forever,” “zero-knowledge,” and “no ban risk” claims. Documentation now states observed metadata, recovery dependencies, Telegram policy risk, and the independent-backup requirement.

### Tests
- Added nested FUSE path integration tests, legacy schema migration tests, multi-bot routing/ownership tests, send-queue concurrency coverage, resumable-state tests, opaque-metadata tests, and encrypted manifest round-trip/rebuild coverage.

## [2.5.0] - 2026-09-17

### Fixed — reliability (failed uploads no longer brick files)
- **Atomic uploads** — `processFile` now deletes the partial `files` row + chunk rows + temp chunk if the pipeline throws, so retrying `tas push` no longer hits a phantom `File already uploaded (duplicate hash)`. DB connection is always closed on failure (was leaked).
- **Foreign keys enforced** — `FileIndex.init()` now sets `PRAGMA foreign_keys = ON` (SQLite disables it per connection), so `ON DELETE CASCADE` for chunks/tags/shares/sync-state actually works. Also sets `busy_timeout = 5000` for concurrent sync workers.
- **Exact-match lookup first** — `findByName`/`findByHash` now try exact match before LIKE fallback, so duplicate filenames resolve deterministically.
- **`tas resume` handles leftovers** — detects pre-2.5 incomplete file rows (`getIncompleteUploads`), offers one-shot cleanup, then resumes legacy `pending_uploads`. Finalize no longer hardcodes `compressed: true` or zero chunk sizes.
- **`tas sync pull` rewritten** — was skipping on mere existence and miscounting across folders. Now skips only when local content hash matches the index, re-pulls modified files, and downloads to the first registered folder.
- **Linux recursive watch** — `fs.watch({ recursive: true })` is macOS/Windows-only; `SyncEngine` now watches every subdirectory individually and picks up newly created subdirs. Previously subfolder changes were silently missed on Linux.
- **Sync no longer ignores dotfiles** — the generic `/^\./` ignore dropped `.env`/SSH keys while the README sells TAS as a secrets vault. Only junk (`.DS_Store`, `.git`, `node_modules`, `~`, `.swp`, `.tmp`) is ignored now.
- **FUSE large files** — `uploadFile` now chunks at 49MB like `tas push` (was single-chunk, so anything >~50MB failed), uploads atomically, cleans up its Telegram messages on failure, and no longer silently no-ops same-content-different-name copies. `rename` overwrites destination cleanly; `truncate` consults the on-disk cache.
- **Share download counting** — count increments after a successful stream (aborted connections no longer burn single-use links) and responses carry `Content-Length`.
- **`tas push <files...>`** — batch uploads with per-file results and a summary line; password verified once.

### Added — adoption (time-to-first-success)
- **Non-interactive `tas init`** — `--token/--chat/--password` flags (plus `TAS_PASSWORD` env). The README's Docker/CI example (`tas init --token … --chat …`) previously referenced flags that didn't exist — now it works.
- **`tas share create --host`** — bind address flag the 2.4.0 changelog already promised (`--host 0.0.0.0` for LAN). Network URL is only printed when actually reachable, with a warning when bound to all interfaces.
- **`tas doctor` checks Telegram** — verifies Bot API connectivity when the token is available (plaintext v1, or v2 with `--password`/`TAS_PASSWORD`); otherwise explains how to enable the check.
- **Honest delete prompts** — default delete says the Telegram copy is retained; `--hard` warns `file_id` blobs can outlive the message.
- **npm discoverability** — added `telegram-bot`, `zero-knowledge`, `end-to-end-encryption`, `offsite-backup`, `file-sharing`, `dropbox-alternative` keywords.

### Tests
- **78/78 passing** (was 71): new `tests/reliability.test.js` covers dotfile ignore rules, exact-match lookup, incomplete-upload detection, and cascade delete.

## [2.4.1] - 2026-06-30

### Security
- **Upgrade `node-telegram-bot-api` 0.66.0 → 1.1.2** — eliminates 9 vulnerabilities (2 critical, 7 moderate) inherited from the legacy `request` dependency: `form-data` CRLF injection, `qs` DoS via memory exhaustion, `tough-cookie` prototype pollution, `uuid` buffer bounds bypass
- **0 vulnerabilities** in full dependency tree after upgrade

### Fixed
- **Broken navigation anchor** — README `Security` nav link had incorrect URL-encoded variation selector (`#%EF%B8%8F-security-model`); corrected to `#-security-model` (matches GitHub's anchor generation algorithm)
- **Missing `node_modules`** — `better-sqlite3` was not resolvable, causing `share`, `sync`, and `tags` test suites to fail with `ERR_MODULE_NOT_FOUND`

### Tests
- **71/71 passing** after all fixes (was 41/71 due to missing dependency)

## [2.4.0] - 2026-06-04


### Security
- **Timing-safe password comparison** — `verifyPasswordHash` now uses `crypto.timingSafeEqual()` instead of `===` for both PBKDF2 and legacy SHA-256 paths, closing a timing side-channel
- **Config file permissions** — `config.json` is now `chmod 600` after creation, preventing other system users from reading your encrypted token and password hash
- **Share server binds to localhost** — Default bind address changed from `0.0.0.0` to `127.0.0.1` so the share server is no longer exposed to your entire LAN out of the box. Use `--host 0.0.0.0` if you need network access

### Fixed
- **Streaming encryption empty-data bug** — `getEncryptStream()` now correctly emits the salt/IV header even when zero bytes are piped through it. Previously, encrypting an empty stream produced malformed output that couldn't be decrypted. The header is now written in `flush()` if `transform()` was never called

### Added
- **31 new tests** — Streaming encryption/decryption (roundtrip, empty data, 1 MB, small-chunk stress, wrong password, truncation, cross-API compat) and WAS1 binary header (roundtrip, Unicode/CJK/emoji truncation, BigInt sizes, boundary values). Test count: 40 → 71
- **Shared download pipeline** — Extracted the triplicated Telegram→Decrypt→Decompress streaming pattern from `index.js`, `server.js`, and `mount.js` into a single reusable `createDownloadPipeline()` in `src/utils/download-stream.js`

### Changed
- **SECURITY.md rewritten** — Corrected PBKDF2 iterations (was 100,000, actual is 600,000), updated supported versions table to include 2.x, documented config v2 encrypted token storage and share server security model
- Internal download code in `index.js`, `server.js`, and `mount.js` now uses the shared pipeline instead of duplicated stream wiring

## [2.3.0] - 2026-05-30

### Added
- Landing page (`docs/index.html`) for GitHub Pages — dark/light theme, responsive, no frameworks
- `tas doctor` — Self-diagnostic command that checks Node.js version, config, database health, disk space, encryption parameters
- `tas verify` — Verify all uploaded files still exist and are intact on Telegram
- JSON output for `tas list --json` and `tas status --json`

### Changed
- README rewritten for Product Hunt — comparison table, collapsible CLI reference, security details table
- Config v2: bot token encrypted at rest with user's password (AES-256-GCM)
- PBKDF2 iterations raised to 600,000 (OWASP 2025 recommendation)

### Fixed
- ARM64 install crash (#1) — fuse-native moved to `optionalDependencies`
- 413 Request Entity Too Large (#2) — chunk size reduced to 49 MB

## [2.0.0] - 2026-02-12

### Added
- **`tas share`** — Temporary encrypted file sharing via local HTTP server
  - Create one-time download links with expiry (`--expire 1h/24h/7d`)
  - Configurable download limits (`--max-downloads`)
  - Dark-themed download page with file info
  - `tas share list` and `tas share revoke` for management
- **FUSE mount** — Mount Telegram storage as a local folder (`tas mount`)
- **Folder sync** — Dropbox-style auto-sync with file watching (`tas sync start`)

### Changed
- Major version bump for new feature set

## [1.2.0] - 2026-01-24

### Added
- Password automation — Use `-p/--password` flag or `TAS_PASSWORD` env var to skip prompts
- Batch operations — Upload multiple files without password prompts for each one
- CI/CD ready — Works with GitHub Actions, GitLab CI, Docker, cron jobs
- Config validation — Better error messages for missing/invalid configuration

### Changed
- All password-required commands now support automated workflows
- Improved config loading with detailed error reporting

## [1.1.0] - 2026-01-21

### Added
- **Progress bars with speed** — See actual MB/s during uploads/downloads
- **`tas search`** — Search files by name or content
- **Resume uploads** — Interrupted uploads can be resumed with `tas resume`
- **Streaming FUSE reads** — Large files no longer buffer entirely in RAM

### Changed
- README rewritten with technical focus (security model, architecture, limitations)

### Fixed
- FUSE mount stability improvements

## [1.0.0] - 2026-01-21

### Added
- Initial release
- AES-256-GCM encryption with PBKDF2 key derivation
- FUSE filesystem mount support
- File tagging system
- Dropbox-style folder sync
- Chunked uploads for files >49MB
