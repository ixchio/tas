# TAS 3 FAQ

## Is storage unlimited or guaranteed?

No. Telegram gives TAS no storage quota, retention SLA, durability promise, or recovery service. Keep another tested copy.

## Can Telegram restrict or ban this use?

Yes. A documented upload method is not a guarantee that a cloud-storage-style application is permitted. Telegram's current [Bot Developer Terms](https://telegram.org/tos/bot-developers) restrict divergent cloud-storage use cases and rate-limit circumvention. Multi-bot mode does not remove that risk.

## Why are chunks 19 MiB when uploads allow more?

The hosted Bot API documents a larger upload allowance than its `getFile` download allowance. TAS keeps the payload at 19 MiB plus its 64-byte public routing header so newly uploaded chunks remain below the documented 20 MB read limit.

## How do I read old chunks that exceed 20 MB?

Run `tas doctor` first. If it reports oversized legacy chunks, operate a local Telegram Bot API server and configure the bot that owns those chunks with `tas bot endpoint http://127.0.0.1:8081 --bot primary --password "$TAS_PASSWORD"`. The server receives the bot token and file traffic, so use one you administer. `tas index repair` identifies old records with no or incomplete chunk metadata.

## What metadata can Telegram see?

For new TAS 3 uploads, file content, user filename, original size, and remote recovery manifest contents are encrypted or omitted from public chunk fields. Telegram still observes bot/chat identity, timing, IP/network information, chunk count, encrypted sizes, message IDs, and generic TAS protocol captions. TAS 2.x chunks may contain filenames and original sizes in their legacy headers/captions.

## Is TAS zero-knowledge?

TAS uses client-side AES-256-GCM and has no hosted TAS service, but it is not a formally analyzed zero-knowledge protocol and does not hide traffic metadata. Use a strong unique password and protect the local machine.

## What happens if `index.db` is lost?

Run `tas index rebuild`. It downloads and authenticates the latest encrypted remote manifest referenced by `config.json`. Recovery still requires the password, config pointer, owning bot, and manifest message.

## What if the whole computer is lost, config included?

Since TAS 3.4 the newest recovery manifest is pinned in your chat with the bot. On a new computer run `tas recover --token <bot token>` and type your password: TAS reads the pinned message, opens it, and writes a new `config.json` and `index.db`. If the vault used several bots, add `--more-token` for each; the recovery point is kept by one of them (the primary, unless you moved it) and TAS tries every token you give. A vault last saved by TAS 3.3 or older has nothing pinned until its next push or `tas index backup` (`tas status` says whether it is pinned), so keep its `config.json` until then.

## How do I know my files can still come back?

Run `tas drill`. It reads a random sample of chunks back from Telegram and compares each with the SHA-256 fingerprint taken when it was uploaded, then says how sure that makes you. `tas drill --census` asks Telegram whether it still knows every chunk, and `tas drill --from-zero` rebuilds the vault in a scratch folder from only a bot token and the password, and opens a file. None of this promises that Telegram keeps your files; it tells you what is true today. Chunks uploaded before 3.4 have no fingerprint yet: the drill learns some of them each time, and `tas verify --deep` learns them all.

## Do I need to run `tas resume` after every failed sync upload?

No, since TAS 3.1. `tas sync start` resumes valid staged uploads before its initial scan and repairs the matching local sync state after completion. Damaged staging is reported without sending more chunks. Use `tas resume` for an interactive view, `tas resume --yes` for scripts, or `tas resume --clear` when you intentionally want to discard pending work.

## Why are temporary chunks still on disk?

They are the durable state that makes upload recovery possible. Completed uploads remove their chunks immediately. Sync startup also prunes TAS-owned staging directories that are unreferenced by SQLite and older than 24 hours; it does not touch active, referenced, or unrelated directories.

## Why does sync spend time scanning after resume?

Resume restores the Telegram upload and durable index entry. TAS still verifies the current local tree before watching it so files changed during an interruption are not marked as synced incorrectly. Version 3.1.1 reports discovery and verification counts during this work and handles Ctrl+C immediately. If watcher setup exceeds the filesystem or Linux inotify limit, startup fails with a concrete error instead of silently leaving directories unwatched.

## Does multi-bot mode provide redundancy?

No. Each chunk has one owning bot. TAS records that bot so reads and deletes route correctly, but all bots remain controlled by Telegram. A disabled bot stays configured for old chunks; removal is refused while chunks or the manifest depend on it.

## Does mount work on macOS?

Yes with current macFUSE, Xcode Command Line Tools, and a locally rebuilt native addon. TAS never installs or replaces macFUSE; its install hook selects the system `libfuse` and compiles the optional addon for the active CPU. Run `tas doctor` before use. If the real mount/readdir/unmount smoke test does not pass, do not mount data.

## Why can I list a mount locally but not open its Samba share?

FUSE mounts are private to the mounting user by default. Add `user_allow_other` to `/etc/fuse.conf`, then mount with `tas mount /mnt/tg-drive --allow-other`. TAS keeps this opt-in because it grants other local users and services access subject to Unix permissions. Version 3.0.3 also implements the filesystem statistics, directory handles, sync operations, and extended attributes expected by desktop and SMB clients.

## Can I store bigger chunks than 19 MiB?

Yes, with a local Telegram Bot API server that you run yourself (`telegram-bot-api --local`, from Telegram). Run `tas bot endpoint http://127.0.0.1:8081 --chunk-size 256M` and new files are cut into chunks of that size, up to 512 MiB, which means far fewer messages and calls. The trade: a file stored this way can only be read through a local Bot API server, because Telegram's hosted one hands out files up to 20 MB. TAS stores and returns a 21 MiB test file first, and refuses the setting if the server cannot. This has not been tried against a real Telegram server yet.

## Can I add Google Drive or other cloud storage for more room?

Yes, two ways. Any S3-compatible bucket (Google Cloud Storage, Backblaze B2, Cloudflare R2, Wasabi, AWS S3, MinIO): `tas bot add-storage s3 --endpoint <url> --bucket <name> --access-key <id>`. For Google Drive, OneDrive or Dropbox, point a folder at the directory their desktop app syncs: `tas bot add-storage folder --path ~/GoogleDrive/tas`. New chunks are then spread over Telegram and the extra storage, and every check and read goes to the right one. Buckets are paid storage, and none of this has been tried against a real service yet. The recovery point stays in Telegram, so on a new computer you run `tas recover` and then add the storage again.
