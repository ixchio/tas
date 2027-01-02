# Guide

What tas does day to day. For more room see [More storage](storage.md), for a lost computer see [Recovery](recovery.md), for every flag see [Commands](commands.md).

<img src="../assets/demo.gif" width="680" alt="tas push, tas and tas pull in a terminal">

- [Install](#install)
- [Set up](#set-up)
- [Store and get back](#store-and-get-back)
- [A normal folder](#a-normal-folder)
- [Time travel](#time-travel)
- [Sync](#sync)
- [Tags and search](#tags-and-search)
- [Share links](#share-links)
- [Speed](#speed)
- [When something goes wrong](#when-something-goes-wrong)

## Install

```bash
npm install -g @nightowne/tas-cli
```

Needs Node.js 18 or newer. It is tested on Linux with Node 18, 20 and 22.

Only `tas mount` needs more, and it has to be there before you install tas:

- **Linux:** `fuse` and `libfuse-dev` (`sudo apt install fuse libfuse-dev`).
- **macOS:** current macFUSE and the Xcode Command Line Tools. tas builds its small native part against the macFUSE you have. It never installs or replaces macFUSE.

`tas doctor` mounts a test folder, reads it and unmounts it again. Use the mount once that passes.

## Set up

```bash
tas init
```

It asks for three things:

1. **A bot token.** In Telegram open [@BotFather](https://t.me/BotFather), send `/newbot` and copy the token.
2. **A password.** It encrypts every file before it leaves your computer. Nobody can reset it, so keep it somewhere safe.
3. **A message to your bot.** That private chat becomes your vault. Do not delete messages in it.

The list of your files lives in `~/.tas` on your computer (`TAS_DATA_DIR` moves it). An encrypted copy of it, the recovery point, stays pinned in the chat.

Use a vault from one computer at a time. Each computer keeps its own list, and the last one to save replaces the recovery point. Give a second computer its own bot.

## Store and get back

```bash
tas push taxes.pdf passport.jpg      # one file or several
tas ls                               # what you have
tas pull taxes.pdf                   # back into this folder
tas pull taxes.pdf ~/Desktop/t.pdf   # or under another name
tas rm taxes.pdf                     # out of the list, and still restorable
tas rm --hard taxes.pdf              # out of the chat too, with its old versions
```

![tas push, tas and tas history in a terminal](terminal.png)

The mark beside a file is its **seal**, drawn from the SHA-256 of its contents. The same bytes give the same seal, and a changed file gets a new one. Your vault has a larger seal of its own. While a file uploads, its name turns into noise, because that is all Telegram gets.

- `tas push` takes files, not folders. For folders use [the mount](#a-normal-folder) or [sync](#sync).
- `tas push` never writes over a stored file that has other contents. Store it under another name with `-n`, or remove the old one first.
- A big file travels in pieces of 19 MiB, called chunks. That keeps each one under the 20 MB that Telegram hands back to a bot.
- A push that stopped half way continues with `tas resume`.
- `tas rm --hard` does what it can. Telegram does not let a bot delete messages older than 48 hours, so those stay in the chat, encrypted, until you delete them there by hand. It may also keep a copy of what was deleted.

## A normal folder

```bash
tas mount ~/cloud
```

Everything you stored is now in `~/cloud`, for any app. What you copy in is encrypted and sent, and what you open is fetched and checked. Press Ctrl+C to unmount. `tas unmount ~/cloud` frees the folder from another terminal.

The mount is private to you. For Samba or another service, add the line `user_allow_other` to `/etc/fuse.conf` and run:

```bash
tas mount /mnt/cloud --allow-other
```

That opens it to other users of the computer, within the usual file permissions. Leave it off on a computer you share with people you do not trust.

## Time travel

When a file changes in the mounted or a synced folder, or is deleted anywhere, tas keeps the old version.

```bash
tas history notes.md                          # every old version of a file
tas restore notes.md --at "3 days ago"        # go back to one
tas restore photos                            # bring back a deleted folder
tas mount ~/tuesday --at "last tuesday"       # everything as it was, read only
tas restore / --at 2026-12-24 -o ./christmas  # or download it all as it was
```

Restoring uploads nothing: the old chunks are still in the chat, and tas points at them again. A day without a time means the end of that day. History starts the day you first ran tas 3.3 or newer, and tas says so when you ask for an earlier moment.

`tas history off` stops keeping old versions, and `tas history clear` forgets the ones you have. Old versions live in the same chat as everything else, so they are no protection if Telegram closes it.

## Sync

```bash
tas sync add ~/Documents
tas sync start
```

tas stores what is in the folder, then watches it and stores every change until you press Ctrl+C. `tas sync pull` brings everything down again, for example on a new disk, and `tas sync status` shows where it stands.

- It continues interrupted uploads first, so a restart never makes a second copy. `--no-resume` skips that.
- Only one sync runs for each vault. `tas sync status` names the one that does.
- If the system cannot watch every folder (the inotify limit on Linux), it stops and says so.
- `--limit 1m` keeps it to 1 MB a second. `--reupload-missing` stores files again whose stored copy is gone.

To run it in the background, see [Automation](automation.md#as-a-service).

## Tags and search

```bash
tas tag add taxes.pdf money 2026
tas search tax          # by name
tas search -t money     # by tag
```

## Share links

```bash
tas share create taxes.pdf --expire 1h --max-downloads 1
```

tas prints a link to a small download page on your own computer. It works while the command runs, until it expires or the downloads are used up. The file is decrypted on your side, so your password is never shared.

By default only this computer can open the link. `--host 0.0.0.0` opens it to your network. It is plain HTTP, so put a proxy with TLS in front before you use it any wider. `tas share list` shows the links, and `tas share revoke` ends one.

## Speed

One connection to Telegram or a drive is often slower than your line, so tas moves several chunks of a file at once:

| | Up | Down |
|---|---|---|
| Telegram bot | 3 | 4 |
| Google Drive | 3 | 4 |
| OneDrive, Dropbox | 2 | 3 |
| S3 bucket | 4 | 6 |
| Folder | 1 | 2 |

`--parallel n` on `tas push`, `tas pull` and `tas resume` changes that for each storage, from 1 to 16. `TAS_PARALLEL=n` does it for everything, sync and mount included. A download holds about 128 MB in memory at most.

It helps when each connection is slow and your line has room. Against a test server that gives each connection 1.4 MB/s up and 0.8 MB/s down, a 45 MB file went up in 18 s where it took 35 s before, and came down in 26 s where it took 60 s. When one chunk already fills your line, nothing changes: 35 s and 58 s against a server with those speeds for the whole line. It has not been measured against the real Telegram or Google.

Telegram's rules stay as they are. Sends start at least a second apart, and when Telegram says to slow down, tas waits as long as it asked and sends one chunk at a time from then on. Extra bots are not used for speed.

## When something goes wrong

Start with `tas doctor`. It checks the settings, the list, the bots, the mount and the disk, and says what to do about each problem.

```bash
tas doctor
tas resume          # finish uploads that were cut off
tas verify          # ask Telegram about every chunk, without downloading
tas verify --deep   # download, decrypt and compare every file
```

What tas does by itself:

- **A slow or broken connection:** it tries again, waiting longer each time.
- **An upload cut off half way:** every chunk that arrived is written down, and the rest is sent when you resume.
- **A damaged download:** the file is checked against its SHA-256 before it gets its real name, so you never find a broken one in its place.
- **Leftovers on the disk:** sync clears upload folders that nothing uses any more, once they are a day old.

To find out whether your files would survive a lost computer, see [Recovery](recovery.md).
