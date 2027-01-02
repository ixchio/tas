# Automation

Every command runs without questions once it knows the password.

- [Passwords](#passwords)
- [JSON and exit codes](#json-and-exit-codes)
- [Cron](#cron)
- [As a service](#as-a-service)
- [Docker](#docker)
- [GitHub Actions](#github-actions)

## Passwords

```bash
export TAS_PASSWORD='your password'
```

Every command reads it. `tas sync start` also takes `--password-file`, a file with one line that only you can read:

```bash
install -m 600 /dev/null ~/.tas-password
nano ~/.tas-password
tas sync start --password-file ~/.tas-password
```

A server can be set up without questions too:

```bash
tas init --token "$BOT_TOKEN" --chat "$CHAT_ID"
```

`tas bot list` on a computer that is already set up shows the chat ID. In a private chat it is the same for all your bots, once you have written to each of them. All environment variables are in [Commands](commands.md#environment).

**One vault, one computer at a time.** The last one to save replaces the recovery point. Give a server or a CI job its own bot.

## JSON and exit codes

`tas ls`, `tas history`, `tas status` and `tas drill` take `--json`:

```bash
tas ls --json | jq -r '.[] | select(.original_size > 1000000) | .filename'
```

Commands exit with 0 when they worked and 1 when they did not. To check the vault from a script use `tas drill --census`: 0 is clean, 1 is a problem, 2 means it could not run. `tas verify` only prints what it finds and exits with 0 either way.

## Cron

`tas push` does not write over a file that has other contents, so put the date in the name:

```bash
0 2 * * *  TAS_PASSWORD="$(cat ~/.tas-password)" tas push /var/backups/db-$(date +\%F).sql.gz
0 4 * * *  TAS_PASSWORD="$(cat ~/.tas-password)" tas drill --notify
```

The second line reads a few chunks back every night and sends your chat a message only when something is wrong. Cron knows few folders, so use the full path that `which tas` prints if it cannot find tas.

## As a service

The repository has a systemd unit for `tas sync start` in [`systemd/`](../systemd/README.md). It continues interrupted uploads when it starts.

## Docker

```dockerfile
FROM node:22-slim
RUN npm install -g @nightowne/tas-cli
ENV TAS_DATA_DIR=/data
VOLUME /data
ENTRYPOINT ["tas"]
```

```bash
docker build -t tas .
docker run -it --rm -v tas:/data tas init
docker run --rm -v tas:/data -v "$PWD":/files -w /files -e TAS_PASSWORD tas push backup.tar.gz
```

Pass the password when you run it. Do not write it into the image.

## GitHub Actions

Set the vault up once on your own computer, with a bot that only this job uses. Each run then opens it with `tas recover` and adds to it:

```yaml
name: Nightly copy
on:
  schedule:
    - cron: '0 2 * * *'
jobs:
  copy:
    runs-on: ubuntu-latest
    env:
      TAS_PASSWORD: ${{ secrets.TAS_PASSWORD }}
      TAS_BOT_TOKEN: ${{ secrets.TAS_BOT_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - run: npm install -g @nightowne/tas-cli
      - run: tas recover --chat "${{ secrets.TAS_CHAT_ID }}"
      - run: |
          tar czf "data-$(date +%F).tar.gz" ./data
          tas push "data-$(date +%F).tar.gz"
```

Do not run `tas init` in a job like this. It starts an empty vault every night, and the files of earlier nights drop out of the recovery point.

tas is not a backup, so this should be an extra copy and not the only one.
