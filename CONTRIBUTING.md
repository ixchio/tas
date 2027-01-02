# Contributing

Bug reports, ideas and pull requests are welcome in the [issues](https://github.com/ixchio/tas/issues). For a bug, add what `tas doctor` prints, your system and your Node version. Check first that no name or path in it is private. For a security problem, follow the [security policy](SECURITY.md) instead.

## Run it

```bash
git clone https://github.com/ixchio/tas
cd tas
npm install
npm test
```

On Linux the mount needs `fuse`, `libfuse-dev` and a compiler (`sudo apt install fuse libfuse-dev build-essential`). The tests need no bot and no network: Telegram, the drives and the buckets are played by small local servers in `tests/helpers/`. They run on Node 18, 20 and 22 for every pull request.

## Send a change

1. Fork, and make a branch.
2. Change it, with a test that fails without your change.
3. `npm test`, then open the pull request.

ES modules, four spaces, and a comment where the reason is not obvious.

## Where things are

```
src/
  cli.js           every command
  index.js         upload and download
  manifest.js      the recovery point: encrypt, send, pin, read back
  recover.js       a vault from a bot token and the password
  crypto/          AES-256-GCM, PBKDF2
  db/              the SQLite list: files, chunks, versions, tags, links
  telegram/        the Bot API client, and the pool that routes every chunk
  storage/         Google Drive, OneDrive, Dropbox, S3, folders
  uploads/         sending several chunks at once, and resuming
  proof/           the drill: sampling, fingerprints, the census
  fuse/            the mounted folder
  sync/            watched folders
  share/           the download page
  utils/           compression, chunks, seals and everything on the screen
tests/             node --test
docs/              these pages, and the website
```

[AGENTS.md](AGENTS.md) has the details that are easy to get wrong.
