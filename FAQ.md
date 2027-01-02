# Questions

**Is the space unlimited?**
No. Telegram gives you no amount you can count on, no promise to keep anything, and no way to get it back. Keep another copy.

**Can Telegram end this?**
Yes, at any time, and its terms restrict this kind of use. More in [Is this allowed?](docs/security.md#is-this-allowed)

**What can Telegram see?**
Which bot and chat you use, when, and how big each chunk is. Not the names, contents or original sizes. Files stored by tas 2.5 or older may still show their name and size. [The full list](docs/security.md#what-telegram-sees).

**What if I forget the password?**
Then the files cannot be opened again. Nobody can reset it, so keep it somewhere safe.

**What if my computer is gone?**
Install tas on another one and run `tas recover`. It needs the bot token and your password. [Recovery](docs/recovery.md).

**How do I know my files are still there?**
Run `tas drill`. It reads a random sample back, compares it and tells you how sure that makes you. It says what is true today, not what Telegram does tomorrow. [The drill](docs/recovery.md#the-drill).

**Can I use one vault on two computers?**
Not at the same time. Each computer keeps its own list, and the last one to save replaces the recovery point. Give the second one its own bot.

**Can I add Google Drive or other storage?**
Yes: Google Drive, OneDrive, Dropbox, S3 buckets and plain folders, all used as one. [More storage](docs/storage.md).

**What should I use for a real backup?**
[restic](https://restic.net) or [rclone](https://rclone.org), on storage that someone is paid to keep.

**Do more bots make it safer or faster?**
No. They spread the chunks, and every one of them is still Telegram's. tas does not use them for speed, and they are not a way around limits. [More than one bot](docs/storage.md#more-than-one-bot).

**Why are chunks 19 MiB?**
A bot may send bigger files than it may fetch. Telegram hands back up to 20 MB, so tas stays under that. With your own Bot API server they can be [much bigger](docs/storage.md#bigger-chunks).

**An upload was cut off. What now?**
Run `tas resume`. `tas sync start` does it by itself. Until then the encrypted chunks wait in the data directory, which is why they take up space. `tas resume --clear` drops them.

**Why does sync read everything when it starts?**
It compares the folder with its list, so that a file you changed while it was off is not missed.

**Does the mount work on a Mac?**
It is built for current macFUSE. Install that and the Xcode Command Line Tools before tas, then run `tas doctor`. Use the mount when its test passes.

**I can see the mount, but not through Samba.**
A mount is private to you until you open it. See [A normal folder](docs/guide.md#a-normal-folder).

**Old files cannot be read.**
Some early versions sent chunks that are too big for Telegram to hand back. [How to read them](docs/recovery.md#files-from-very-old-versions).

**Is it zero-knowledge?**
Your files are encrypted before they leave your computer, and there is no tas server. But nobody has formally checked it, and it does not hide that you use Telegram, or how much. [Security](docs/security.md).
