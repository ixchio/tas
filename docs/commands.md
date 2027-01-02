# Commands

Every command and flag. `tas <command> --help` prints the same on your computer, with a few more that only tests need. Most commands take `-p, --password`, but `TAS_PASSWORD` is better: a password in a command stays in your shell history.

- [Files](#files)
- [Folder](#folder)
- [The past](#the-past)
- [Sync](#sync)
- [Tags and links](#tags-and-links)
- [Checks](#checks)
- [Recovery](#recovery)
- [Bots and storage](#bots-and-storage)
- [Environment](#environment)

## Files

| Command | What it does |
|---|---|
| `tas init` | set up: bot token, password, a message to your bot |
| `tas init --token T --chat ID` | the same without questions (with TAS_PASSWORD) |
| `tas` | your vault at a glance |
| `tas push <files...>` | encrypt and store |
| `tas push <file> -n <name>` | store under another name |
| `tas pull <name or hash> [output]` | fetch, check and decrypt |
| `tas ls` | list (-l for more, --json for scripts) |
| `tas search <words>` | find by name (-t finds by tag) |
| `tas rm <name or hash>` | remove, still restorable (--hard deletes it from the chat too) |
| `tas resume` | finish interrupted uploads (-y asks nothing, --clear drops them) |
| `tas status` | numbers about the vault (--json) |

`push`, `pull` and `resume` take `--parallel <1-16>`: how many chunks travel at once.

## Folder

| Command | What it does |
|---|---|
| `tas mount <folder>` | the vault as a normal folder |
| `tas mount <folder> --at <when>` | as it was then, read only |
| `tas mount <folder> --allow-other` | let Samba and other users in |
| `tas unmount <folder>` | unmount from another terminal |

## The past

`<when>` is a day, a time or plain words: `2026-12-24`, `"2026-12-24 18:30"`, `yesterday`, `"last tuesday"`, `"3 days ago"`.

| Command | What it does |
|---|---|
| `tas history [path]` | old versions of a file, or the latest changes (--json) |
| `tas restore <path>` | bring back something deleted ("/" is everything) |
| `tas restore <path> --at <when>` | go back to how it was |
| `tas restore <path> -o <folder>` | download the old files there instead |
| `tas ls --at <when>` | the list as it was |
| `tas pull <name> --at <when>` | one file as it was |
| `tas history off` | keep no old versions from now on (on turns it back on) |
| `tas history clear [path]` | forget old versions (--older-than "90 days", --yes) |

## Sync

| Command | What it does |
|---|---|
| `tas sync add <folder>` | watch this folder |
| `tas sync start` | store what is new, then keep watching |
| `tas sync pull` | download everything into the synced folders |
| `tas sync status` | what is done and what waits |
| `tas sync remove <folder>` | stop watching it |

`sync start` takes `--limit 500k` (or `1m`), `--password-file <path>`, `--no-resume` and `--reupload-missing`.

## Tags and links

| Command | What it does |
|---|---|
| `tas tag add <file> <tags...>` | put one or more tags on a file |
| `tas tag remove <file> <tags...>` | take them off again |
| `tas tag list [tag]` | all tags, or the files with one tag |
| `tas share create <file>` | a download link from this computer |
| `tas share list` | links that still work |
| `tas share revoke <token>` | end a link now |

`share create` takes `--expire` (`1h`, `24h`, `7d`; 24 hours unless you say), `--max-downloads` (1), `--port` (3000) and `--host` (`127.0.0.1`; `0.0.0.0` opens it to your network).

## Checks

| Command | What it does |
|---|---|
| `tas doctor` | check the setup, the storage and the list |
| `tas verify` | ask Telegram whether it still has every chunk (downloads nothing) |
| `tas verify --deep` | download, decrypt and compare every file |
| `tas drill` | read a random sample back and compare |

`drill` takes `--chunks <n>` (20), `--budget <size>`, `--census`, `--from-zero`, `--notify [always]`, `--history` and `--json`. See [the drill](recovery.md#the-drill).

## Recovery

| Command | What it does |
|---|---|
| `tas recover` | rebuild the vault from the bot token and the password |
| `tas index backup` | save a fresh recovery point now |
| `tas index rebuild` | rebuild a lost list, when config.json is still there |
| `tas index repair` | show entries that were never complete |

`recover` takes `--token`, `--more-token` (again for each other bot), `--chat`, `--api-url` and `--force`. `index rebuild` takes `--force`. `index repair` takes `--remove-zero-chunk` and `--yes`.

## Bots and storage

| Command | What it does |
|---|---|
| `tas bot list` | every storage, with its ID |
| `tas bot space` | room in each storage |
| `tas bot add-storage <type>` | gdrive, onedrive, dropbox, s3 or folder |
| `tas bot relogin [id]` | sign in to a drive again |
| `tas bot add` | another Telegram bot (experimental; --accept-risk for scripts) |
| `tas bot set-token [id]` | a renewed token for the same bot |
| `tas bot disable <id>` | no new chunks there, old ones stay readable |
| `tas bot enable <id>` | new chunks go there again |
| `tas bot remove <id>` | refuses while stored files depend on it |
| `tas bot endpoint <url>` | use your own Bot API server (--bot, --chunk-size, --clear) |

| `add-storage` | Flags |
|---|---|
| all | `--name` |
| `gdrive` | `--client-id`, `--client-secret`, `--login browser` or `device`, `--refresh-token`, `--redirect-port` |
| `onedrive` | `--client-id`, `--login browser` or `device`, `--refresh-token`, `--redirect-port` |
| `dropbox` | `--client-id`, `--login browser` or `code`, `--refresh-token`, `--redirect-port` |
| `s3` | `--endpoint`, `--bucket`, `--access-key`, `--secret-key`, `--region`, `--prefix`, `--virtual-host` |
| `folder` | `--path` |

`relogin` takes the same sign-in flags, and also `--new-app` and `--force`. [More storage](storage.md) explains each one.

## Environment

| Variable | What it sets |
|---|---|
| `TAS_PASSWORD` | the password, so nothing asks for it |
| `TAS_DATA_DIR` | where the settings and the list live, instead of `~/.tas` |
| `TAS_TMP_DIR` | where chunks wait while they are sent, instead of a folder in the data directory |
| `TAS_PARALLEL` | chunks at once for every command, from 1 to 16 |
| `TAS_BOT_TOKEN` | the bot token for `tas recover` |
| `TAS_CLIENT_ID`, `TAS_CLIENT_SECRET` | the app for Google Drive, OneDrive or Dropbox |
| `TAS_S3_ACCESS_KEY`, `TAS_S3_SECRET_KEY` | the keys for a bucket |
| `NO_COLOR` | plain output |
