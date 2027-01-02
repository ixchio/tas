# More storage

tas starts with one Telegram bot. You can add Google Drive, OneDrive, Dropbox, S3 buckets and plain folders, and it uses all of them as one. New files are spread over what you added, every chunk remembers where it went, and `tas mount` still shows a single folder.

```bash
tas bot add-storage gdrive --login browser   # or onedrive, dropbox, s3, folder
tas bot space                                # how much room each one has
tas bot list                                 # everything in the pool
```

tas stores a small test file there and reads it back before it saves anything.

- [Google Drive](#google-drive)
- [OneDrive and Dropbox](#onedrive-and-dropbox)
- [When a sign-in ends](#when-a-sign-in-ends)
- [S3 buckets](#s3-buckets)
- [A folder](#a-folder)
- [Turn one off](#turn-one-off)
- [More than one bot](#more-than-one-bot)
- [Bigger chunks](#bigger-chunks)

Google Drive has been used on a real account: a 45 MB file, spread over Telegram and Drive, came back byte for byte. OneDrive, Dropbox and buckets have only been tested against servers that imitate them.

## Google Drive

Google lets only registered apps sign people in, so you register your own. It is free and takes a few minutes. tas ships no shared app on purpose: with your own, nobody else's limits or outages reach you. There are two ways to make the app.

### Personal mode, the short way

Google's console has a mode for an app that only you use. There is nothing to publish or verify, and Google does not end its sign-in after 7 days.

1. Signed in to the Google account whose Drive you want, open [Personal mode](https://console.cloud.google.com/auth/overview/personal). It makes a new project for you.
2. Choose **Desktop app**, leave the AI agent box unticked, accept the terms and press **Continue**. Copy the client ID and the secret. The secret is shown only once.
3. [Enable the Google Drive API](https://console.cloud.google.com/apis/enableflow;apiid=drive.googleapis.com) in that same project.
4. Run this. It asks for the two (the secret stays hidden), then prints a link. Open it, approve with the same account, and the page sends you back to tas.

```bash
tas bot add-storage gdrive --login browser
```

Only the account that made a Personal mode app can sign in to it, and an existing project cannot be switched to Personal mode. These steps come from Google's help pages as of December 2026. The real sign-ins tas has been run with used the long way.

### A normal app, the long way

For when Google offers you no Personal mode, or the computer has no browser.

1. In the [Google Cloud console](https://console.cloud.google.com/), choose or create a project and enable the **Google Drive API**.
2. Set up the consent screen. While it is in Testing, add your own Google account as a test user.
3. Create an OAuth client of the type **Desktop app**. A "Web application" client fails with `redirect_uri_mismatch`.
4. Run the command above.

While the consent screen is in Testing, Google ends the sign-in after 7 days. Publish the consent screen to lift that, or run `tas bot relogin` when it happens.

No browser on that computer? Create a client of the type "TVs and Limited Input devices" instead and leave out `--login browser`. tas then shows a code to type at google.com/device.

### Good to know

- tas sees only the files it created itself, never the rest of your Drive. What it stores counts against your Drive's space.
- A new app cannot see what an old app stored. To change apps, look at `tas bot list` first. If the Drive holds 0 chunks, run `tas bot relogin gdrive --new-app --login browser`. If it holds some, pull those files, remove them with `tas rm --hard`, change the app, and push them again.

## OneDrive and Dropbox

The same idea: register an app once, then let tas ask for its ID.

```bash
tas bot add-storage onedrive
tas bot add-storage dropbox
```

| | Register | You then | With `--login browser` |
|---|---|---|---|
| OneDrive | An "App registration" in Azure for personal accounts, platform "Mobile and desktop applications", public client flows on | type a code at microsoft.com/link | also register the redirect address `http://localhost` |
| Dropbox | An app in the Dropbox "App console" with "App folder" access | open a link and paste a code back | also register `http://localhost:53682/`, exactly like that |

tas asks for its own app folder only. `--redirect-port` changes the port that Dropbox sends you back to.

## When a sign-in ends

You can revoke the access, the app's secret can be replaced, and Google ends a Testing sign-in after 7 days (a Personal mode app does not have that limit). tas then says `The sign-in to Google Drive has ended`. Sign in again under the same name, and what is stored there can be read again:

```bash
tas bot relogin gdrive --login browser   # OneDrive and Dropbox: tas bot relogin <id>
```

- It refuses a sign-in that cannot see what tas stored there, such as another Google account. `--force` saves it anyway.
- `--new-app` takes a new app ID and secret. Keep the old app if you can: a drive shows tas only the files that its own app stored.

Do not add the same drive a second time instead. It would get a new name, and the old chunks would stay tied to the old one.

## S3 buckets

Google Cloud Storage, Backblaze B2, Cloudflare R2, Wasabi, AWS S3, MinIO and anything else that speaks S3:

```bash
tas bot add-storage s3 --endpoint https://storage.googleapis.com --bucket my-vault --access-key GOOG1E... --name gcs
```

It asks for the secret key, or reads `TAS_S3_SECRET_KEY`. `--region auto` is for Cloudflare R2. `--prefix` names the folder inside the bucket, and `--virtual-host` puts the bucket in the host name. You pay the provider for what the bucket holds.

## A folder

A USB disk, a NAS, or the folder that a cloud app keeps in sync:

```bash
tas bot add-storage folder --path /media/usb/tas --name usb
```

## Turn one off

```bash
tas bot disable gdrive   # no new chunks there, old ones stay readable
tas bot enable gdrive
tas bot remove gdrive    # refuses while anything stored depends on it
```

The recovery point always stays in Telegram, and your keys are never in it. After `tas recover` on a new computer, add each storage again so tas can read what it holds.

## More than one bot

This is experimental.

```bash
tas bot add --name archive-2
tas bot set-token archive-2   # after you renewed its token in @BotFather
```

tas spreads new chunks over the bots and remembers which bot holds which.

More bots do not give you more quota, more safety, or protection from a ban, and they do not make the use fit Telegram's terms. All of them stay under Telegram's control. This spreads files, it does not copy them. Do not use it to get around Telegram's limits.

## Bigger chunks

Telegram's own server hands a bot files of up to 20 MB, which is why chunks are 19 MiB. If you run your own [Bot API server](https://core.telegram.org/bots/api#using-a-local-bot-api-server) with `--local`, chunks can be up to 512 MiB, which means far fewer messages:

```bash
tas bot endpoint http://127.0.0.1:8081 --chunk-size 256M
```

tas stores and reads back a 21 MiB file first, and refuses the setting if that fails. Files stored this way can only be read through such a server. It sees the bot token and all traffic, so use only one you run yourself. This has not been tried against a real server yet. `tas bot endpoint --clear` goes back to normal chunks; what is already stored in big ones still needs the server.

Drives take chunks up to their own limit: 150 MB for Dropbox, 250 MB for OneDrive.
