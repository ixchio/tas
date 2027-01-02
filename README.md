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

# more room, from your Google Drive
tas bot add-storage gdrive

# a spot check on what is stored
tas drill

# all of it back, on a new computer
tas recover
```

OneDrive, Dropbox, S3 buckets and plain disks add room the same way.

### The catch

Telegram is not a storage company. It can limit a bot or end your access at any time, and its [Bot Developer Terms](https://telegram.org/tos/bot-developers) restrict using bots as cloud storage. So tas is not a backup: keep another copy of anything you cannot lose.

Files are sealed with AES-256-GCM before they leave your computer, with a key made from your password. Telegram still sees sizes, times and which bot. [What is protected, and what is not](docs/security.md).

### More

[Guide](docs/guide.md) · [More storage](docs/storage.md) · [Recovery](docs/recovery.md) · [Security](docs/security.md) · [Commands](docs/commands.md) · [Automation](docs/automation.md) · [Questions](FAQ.md) · [Changes](CHANGELOG.md)

MIT
