# Recovery

Two questions matter for stored files: can you get them back when your computer is gone, and how do you know before that day? `tas recover` answers the first, `tas drill` the second.

- [On a new computer](#on-a-new-computer)
- [The recovery point](#the-recovery-point)
- [The drill](#the-drill)
- [Only the list is lost](#only-the-list-is-lost)
- [Files from very old versions](#files-from-very-old-versions)

## On a new computer

You need the bot token and your password. Nothing else.

```bash
npm install -g @nightowne/tas-cli
tas recover
```

tas asks for the token (in @BotFather send `/mybots`, pick your bot, choose API Token), then for any message to your bot so it can find the chat, then for the password. It finds the recovery point pinned in the chat, opens it, and your files are listed again. Their contents stay in Telegram until you pull them.

- It never replaces a vault that is already there, unless you add `--force`. Even then it keeps the old files beside the new ones.
- **Several bots:** give every token, the others with `--more-token`. One of the bots holds the recovery point, and each can read only its own chunks.
- **Drives, buckets and folders:** add them again with `tas bot add-storage`. Their keys are never kept in Telegram.

Try it before you need it, in a folder of its own:

```bash
TAS_DATA_DIR=~/.tas-test tas recover
```

Only look around in there. A push from it would replace the recovery point of your real vault.

## The recovery point

After every change tas encrypts its list (names, sizes, tags, old versions, fingerprints and where each chunk is), sends it to the chat and pins it. Bot tokens and share links are never in it. Telegram shows a small "pinned" line each time, without a sound.

A bot cannot read back through a chat, but it can read the pinned message. That is why the token and the password are enough.

`tas status` and `tas doctor` say whether the newest recovery point is pinned. Some chats refuse pins. tas tells you, and then you need to keep a copy of `~/.tas/config.json` yourself. The same goes for a vault last saved by tas 3.3 or older: nothing is pinned until the next push or `tas index backup`.

## The drill

Telegram promises nothing about the files it holds, so tas checks. Every chunk gets a SHA-256 fingerprint when it is sent, and the drill reads a random sample back and compares.

```bash
tas drill                            # read 20 random chunks back, about 380 MB
tas drill --chunks 100 --budget 2G   # read more, but stop at about 2 GB
tas drill --census                   # ask Telegram about every chunk, download nothing
tas drill --from-zero                # rebuild the vault in a scratch folder from token and password, and open a file
tas drill --notify                   # message your chat if something is wrong
tas drill --history                  # earlier drills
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

**What it tells you.** Drills work in rounds of 30 days. Within a round no chunk is drawn twice, so all its drills add up to one random sample. For a big vault the answer is a sentence like "95% sure that under 1.0% of the 87,000 fingerprinted chunks are damaged". About 300 clean chunks are enough for that, and about 460 for 99%. A small vault is read completely and then starts a new round. Running `tas drill --notify` every night builds it up by itself.

**What it does not.** It cannot promise that Telegram keeps your files tomorrow, and it cannot bring a lost chunk back. A single lost file is easily missed by a sample, so use `--census` as well, which asks about all of them.

- A chunk that did not match is read again at every drill. Until it matches or you store the file again, the drill keeps failing and `tas doctor` says so.
- The message to your chat carries numbers only, never a file name, because Telegram can read it. The names are on your screen.
- Chunks stored before 3.4 have no fingerprint. Each drill learns a few of them, and `tas verify --deep` learns them all. They count from the next round on.
- In scripts use `--json`. The exit code is 0 for clean, 1 for problems, and 2 when the drill could not run.

## Only the list is lost

If `index.db` is gone or broken and `config.json` is still there:

```bash
tas index rebuild
```

`tas index backup` saves a fresh recovery point whenever you like.

## Files from very old versions

Some early versions of tas sent chunks that Telegram accepts but does not hand back to a bot, because they are over 20 MB. `tas doctor` lists them. To read them you need your own Bot API server:

```bash
tas bot endpoint http://127.0.0.1:8081 --bot primary
tas doctor
```

It sees the bot token and all traffic, so use only a server you run yourself.

`tas index repair` shows entries that were never complete. With `--remove-zero-chunk` it removes, after asking, those that have no chunks at all. A mounted folder hides incomplete files instead of failing on them.
