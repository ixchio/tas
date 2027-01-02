<p align="center">
  <img src="assets/demo.gif" alt="TAS — Telegram as Storage CLI demo" width="680">
</p>

<h1 align="center">📦 TAS</h1>

<h3 align="center">
  Encrypted file transport for data you already keep backed up.<br>
  <strong>Local index. Verifiable restores. Explicit provider risk.</strong>
</h3>

<p align="center">
  <a href="https://github.com/ixchio/tas/actions/workflows/ci.yml"><img src="https://github.com/ixchio/tas/actions/workflows/ci.yml/badge.svg" alt="CI Status"></a>
  <a href="https://www.npmjs.com/package/@nightowne/tas-cli"><img src="https://img.shields.io/npm/v/@nightowne/tas-cli?color=cb3837&label=npm&logo=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@nightowne/tas-cli"><img src="https://img.shields.io/npm/dm/@nightowne/tas-cli?color=blue&label=downloads&logo=npm" alt="Monthly Downloads"></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/license-MIT-brightgreen.svg" alt="License: MIT"></a>
  <a href="https://github.com/ixchio/tas/stargazers"><img src="https://img.shields.io/github/stars/ixchio/tas?style=social" alt="GitHub Stars"></a>
  <a href="https://github.com/ixchio/tas/network/members"><img src="https://img.shields.io/github/forks/ixchio/tas?style=social" alt="GitHub Forks"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen?logo=node.js" alt="Node.js >= 18">
  <img src="https://img.shields.io/badge/encryption-AES--256--GCM-blueviolet?logo=shield" alt="AES-256-GCM">
  <img src="https://img.shields.io/badge/tests-303%20passing-success" alt="303 Tests Passing">
</p>

<p align="center">
  <a href="QUICKSTART.md"><strong>📚 Quick Start</strong></a> &nbsp;•&nbsp;
  <a href="FAQ.md">FAQ</a> &nbsp;•&nbsp;
  <a href="#why-tas">Why TAS?</a> &nbsp;•&nbsp;
  <a href="#-features">Features</a> &nbsp;•&nbsp;
  <a href="#-security-model">Security</a> &nbsp;•&nbsp;
  <a href="#-cli-reference">CLI Docs</a> &nbsp;•&nbsp;
  <a href="#-docker--cicd">Docker / CI</a> &nbsp;•&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

---

> **TAS 3.4** — One `npm install`, one `tas init`, then `tas push yourfile.pdf`. TAS encrypts content locally and sends round-trip-safe chunks through the Bot API. It is experimental transport, not a durable backup service: Telegram can limit, remove, or terminate access. Keep an independent backup.

---

## What TAS Is

TAS is a local-first CLI for moving encrypted file blobs through your own Telegram bots. Its SQLite index lives on your machine; content is encrypted before upload; completed mutations publish an encrypted recovery manifest you can use to rebuild the index. The newest one is pinned in your chat with the bot, so a bot token and your password are enough to rebuild the vault on a new computer, and `tas drill` reads a sample of your chunks back to show that they are still intact.

