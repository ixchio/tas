<p><img src="assets/tas.svg" width="128" alt=""></p>

# tas

Encrypted file storage in your own Telegram chat.

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/hero-still.webp">
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.webp">
  <img src="assets/hero-light.webp" width="616" alt="Left, what you see: passport.jpg, taxes-2026.pdf, goa-sunset.mov and thesis.docx, each with its own coloured mark. Right, what Telegram sees: grey static and the name chunk-000000.tas, four times.">
</picture>
</p>

`tas push` encrypts a file on your computer and leaves it in a private chat with your own bot. `tas pull` brings it back and checks every byte. There is no tas account and no tas server.

The mark beside a file is drawn from its contents. Same mark, same bytes.

### Start

```bash
npm install -g @nightowne/tas-cli
tas init
tas push taxes.pdf
tas pull taxes.pdf
```

`tas init` takes a minute: get a bot token from [@BotFather](https://t.me/BotFather), choose a password, say hi to your bot.

### Then

```bash
# everything as a normal folder
tas mount ~/cloud

# a file as it was last Tuesday
tas restore notes.md --at "last tuesday"

# a folder that stores itself
tas sync add ~/Documents

# a spot check on what is stored
tas drill

# all of it back, on a new computer
tas recover
```

### Out of room? Plug in Google Drive

Telegram and your Google Drive, used as one big vault. Files are encrypted first, so Google gets the same grey static Telegram does.

**If you are a genius,** here is the command:

```bash
tas bot add-storage gdrive \
    --login browser
```

**If you are a normal human,** it just asked for a client ID and a secret and you said "a what?". Five minutes, once:

1. Open Google's [Personal mode page](https://console.cloud.google.com/auth/overview/personal). Pick **Desktop app**, accept the terms, press **Continue**. Copy the ID and the secret. The secret is shown once, so don't blink.
2. [Turn on the Drive API](https://console.cloud.google.com/apis/enableflow;apiid=drive.googleapis.com) in that same project. Yes, you made an app for Drive and Drive still wants an invitation.
3. Run the command above. Paste both (the secret stays hidden and out of your shell history), open the link it prints and say yes with the same Google account.

Now go count your new gigabytes:

```bash
tas bot space
```

A free Google account brings up to 15 GB, shared with Gmail and Photos. A bigger plan brings all of it. tas only sees the files it made, so your 4,000 screenshots are none of its business.

**Google logged you out?** Rude, and fixable. Same storage, same files, fresh sign-in:

```bash
tas bot relogin gdrive --login browser
```

No Personal mode for you, or no browser on that machine? [The long way](docs/storage.md#google-drive) works too. OneDrive, Dropbox, S3 buckets and plain disks [plug in the same way](docs/storage.md).

### The catch

Telegram is not a storage company. It can limit a bot or end your access at any time, and its [Bot Developer Terms](https://telegram.org/tos/bot-developers) restrict using bots as cloud storage. So tas is not a backup: keep another copy of anything you cannot lose.

Files are sealed with AES-256-GCM before they leave your computer, with a key made from your password. Telegram still sees sizes, times and which bot. [What is protected, and what is not](docs/security.md).

### More

[Guide](docs/guide.md) · [More storage](docs/storage.md) · [Recovery](docs/recovery.md) · [Security](docs/security.md) · [Commands](docs/commands.md) · [Automation](docs/automation.md) · [Questions](FAQ.md) · [Changes](CHANGELOG.md)

MIT
