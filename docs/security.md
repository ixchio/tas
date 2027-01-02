# Security

Files are encrypted on your computer, with a key made from your password, before anything is sent. There is no tas server that could see the password or the files. This is client-side encryption. It is not a formally checked zero-knowledge protocol, and it does not hide that you use Telegram, or how much.

To report a vulnerability, see the [security policy](../SECURITY.md).

- [What happens to a file](#what-happens-to-a-file)
- [What Telegram sees](#what-telegram-sees)
- [What is protected, and what is not](#what-is-protected-and-what-is-not)
- [Is this allowed?](#is-this-allowed)

## What happens to a file

A file is compressed when that helps, encrypted, cut into chunks of 19 MiB and sent to your private chat. On the way back every step is checked, and the file gets its real name only when its SHA-256 matches.

| Part | How |
|---|---|
| Encryption | AES-256-GCM, which also rejects anything that was changed |
| Key | PBKDF2-SHA512 with 600,000 rounds, from your password |
| Salt and nonce | 32 and 12 random bytes, new for every file |
| Whole file | SHA-256, compared after every download |
| Each chunk | SHA-256 fingerprint, compared by [the drill](recovery.md#the-drill) |
| Recovery point | compressed and encrypted the same way |
| Bot tokens, drive sign-ins, bucket keys | encrypted with your password in `~/.tas/config.json`, a file only you can read (mode 600) |
| Your password | never stored, only a PBKDF2 hash to check it against |

The list of your files in `~/.tas/index.db` is not encrypted on your own disk.

## What Telegram sees

```
chunk-000000.tas   12.4 MB   caption tas:c1:42:1/2
tas-index.m1       the recovery point, encrypted and pinned
```

It does not see file names, contents or original sizes. It does see which bot and chat you use, when, from which address, how many chunks there are and how big each one is. If you use `tas drill --notify`, it also sees a short message with counts.

Files sent by tas 2.5 or older may still show their name and size there, until you store them again.

Google Drive, OneDrive, Dropbox and buckets get the same encrypted chunks, and see the same kind of things.

## What is protected, and what is not

| If | Then |
|---|---|
| Telegram reads a file | Protected, as long as your password is strong and your computer is clean |
| Telegram watches traffic | Not protected: times, sizes and counts stay visible |
| A download was changed | Noticed, and refused |
| Telegram changes or loses a chunk | Noticed by the drill. tas cannot bring it back |
| Someone steals `config.json` | The tokens in it are encrypted, but they can try passwords against it. A long password is what protects you |
| Someone controls your computer | Not protected |
| Someone gets a share link | They can download until it expires or runs out. Links open only on your own computer unless you change that |

## Is this allowed?

Telegram can restrict or end this use. That bots can send documents is not a permission to store files with them, and not a promise to keep them. The [Bot Developer Terms](https://telegram.org/tos/bot-developers) restrict outside apps that turn Telegram into cloud storage, forbid getting around rate limits, and let Telegram end a bot or an account.

So use tas at your own risk, follow the law and Telegram's terms, do not use several bots to dodge limits, and keep a tested copy of everything somewhere else. Encryption keeps your files private. It does not make the use invisible, and it does not make it allowed.

Do not use tas for the only copy of anything, for business backups, for records you must keep by law, or where you need someone to answer for it.