> **Operating boundary.** TAS is not unlimited storage, a backup guarantee, or a Telegram-supported cloud drive. Telegram provides no TAS quota, retention SLA, recovery service, or account guarantee. Its [Bot Developer Terms](https://telegram.org/tos/bot-developers) also restrict external apps that diverge into cloud-storage use cases. Use TAS only for data that already has an independent backup.

---

## What It Looks Like

![tas push, tas and tas history in a terminal](docs/terminal.png)

The mark beside each file is its **seal**, drawn from the SHA-256 of its contents. The same bytes give the same seal; change the file and the seal changes with it. Your vault has a larger one of its own, made during `tas init`. While a file uploads, its name turns into noise, because that is all Telegram gets to see.

---

## How It Works

**TAS** compresses, encrypts (AES-256-GCM), chunks, and uploads files to private bot chats. Your password stays local. Content, filenames, original sizes, and the recovery manifest are encrypted or omitted from Telegram-visible chunk metadata. Telegram still sees bot/chat identity, timing, chunk count, and encrypted sizes.

```
  Your Machine                                    Telegram Cloud
┌─────────────────────────────┐               ┌──────────────────────────┐
│                             │               │                          │
│  tas push secret.tar.gz     │──→ gzip ──→   │   🔒 Encrypted Blob #1   │
│  tas mount ~/cloud          │──→ AES-256 ──→│   🔒 Encrypted Blob #2   │
│  tas sync start             │──→ chunk ──→  │   🔒 Encrypted Blob #3   │
│                             │               │   (Private Bot Chat)     │
│  tas pull secret.tar.gz     │←── decrypt ←──│                          │
│  (SHA-256 verified)         │←── decomp  ←──│   ← Stream on demand     │
│                             │               │                          │
└─────────────────────────────┘               └──────────────────────────┘
         SQLite Index                         Remote Bot Messages
```

---

## ⚡ Quick Start

**Three commands to try it. Keep another copy of every file.**

```bash
# 1. Install globally
npm install -g @nightowne/tas-cli

# 2. Connect your Telegram bot (guided wizard — takes ~60 seconds)
tas init

# 3. Start using it
tas push secret.pdf          # Encrypt + compress + upload
tas pull secret.pdf          # Download + decrypt + verify
tas list                     # See everything you've stored
```

> **Need a Telegram bot?** Open Telegram → search `@BotFather` → `/newbot` → copy the token. That's it.

---

## Why TAS?

TAS is for people who want a small, inspectable command-line transport rather than another account, dashboard, or opaque sync daemon. It makes the important state visible and keeps the recovery path in your hands.

- **A local source of truth.** The index is SQLite, paths are exact, and nested directories behave consistently in sync and FUSE.
- **A recovery story you can rehearse.** TAS writes an authenticated, encrypted remote manifest after completed changes and pins the newest one in the chat. `tas recover` rebuilds the vault on an empty computer from a bot token and your password, and `tas drill --from-zero` does that in a scratch folder, so you find out whether it works before you need it.
- **Proof you can read.** Every new chunk has a SHA-256 fingerprint. `tas drill` reads a random sample back and says, in one sentence, how sure that makes you that the chunks are still what you uploaded.
- **A clean automation surface.** Push, pull, search, tags, sync, and JSON output work from a shell, cron job, or CI runner.
- **Deliberate multi-bot routing.** Each chunk records its owner, so a pool is inspectable and reversible instead of a hidden round-robin trick.
- **No false promise.** The product is precise about the provider boundary: Telegram is not your storage vendor, and multi-bot mode is not a way around its rules.

---

## 🔥 Features

### 🗂️ Mount as a Local Folder (FUSE)

Use Telegram storage exactly like a USB drive — drag and drop, open in any app.

```bash
tas mount ~/cloud            # Mount your Telegram storage as ~/cloud
ls ~/cloud                   # Browse your encrypted files normally
cp report.pdf ~/cloud/       # Drop files in — auto-encrypted and uploaded
tas unmount ~/cloud          # Clean unmount when done
```

> **Native FUSE is verified, not assumed:** Linux needs `fuse`/`libfuse-dev`. macOS uses current macFUSE and rebuilds the optional native addon against the installed system library on first install. Install Xcode Command Line Tools before TAS, then run `tas doctor`; mount is available only when its real mount → readdir → unmount smoke test passes.

Desktop file managers work with the normal private mount. Samba and other services run under a different local identity, so shared access must be enabled explicitly:

```bash
# Add this exact line to /etc/fuse.conf first: user_allow_other
tas mount /mnt/tg-drive --allow-other
```

`--allow-other` exposes the mount to other local users subject to Unix permissions. Do not enable it on an untrusted multi-user host.

---

### 🕰️ Time Travel

TAS keeps the old version when a file changes or is deleted, so you can open your files as they were on any day since.

```bash
tas mount ~/tuesday --at "last tuesday"     # Everything as it was, as a read-only folder
tas restore photos                          # Bring a deleted folder back
tas restore notes.md --at "3 days ago"      # Go back to an older version
tas restore / --at 2026-12-24 -o ./backup   # Download the old files instead
tas history notes.md                        # See every old version of a file
```

Restoring does not upload anything: the old encrypted chunks are still on Telegram, and TAS points at them again. A day without a clock time means the end of that day. History starts when you first run a version with this feature, and TAS warns you when you ask for a time before that.

Prefer not to keep old versions? `tas history off` stops it, and `tas history clear` forgets the ones already kept. This is not protection against a Telegram ban: the old versions live in the same chats as the current files.

---

### 🔄 Auto-Sync Folders (Dropbox-style)

Register a local folder and TAS watches it. Any new or changed file is automatically encrypted and uploaded.

```bash
tas sync add ~/Documents        # Register ~/Documents for auto-sync
tas sync start                  # Resume interrupted work, then start watching
tas sync pull                   # Pull all synced files back down
tas sync status                 # See what's queued / synced / pending
```

`sync start` resumes staged uploads before its initial scan, so a restart does not create another copy of the same upload. Discovery and verification counts remain visible on large or slow mounted folders, and Ctrl+C works during startup as well as watch mode. An owner-only process lock prevents two sync engines from running against the same TAS data directory; `tas sync status` reports the active PID. TAS also refuses to claim an active watcher when the filesystem or Linux inotify limit rejected any directory. Use `--no-resume` to defer recovery. For a service account, `--password-file ~/.config/tas/password` reads a one-line file that must be mode `600` on POSIX systems.

---

### 🤖 Experimental Multi-Bot Pool

TAS can distribute new chunks deterministically across multiple bots and records the owning bot on every chunk. Disabled bots remain configured for reads; a bot cannot be removed while indexed chunks or the recovery manifest depend on it.

```bash
tas bot add --name archive-2       # Interactive token/chat setup + risk acknowledgement
tas bot list                       # IDs, state, chat, and dependent chunk counts
tas bot disable archive-2          # Stop new writes; old chunks remain readable
tas bot enable archive-2
tas bot remove archive-2           # Refuses unless no data depends on it
tas bot set-token archive-2        # Save a renewed @BotFather token for the same bot
tas bot endpoint http://127.0.0.1:8081 --password "$TAS_PASSWORD"  # Use a local Bot API server for legacy reads
tas bot endpoint --chunk-size 256M --password "$TAS_PASSWORD"       # Store new files in 256 MiB chunks (server needs --local)
```

> **Use at your own risk.** Multiple bots do not guarantee more quota, durability, ban avoidance, or Terms compliance. Do not use this feature to evade Telegram limits. All bots remain under Telegram's control, so this is distribution—not redundancy.

### 🧯 Index Recovery

Every completed storage mutation publishes a gzip-compressed, AES-256-GCM-authenticated manifest containing the file/chunk mapping, tags, chunk fingerprints, and the vault's own details (its seal, name, and which bots and chats hold the chunks, never a token). Ephemeral share tokens are deliberately excluded. The latest pointer is stored in `config.json`, and since 3.4 the newest manifest is also **pinned in your chat with the bot**.

```bash
tas index backup                 # Publish a fresh encrypted recovery point
tas index rebuild                # Authenticate and rebuild index.db (needs config.json)
tas recover --token <bot token>  # Rebuild the whole vault on an empty computer
tas index repair                 # Inspect incomplete legacy index records
```

A bot cannot read a chat's history, but it can read the chat's pinned message. So a bot token and your password are enough: `tas recover` finds the pinned recovery point, opens it with your password, and writes a fresh `config.json` and `index.db`. A pool of bots keeps the recovery point with one bot (the primary, unless you moved it), so give that bot's token, or all of them with `--more-token`: TAS tries each, and every bot of the vault needs its token to read its own chunks. It never overwrites an existing vault unless you add `--force`, and then it keeps the old files beside the new ones.

```bash
TAS_DATA_DIR=~/.tas-new tas recover --token 123456:ABC...   # asks for your password, or set TAS_PASSWORD
```

Each time TAS saves the index, Telegram leaves a small "pinned" line in the chat. That is expected, and pins never make a sound. `tas status` and `tas doctor` say whether the newest recovery point is pinned. A vault last saved by TAS 3.3 or older has nothing pinned until its next push or `tas index backup`, so keep its `config.json` until then. Some chats may refuse pins; TAS then says so and recovery needs `config.json` as before.

### ⚡ Fast Transfers

One connection to Telegram or a drive is often slower than your line, so TAS sends and fetches chunks several at a time. How many each storage takes at once:

| | Uploading | Downloading |
|---|---|---|
| Telegram bot | 3 | 4 |
| Google Drive | 3 | 4 |
| OneDrive, Dropbox | 2 | 3 |
| Bucket (S3) | 4 | 6 |
| Folder | 1 | 2 |

- **A push** sends a file's chunks together, each storage with its own crew, so a slow one never holds back a quick one. Each chunk is written down the moment it arrives, so a push that stops half way resumes from whatever had gone.
- **A pull** fetches the next chunks while the first are being decrypted, within about 128 MB of memory, and hands them over in order. `tas mount` and share links read the same way.
- **Telegram's rules stay.** Sends still start at least a second apart, and when Telegram asks to slow down (429) TAS waits as long as it said and sends one file at a time from then on. This is not a way around any limit, and extra bots are not used for speed.
- **`--parallel n`** on `tas push`, `tas pull` and `tas resume` sets how many at once for each storage (1 to 16); `TAS_PARALLEL=n` does the same for everything, sync and mount included. `--parallel 1` is the old one-at-a-time way. A speed limit keeps a push to one chunk at a time. After a big transfer TAS says how many went together and how fast.

How much faster depends on what is slow. If each connection is slow but your line has room (often so with Telegram and with far-away servers), a 45 MB file goes about twice as fast, and a large file up to the numbers above. If one chunk already fills your line, nothing changes and nothing gets slower. Measured against a fake server that gives each connection 1.4 MB/s up and 0.8 MB/s down: 35 s became 18 s for the push and 60 s became 26 s for the pull. Against one whose whole line is 1.4 MB/s up and 0.8 MB/s down, so that one chunk already fills it, nothing changed: 35 s and 60 s before, 35 s and 58 s after. Not yet measured against the real Telegram or Google.

### ☁️ Storage Beyond Telegram

Chunks can also go to Google Drive, Dropbox, OneDrive, a bucket or a folder, routed the same way as bots. Add as many as you like and the pool is all of them together; `tas mount` still shows one folder:

```bash
# Google Drive, OneDrive, Dropbox: sign in once, tas keeps only a token (encrypted with your password)
tas bot add-storage gdrive                       # asks for the client ID and secret (the secret stays hidden), then opens the sign-in
tas bot add-storage onedrive --client-id <id>
tas bot add-storage dropbox  --client-id <id>
tas bot add-storage dropbox  --client-id <id> --login browser   # one click, once the redirect address below is registered
tas bot space                        # room left in each, and the total of what the services state

# Google Cloud Storage, Backblaze B2, Cloudflare R2, Wasabi, AWS S3, MinIO
tas bot add-storage s3 --endpoint https://storage.googleapis.com --bucket my-vault \
    --access-key GOOG1E... --name gcs          # the secret key is asked, or set TAS_S3_SECRET_KEY

# A folder: USB disk, NAS, or the folder Google Drive / OneDrive / Dropbox syncs
tas bot add-storage folder --path ~/GoogleDrive/tas --name drive
tas bot list
```

Google, Microsoft and Dropbox only let an app sign people in if the app is registered with them. That is free and takes a few minutes. tas ships no shared app on purpose: yours is yours, so no one else's limits or outages reach you. Register it once and pick how to sign in:

| | Register | Sign in (default) | `--login browser` needs |
|---|---|---|---|
| Google Drive | Google Cloud console: enable the Drive API, publish the consent screen (in "Testing" Google ends the sign-in after 7 days and only listed test users can sign in), create an OAuth client of type "Desktop app" (a "Web application" client gives `redirect_uri_mismatch`) | type a code at google.com/device (client type "TVs and Limited Input devices"). If Google refuses that type, tas switches to the browser by itself | client type "Desktop app" |
| OneDrive | Azure "App registration" for personal accounts, platform "Mobile and desktop applications", public client flows on | type a code at microsoft.com/link | redirect address `http://localhost` |
| Dropbox | Dropbox "App console", access "App folder" | open a link, paste the code back | redirect address `http://localhost:53682/` (Dropbox wants the port exact; `--redirect-port` changes it) |

`--login browser` prints a link. You sign in there and the page sends you back to tas on this computer, so nothing is typed or pasted. `--login device` and `--login code` pick the other ways. tas asks for the narrowest access each offers: only files it created in Google Drive, only its own app folder in OneDrive and Dropbox. Dropbox and OneDrive take chunks up to 150 MB and 250 MB. Uploads to Drive count against that Drive's quota, and `tas bot space` shows it.

tas stores and reads back a test file before it saves anything. New chunks are spread over Telegram and every added storage, and `verify`, `drill`, pulls and mounts find each chunk where it went. The recovery point stays in Telegram, so after `tas recover` you add the storage again (its keys are never in Telegram). Google Drive has been used on a real account (browser sign-in, a 45 MB file spread over Telegram and Drive, read back byte for byte). OneDrive, Dropbox and buckets are so far tested only against fake servers that check the sign-in and the calls. Remember you pay for what a bucket holds.

**When a sign-in ends.** Google gives an app that is still in "Testing" 7 days, a person can revoke the access at the provider, and an app's secret can be replaced. tas then says so (`The sign-in to Google Drive has ended. Run tas bot relogin gdrive ...`) instead of a bare "HTTP 400", and `tas bot relogin [id]` signs in again under the same ID, so what is stored there is readable again. It refuses a sign-in that cannot see the chunks tas stored there (another Google account finds an empty drive; `--force` saves it anyway). `--new-app` enters a new app ID and secret. Keep the app you made for tas: a drive shows tas only the files that its own app stored, so a different app may see an empty folder. While the consent screen is in Testing, expect to run it about once a week, or publish the consent screen to remove the limit. `tas bot disable <id>` stops new chunks going to a drive and keeps its old ones readable.

## 🔬 Vault Drill

Telegram makes no promise about the chunks it holds, so TAS checks instead of hoping. Since 3.4 every new chunk gets a SHA-256 fingerprint when it is uploaded, kept in the index and in the recovery point. `tas drill` reads a random sample of chunks back, compares each one with its fingerprint, and says how sure that makes you.

```bash
tas drill                            # read 20 random chunks back (about 380 MB) and compare
tas drill --census                   # also ask Telegram whether it still knows every chunk (nothing is downloaded)
tas drill --from-zero                # also rebuild the vault from a bot token and the password alone, in a scratch folder, and open a file
tas drill --chunks 100 --budget 2G   # read more, but stop at about 2 GB
tas drill --notify                   # if something is wrong, send your chat a message: counts only, never a file name
tas drill --history                  # the ledger of earlier drills
tas drill --json                     # machine output. Exit code 0: clean, 1: problems, 2: could not run
```

```
  Vault drill  3 chunks in the vault

  biopsy     3 matched their fingerprint
             20.0 MB read in 1.3s
  census     Telegram still knows all 3 chunks
  from zero  rebuilt in a scratch folder from the token and password alone: 2 files, opened notes.txt (5.9 KB) and its hash matched
             recovery point saved just now

  Every one of the 3 fingerprinted chunks was read back this window and matched.

  Nothing wrong found

  ·····························█  last 30 days
```

- **One sample, built up over a month.** Draws are made without replacement inside a window of 30 days, so all the drills of a window add up to one random sample. In a big vault the answer is a sentence such as "95% sure that under 1.0% of the 87,000 fingerprinted chunks are damaged". About 300 clean chunks give that for 1%, and about 460 give 99%. A nightly `tas drill --notify` in cron builds it up by itself; a small vault is read through completely and then starts over.
- **A problem stays a problem.** A chunk that did not match is read again at every drill, and the drill keeps failing (exit code 1, and `tas doctor` says so) until it matches again or you store the file again.
- **What it does not prove.** It does not say Telegram will keep your files tomorrow. A chunk outside the sample can still be damaged, and a single lost file is rarely in a sample, so use `--census`, which asks Telegram about every chunk without downloading anything. Chunks stored before 3.4 have no fingerprint: each drill reads a few of them to learn theirs (checking the size and header against the index), and they count from the next window. `tas verify --deep` fingerprints whole files at once.
- **The alert is short on purpose.** Telegram reads that message, so it says how many chunks are in trouble and never which files. The names are on your screen.

### Legacy chunk recovery

Older TAS releases wrote chunks that the hosted Bot API can upload but cannot download through `getFile`. `tas doctor` reports those chunks and incomplete index records. Mounts hide incomplete entries instead of returning repeated read errors.

For a self hosted Telegram Bot API server, configure the bot that owns the legacy chunks after the server is running:

```bash
tas bot endpoint http://127.0.0.1:8081 --bot primary --password "$TAS_PASSWORD"
tas doctor --password "$TAS_PASSWORD"
```

The endpoint receives the bot token and file traffic, so it must be a server you administer. `tas index repair --remove-zero-chunk` removes only local records with no chunk metadata after confirmation. It leaves partial records untouched for manual recovery or `tas index rebuild`.

---

### 🔗 Expiring Share Links

Generate time-limited, download-limited share links. Recipients get a clean dark-themed download page. **Your password is never shared — files are decrypted on-the-fly by the local server.**

```bash
tas share create report.pdf --expire 24h --max-downloads 5
# → http://localhost:3000/d/a1b2c3d4e5f6...

tas share create backup.tar.gz --expire 1h --max-downloads 1  # Burn-after-read
tas share list                  # See active links with expiry info
tas share revoke a1b2c3d4       # Revoke instantly, anytime
```

---

### 🏷️ Tags & Full-Text Search

```bash
tas tag add report.pdf work Q4 finance
tas tag add keys.env secrets production
tas search "report"             # Search by filename pattern
tas search -t work              # All files tagged "work"
tas search -t secrets           # Quickly find your credentials
```

---

### 🩺 Self-Diagnostics

```bash
tas doctor
# ✓ Node.js 20.11.0
# ✓ Config v3 (encrypted multi-bot token set)
# ✓ Database: 42 files, 1.3 GB total across 28 chunks
# ✓ Disk space: 50 GB free (32% used)
# ✓ Encryption: AES-256-GCM · PBKDF2-SHA512 · 600,000 iterations (OWASP 2025)
# ✓ FUSE runtime: mount → readdir → unmount passed
# ✓ Telegram connectivity: 2/2 bots OK
# ✨ All systems go!
```

---

### 🤖 Built for Automation — CI/CD, Docker, Cron

TAS is fully scriptable. No interactive prompts needed when `TAS_PASSWORD` is set.

```bash
# Environment-based automation
export TAS_PASSWORD="your-password"
export TAS_DATA_DIR="/custom/path"

# Pipe to jq
tas list --json | jq '.[].filename'
tas list --json | jq '.[] | select(.size > 1000000)'  # Files > 1MB

# GitHub Actions backup step
tas push db-backup-$(date +%Y%m%d).sql.gz

# cron: nightly backup at 2am
0 2 * * * TAS_PASSWORD=$SECRET tas push /var/backups/db.tar.gz

# JSON machine output everywhere
tas status --json
tas list --json
```

---

## 🐳 Docker & CI/CD

```dockerfile
FROM node:20-alpine

RUN npm install -g @nightowne/tas-cli

ENV TAS_PASSWORD=""
ENV TAS_DATA_DIR="/data"

VOLUME ["/data"]

CMD ["tas", "status"]
```

```yaml
# .github/workflows/backup.yml
name: Nightly Backup

on:
  schedule:
    - cron: '0 2 * * *'

jobs:
  backup:
    runs-on: ubuntu-latest
    steps:
      - name: Install TAS
        run: npm install -g @nightowne/tas-cli

      - name: Push backup
        env:
          TAS_PASSWORD: ${{ secrets.TAS_PASSWORD }}
          TAS_DATA_DIR: ${{ runner.temp }}/tas-data
        run: |
          tas init --token ${{ secrets.TELEGRAM_BOT_TOKEN }} --chat ${{ secrets.TELEGRAM_CHAT_ID }}
          tar czf backup-$(date +%Y%m%d).tar.gz ./important-data/
          tas push backup-$(date +%Y%m%d).tar.gz
```

---

## 🛡️ Security Model

TAS applies **client-side authenticated encryption**. TAS has no hosted service that receives your password, but this is not a formal zero-knowledge protocol and it does not hide all traffic metadata from Telegram.

| Layer | Implementation | Standard |
|---|---|---|
| **Cipher** | AES-256-GCM (authenticated encryption) | NIST FIPS 197 |
| **Key Derivation** | PBKDF2-SHA512, **600,000 iterations** | OWASP 2025 |
| **Salt** | 32 bytes, `crypto.randomBytes()` — unique per file | No rainbow tables |
| **IV/Nonce** | 12 bytes, `crypto.randomBytes()` — unique per file | No nonce reuse |
| **Auth Tag** | 16 bytes GCM tag — any tampered bit = instant rejection | Tamper detection |
| **Bot Tokens** | Encrypted independently at rest in `config.json` | Config v3 |
| **Password Verification** | `crypto.timingSafeEqual()` on both PBKDF2 and legacy paths | Timing-safe |
| **Config Permissions** | `chmod 600 config.json` on creation | No world-readable secrets |
| **Recovery Manifest** | gzip + AES-256-GCM; authenticated before SQLite import | Remote index recovery |
| **Integrity** | SHA-256 hash verified on completed downloads | Detects mismatch/corruption |
| **Chunk fingerprints** | SHA-256 of every stored chunk, kept in the index and the encrypted recovery point | `tas drill` detects changed or lost chunks |
| **Share Server** | Binds `127.0.0.1` by default, XSS-escaped, RFC 6266 filenames | LAN-safe |

### What Telegram Actually Sees

```
chunk-000000.tas  —  12.4 MB  —  caption: tas:c1:42:1/2
tas-index.m1      —  encrypted recovery point, pinned  —  caption: tas:m1
```

New uploads expose no user filename or original size in the document name, caption, or public WAS1 routing header. Telegram can still observe encrypted size, chunk count, timing, bot/chat identity, IP/network data, and message identifiers. Files uploaded by TAS 2.5 and older may still expose filename/size metadata until re-uploaded. Telegram also sees that one message is pinned (the recovery point, encrypted) and the short alert that `tas drill --notify` sends, which holds counts and no file name.

### Threat Model

| Threat | Mitigated? | How |
|---|---|---|
| Telegram reads plaintext content | Mitigated | AES-256-GCM, assuming a strong password and uncompromised client |
| Telegram observes traffic metadata | Not mitigated | Bot/chat, timing, encrypted sizes, and chunk counts remain visible |
| Someone steals `config.json` | Partly mitigated | Tokens are encrypted; an offline password attack is still possible |
| Tampered download | Mitigated | GCM authentication plus final SHA-256 verification |
| Telegram changes or loses a chunk | Detected, not prevented | Fingerprints and `tas drill` notice it; TAS cannot bring back a chunk Telegram no longer has |
| Local machine compromise | Not mitigated | A process with password/filesystem access can read plaintext and tokens |
| Share link exposure | Limited | Localhost default, expiry, and download limits; the local server decrypts content |

---

## 🔄 Reliability

Reliability mechanisms implemented by TAS (not an SLA):

| Feature | Implementation |
|---|---|
| **Exponential Backoff** | Auto-retry with jitter on Telegram 429 errors and network timeouts |
| **Rate Limiting** | A few sends may be on the way at once per bot (3 by default), but each starts at least a second after the one before, and a 429 makes TAS wait as long as Telegram asked and send one at a time; parallel TAS processes and Telegram's dynamic limits still apply |
| **Integrity Verification** | Downloads are written to a private sibling file, SHA-256 verified, then atomically moved into place |
| **Resume Uploads** | Network-stage chunks are persisted in SQLite; `tas sync start` resumes them automatically and `tas resume --yes` is available for scripts |
| **Staging Cleanup** | Sync startup removes unreferenced TAS staging directories only after they are 24 hours old |
| **Index Recovery** | Authenticated encrypted remote manifest, pinned in the chat; `tas recover` rebuilds a vault from a bot token and the password, `tas index rebuild` restores file/chunk ownership |
| **Vault Drill** | Random samples read back and compared with upload-time SHA-256 fingerprints, a census of every chunk, and a rebuild from nothing, all recorded in a ledger |
| **Graceful Shutdown** | SIGINT/SIGTERM handled; staged chunks and SQLite WAL reduce partial-state risk |
| **Self-Diagnostics** | Checks config/database/chunk limits, all bots, and a real native FUSE smoke mount |

---

## 📋 CLI Reference

<details>
<summary><strong>Core Commands</strong></summary>

```bash
tas init [--token T --chat ID --password PW]  # 🚀 Wizard, or fully non-interactive for CI/Docker
tas push <files...> [--parallel n]  # ⬆️  Encrypt + compress + upload (batch supported; chunks go several at a time)
tas pull <file|hash> [--parallel n] # ⬇️  Download + decrypt + verify (chunks are fetched ahead, several at a time)
tas list [-l] [--json]            # 📋 List all stored files
tas delete <file|hash>            # 🗑️  Remove, restorable while history is on (--hard erases it)
tas restore <path> [--at <when>]  # 🕰️  Bring back a file or folder (-o downloads it instead)
tas history [path] [--json]       # 🕰️  Show old versions and recent changes
tas history on|off                # 🕰️  Keep old versions (default) or stop
tas history clear [path] [--older-than "90 days"]  # 🕰️  Forget old versions
tas list|pull ... --at <when>     # 🕰️  List or download as it was then
tas status [--json]               # 📊 Storage stats & database health
tas search <query> [-t tag]       # 🔍 Find by filename or tag
tas resume                        # 🔄 Inspect and resume interrupted uploads
tas resume --yes                  # 🔄 Resume without an interactive action menu
tas resume --clear                # 🧹 Remove pending state and staged chunks
tas verify                        # ✅ Ask Telegram about every chunk, 8 at a time (nothing is downloaded)
tas verify --deep                 # ✅ Download/decrypt/hash every file (slow and bandwidth-heavy); also fingerprints old chunks
tas drill [--census] [--from-zero]  # 🔬 Read a sample back, say how sure that makes you (--chunks, --budget, --notify, --history, --json)
tas doctor                        # 🩺 Full system health check
tas index backup                  # 🧯 Publish encrypted recovery manifest (pinned in the chat)
tas index rebuild                 # 🧯 Restore index.db from that manifest
tas recover --token <token>       # 🧯 Rebuild your vault on a new computer from a bot token and the password
tas index repair                  # 🧯 Inspect incomplete legacy index records
tas bot add|list|enable|disable|remove  # 🤖 Manage experimental bot pool
tas bot set-token [id]           # 🤖 Replace a bot's token (default: primary)
tas bot relogin [id]             # ☁️ Sign in again to a drive whose sign-in ended (same ID, files stay readable)
tas bot add-storage gdrive|onedrive|dropbox|s3|folder  # ☁️ Add a drive, bucket or folder to the pool (see Storage beyond Telegram)
tas bot endpoint <url>            # 🤖 Set a local Bot API endpoint (add --chunk-size 256M for big chunks)
```

</details>

<details>
<summary><strong>Mount & Sync</strong></summary>

```bash
# FUSE Mount (Linux/libfuse or macOS/current macFUSE)
tas mount <path>                  # Mount Telegram storage as a local folder
tas mount <path> --at "yesterday" # Read-only view of a past moment
tas mount <path> --allow-other    # Opt in to Samba/service access
tas unmount <path>                # Clean unmount

# Dropbox-style Folder Sync
tas sync add <folder>             # Register folder for auto-sync
tas sync start                    # Auto-resume pending uploads, then watch
tas sync start --no-resume        # Start without processing pending uploads
tas sync start --password-file <path> # Read a private one-line password file
tas sync pull                     # Download all synced files locally
tas sync status                   # Show sync queue, tracked and stored counts
tas sync start --reupload-missing # Upload tracked files whose stored copy is gone
```

</details>

<details>
<summary><strong>Share & Tags</strong></summary>

```bash
# Expiring Share Links
tas share create <file> [--expire 1h|24h|7d] [--max-downloads N] [--host 0.0.0.0] [--port 3000]
tas share list                    # Active links with expiry countdown
tas share revoke <token>          # Instantly revoke a share

# File Tagging
tas tag add <file> <tag> [tag2...]
tas tag remove <file> <tag>
tas tag list [tag]                # List all tags, or files with a specific tag
```

</details>

<details>
<summary><strong>Environment Variables</strong></summary>

```bash
TAS_PASSWORD="..."          # Skip password prompts (CI/CD, cron, Docker)
TAS_DATA_DIR="/custom/path" # Override default ~/.tas data directory
```

</details>

---

## 🏗️ Architecture

```
src/
├── cli.js                    # Commander-based CLI — all commands defined here
├── index.js                  # Core streaming upload/download pipeline
├── manifest.js               # Encrypted remote index backup/rebuild, pinned in the chat
├── recover.js                # Rebuild a vault from a bot token and the password
├── proof/
│   ├── drill.js              # Sampling windows, ledger, proof summary
│   ├── bound.js              # Exact upper limit on the share of damaged chunks
│   └── census.js             # Parallel "does Telegram still know this chunk?"
├── uploads/resume.js         # Non-interactive resume + stale staging cleanup
├── crypto/
│   └── encryption.js         # AES-256-GCM + PBKDF2-SHA512 (600k iterations)
├── db/
│   └── index.js              # SQLite index: files, chunks, tags, shares, sync
├── telegram/
│   ├── client.js             # Bot API wrapper — retry + serialized send queue
│   └── pool.js               # Stable per-chunk multi-bot routing
├── fuse/
│   └── mount.js              # FUSE filesystem — mount Telegram as a local folder
├── share/
│   └── server.js             # HTTP server — expiring encrypted share links
├── sync/
│   └── sync.js               # fs.watch folder watcher — Dropbox-style auto-sync
└── utils/
    ├── download-stream.js     # Shared Telegram→Decrypt→Decompress pipeline
    ├── compression.js         # Smart gzip (skips known compressed formats and data that will not shrink)
    ├── chunker.js             # 19 MiB payloads + metadata-free public WAS1 headers
    ├── logical-path.js        # Portable exact paths + virtual directory tree
    ├── progress.js            # Terminal progress bars with MB/s + ETA
    ├── throttle.js            # Bandwidth limiter (stream transform)
    ├── branding.js            # ASCII art + version display
    └── cli-helpers.js         # Password management + config resolution
```

**Tech stack:** Node.js 18+ · better-sqlite3 · node-telegram-bot-api · fuse-native · Commander · Chalk · Ora · Inquirer

---

## 💡 Perfect For

| Use Case | Example |
|---|---|
| 📄 **Personal document vault** | Taxes, contracts, scans, receipts — encrypted |
| 🔑 **Secrets & credentials** | `.env` files, SSH private keys, API tokens |
| 🗝️ **Password manager sync** | KeePass `.kdbx`, 1Password vaults, Bitwarden exports |
| 📦 **Code project backups** | Git bundles, build artifacts, config files |
| 🎬 **Private media archive** | Photos, videos, music — encrypted & searchable |
| 🔗 **Ephemeral file sharing** | Burn-after-read links with download limits |
| 💾 **Offsite backup** | Nightly database dumps, system configs via cron |
| 🤖 **CI/CD artifacts** | Store build outputs, test reports, deployment keys |

**Not appropriate for:** the only copy of any data, mission-critical/business backups, regulated retention, team storage, or workloads that require an SLA. Telegram can remove messages or terminate access without giving TAS a recovery channel.

---

## ❓ Is This Allowed? (The Legal Question)

### Can Telegram restrict or terminate this use?

**Yes.** The Bot API supports sending documents, but that technical capability is not permission or a storage guarantee. Telegram's current [Bot Developer Terms](https://telegram.org/tos/bot-developers) explicitly restrict external applications that diverge into cloud-storage use cases, prohibit circumventing rate limits, and allow bot/account termination. TAS cannot promise that one bot—or a multi-bot pool—will remain available.

Use TAS only at your own risk, do not use multiple bots to evade limits, follow all applicable laws and Telegram terms, and keep a tested independent backup. Encryption protects content confidentiality; it does not make the usage invisible or policy-compliant.

---

## ⚠️ Good to Know

| | |
|---|---|
| 📌 **Not a replacement for backups** | Telegram can purge old messages. Use TAS alongside, not instead of, real backup solutions. |
| 📌 **19 MiB payload chunks** | Hosted Bot API uploads permit more, but `getFile` documents only 20 MB downloads. TAS stays below the read limit. |
| 📌 **Multi-bot is experimental** | It distributes chunks and preserves ownership mapping; it is not redundancy or ban protection. |
| 📌 **macOS needs a native build** | Install current macFUSE and Xcode Command Line Tools before installing TAS. `tas doctor` must pass its real FUSE smoke test before you mount data. |
| 📌 **Recovery needs a pin or config** | Since 3.4 a bot token and your password are enough, as long as the last save pinned the recovery point in the chat (`tas status` says so). A vault last saved by an older TAS still needs `config.json`, password, manifest message, and owning bot. |
| 📌 **Drills download data** | A plain `tas drill` reads 20 chunks, about 380 MB. Use `--chunks` and `--budget` to read less. |
| 📌 **Old versions are kept** | Changed and deleted files stay on Telegram, encrypted, until you run `tas history clear`. Bots cannot delete messages older than 48 hours, so some may have to be deleted by hand in the bot's chat. |
| 📌 **Internet required** | Telegram-backed — offline access requires files pulled locally first. |

---

## 🛠️ Development

```bash
git clone https://github.com/ixchio/tas
cd tas && npm install

npm test               # Run all 303 tests (crypto, history, paths, recovery, drills, downloads, FUSE, sync, shares)
npm test -- --watch    # Watch mode for active development
```

**Test coverage:** streaming encrypt/decrypt roundtrips · cross-API compat (buffer↔stream) · automatic resume and damaged staging · atomic download failures · private password files · truncation/corruption paths · Unicode filenames · WAS1 headers · FUSE and SMB compatibility · recovery from a pinned message, sampling statistics, and a full push, drill, wipe, recover, pull run against a local fake Bot API

PRs welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

---

## 🌟 Contributing

TAS is open source and contributions are genuinely appreciated:

- 🐛 **Found a bug?** [Open an issue](https://github.com/ixchio/tas/issues) — include `tas doctor` output
- 💡 **Have a feature idea?** [Start a discussion](https://github.com/ixchio/tas/discussions)
- 🔧 **Want to contribute code?** Fork → branch → PR → 🎉
- ⭐ **Just want to help?** A GitHub star dramatically increases discoverability

---

## 📄 License

MIT — use it, fork it, ship it, sell it. Do whatever you want with it.

---

## Related Projects

If TAS fits your workflow, you might also find these useful:

- [rclone](https://github.com/rclone/rclone) — rsync for cloud storage (dozens of backends)
- [restic](https://github.com/restic/restic) — encrypted, deduplicated backup program
- [age](https://github.com/FiloSottile/age) — simple, modern file encryption tool
- [magic-wormhole](https://github.com/magic-wormhole/magic-wormhole) — encrypted file transfer between machines

---

<p align="center">
  <sub>Built with ☕ and stubbornness by <a href="https://github.com/ixchio">@ixchio</a></sub><br>
  <sub>If TAS saved you money, a ⭐ on GitHub is the best way to say thanks — it helps others find the project.</sub><br><br>
  <a href="https://github.com/ixchio/tas/stargazers">
    <img src="https://img.shields.io/github/stars/ixchio/tas?style=for-the-badge&logo=github&label=Star%20TAS&color=ffd700" alt="Star TAS on GitHub">
  </a>
</p>
