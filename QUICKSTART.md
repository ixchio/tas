# Quick start

```bash
npm install -g @nightowne/tas-cli
tas init
tas push taxes.pdf
tas pull taxes.pdf
```

`tas init` asks for a bot token (in Telegram message [@BotFather](https://t.me/BotFather) and send `/newbot`), a password, and a message to your new bot.

Telegram can limit or end a bot at any time, and its [Bot Developer Terms](https://telegram.org/tos/bot-developers) restrict using bots as cloud storage. tas is not a backup, so keep another copy.

Everything else is in the [guide](docs/guide.md).
