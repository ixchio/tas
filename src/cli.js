#!/usr/bin/env node

/**
 * TAS CLI - Telegram as Storage
 * Main command-line interface
 */

import { Command } from 'commander';
import { TelegramClient } from './telegram/client.js';
import { MAX_CHUNK_SIZE, MAX_LOCAL_CHUNK_SIZE } from './utils/chunker.js';
import { TelegramPool, MULTI_BOT_WARNING } from './telegram/pool.js';
import { parseParallel } from './utils/parallel.js';
import { StorageClient, isTelegramBot, describeStorage, STORAGE_TYPES } from './storage/client.js';
import { DRIVE_PROVIDERS } from './storage/drives.js';
import { collectApp } from './storage/app-keys.js';
import { browserLogin, deviceLogin, pkceStart, pkceFinish } from './storage/oauth.js';
import { Encryptor } from './crypto/encryption.js';
import { Compressor } from './utils/compression.js';
import { FileIndex } from './db/index.js';
import { processFile, retrieveFile } from './index.js';
import { backupRemoteManifest, downloadRemoteManifest } from './manifest.js';
import {
    RecoveryError,
    buildVaultConfig,
    connectBot,
    findRecoveryPointAmong,
    openRecoveryPoint,
    rehearseRecovery,
    writeRecoveredVault
} from './recover.js';
import { DEFAULT_CHUNKS, proofStrip, proofSummary, runDrill } from './proof/drill.js';
import { runCensus } from './proof/census.js';
import { percent } from './proof/bound.js';
import * as ui from './utils/ui.js';
import { VERSION } from './utils/branding.js';
import {
    ask,
    askSecret,
    confirm,
    verifyPassword,
    loadConfig,
    requireConfig,
    getAndVerifyPassword,
    resolveConfig,
    getBotEntries,
    encryptBotToken,
    saveConfig,
    readPrivatePasswordFile
} from './utils/cli-helpers.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { HOSTED_BOT_API_DOWNLOAD_LIMIT } from './utils/chunk-readability.js';
import { clearPendingUploads, resumePendingUploads } from './uploads/resume.js';
import { normalizeLogicalPath, resolveLogicalPath } from './utils/logical-path.js';
import { fromIndexTime, keepsHistory, parseMoment, recordsUnder, toIndexTime } from './utils/history.js';
import { acquireSyncLock, readSyncLock } from './sync/process-lock.js';

const DATA_DIR = process.env.TAS_DATA_DIR || path.join(os.homedir(), '.tas');

function normalizeBotId(value) {
    return String(value || 'bot')
        .toLowerCase()
        .replace(/^@/, '')
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'bot';
}

/**
 * Signs in to Google Drive, OneDrive or Dropbox and returns the refresh token tas keeps.
 * `add-storage` and `relogin` both use it. `storage` holds what the entry was added with,
 * so a renewed sign-in asks the same token address.
 */
async function signInToDrive({ type, options, clientId, clientSecret, storage = {} }) {
    const provider = DRIVE_PROVIDERS[type];
    const how = options.login;
    if (how && !['browser', 'device', 'code'].includes(how)) throw new Error('--login must be browser, device or code');
    if (how === 'device' && provider.flow !== 'device') throw new Error(`${provider.label} has no code-at-a-web-page sign-in. Use --login browser or --login code`);
    if (how === 'code' && provider.flow !== 'code') throw new Error(`Only Dropbox asks you to paste a code. Use --login browser or --login device for ${provider.label}`);
    if (options.refreshToken) return options.refreshToken;

    const tokenUrl = options.tokenUrl || storage.tokenUrl || provider.tokenUrl;
    const browser = () => browserLogin({
        authorizeUrl: options.authUrl || provider.authorizeUrl, tokenUrl, clientId, clientSecret, scope: provider.scope,
        ...provider.loopback,
        ...(options.redirectPort !== undefined ? { port: Number(options.redirectPort) } : {}),
        onUrl: ({ url, redirectUri }) => {
            const needs = {
                gdrive: 'The Google client must be the "Desktop app" type. If the page says redirect_uri_mismatch, make a new client of that type: a "Web application" client does not work.',
                onedrive: 'The app must list http://localhost as a redirect address, under "Mobile and desktop applications".',
                dropbox: `The Dropbox app must list ${redirectUri} as a redirect address.`
            }[type];
            ui.note(`Open this link in a browser on this computer, sign in and approve. tas waits here. ${needs}`);
            ui.print(`  ${url}`);
        }
    });
    const device = () => deviceLogin({
        deviceUrl: options.deviceUrl || provider.deviceUrl, tokenUrl,
        clientId, clientSecret, scope: provider.scope,
        onCode: ({ url, code }) => ui.note(`Open ${url} and type the code ${code}, then approve. tas waits here.`)
    });
    const paste = async () => {
        const { url, verifier } = pkceStart({ authorizeUrl: options.authUrl || provider.authorizeUrl, clientId });
        ui.note('Open this link, approve, and copy the code it shows:');
        ui.print(`  ${url}`);
        const code = (await askSecret('Code from Dropbox', value => value ? true : 'Required')).trim();
        return pkceFinish({ tokenUrl, clientId, code, verifier });
    };

    const mode = how || provider.flow;
    if (mode === 'browser') return browser();
    if (mode === 'code') return paste();
    try {
        return await device();
    } catch (error) {
        // A Google "Desktop app" client is refused before any code is shown: the browser sign-in takes it.
        if (how === 'device' || error.phase !== 'start' || !provider.loopback) throw error;
        ui.note(`${provider.label} would not start the code sign-in for this app (${error.message}). Trying the browser sign-in instead.`);
        return browser();
    }
}

/** Proves a storage works before anything is routed to it: store a file, check it, read it back, delete it. */
async function proveStorage(entry, credentials) {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-storage-'));
    try {
        const probe = path.join(probeDir, 'probe.bin');
        const bytes = crypto.randomBytes(2048);
        fs.writeFileSync(probe, bytes);
        const client = new StorageClient({ ...entry, botToken: credentials });
        const sent = await client.sendFile(probe);
        try {
            await client.getFileInfo(sent.fileId);
            const back = await client.downloadFile(sent.fileId);
            if (!back.equals(bytes)) throw new Error('it returned different bytes');
        } finally {
            await client.deleteMessage(sent.messageId);
        }
    } catch (err) {
        throw new Error(`Could not store and read back a test file (${err.message})`);
    } finally {
        fs.rmSync(probeDir, { recursive: true, force: true });
    }
}

function warnIfMultiBot(config) {
    if ((config.bots || []).filter(bot => bot.enabled !== false && isTelegramBot(bot)).length > 1) {
        ui.warn(MULTI_BOT_WARNING);
    }
}

function migrateConfigToV3(rawConfig, password) {
    const bots = getBotEntries(rawConfig).map(bot => ({
        id: bot.id,
        encryptedBotToken: bot.encryptedBotToken || encryptBotToken(bot.botToken, password),
        chatId: bot.chatId,
        username: bot.username,
        ...(bot.customApiUrl ? { customApiUrl: bot.customApiUrl } : {}),
        ...(bot.chunkSize ? { chunkSize: bot.chunkSize } : {}),
        ...(bot.type && bot.type !== 'telegram' ? { type: bot.type, storage: bot.storage } : {}),
        enabled: bot.enabled !== false,
        createdAt: bot.createdAt || new Date().toISOString()
    }));
    const migrated = { ...rawConfig, bots, configVersion: 3 };
    delete migrated.botToken;
    delete migrated.encryptedBotToken;
    delete migrated.chatId;
    return migrated;
}

function normalizeBotApiUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error('Bot API URL must be a complete http:// or https:// URL');
    }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
        throw new Error('Bot API URL must be a plain http:// or https:// server URL');
    }
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
}

// Global error handlers — prevent silent crashes
process.on('unhandledRejection', (reason) => {
    ui.stopLive();
    ui.fail(String(reason?.message || reason));
    process.exit(1);
});

process.on('uncaughtException', (err) => {
    ui.stopLive();
    ui.fail(err.message);
    process.exit(1);
});

const program = new Command();

program
    .name('tas')
    .description('Encrypted file storage in your own Telegram chat (experimental)')
    .version(VERSION)
    .action(showHome);

const validToken = input => input.includes(':') || 'That is not a bot token. It looks like 123456:ABC-DEF...';
const shortHash = hash => hash.slice(0, 12);
const bytesOf = (records, key = 'original_size') => records.reduce((sum, record) => sum + record[key], 0);
const storedAt = record => ui.when(fromIndexTime(record.since || record.created_at));
/** Least width of the name column for rows that are printed one by one. */
const nameWidth = names => Math.min(44, Math.max(0, ...names.map(name => ui.width(ui.clean(name)))));

/** "500M" or "2G" as a number of bytes. */
function parseSize(text) {
    const match = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)b?\s*$/i.exec(String(text));
    if (!match) throw new Error(`"${text}" is not a size. Try 500M or 2G.`);
    return Math.round(Number(match[1]) * 1024 ** ['', 'k', 'm', 'g', 't'].indexOf(match[2].toLowerCase()));
}

/** One short sentence about how well the vault has been proven, for the home screen. */
function proofLine(summary, now = new Date()) {
    if (!summary.drilled) return 'not checked yet: tas drill';
    const when = ui.ago(new Date(summary.latest.started_at), now);
    if (summary.standing > 0) return `drilled ${when}, ${ui.count(summary.standing, 'chunk')} in trouble: tas drill`;
    if (summary.bound?.exact) return `drilled ${when}, every chunk read back`;
    if (summary.bound && summary.counts.failed === 0) {
        return `drilled ${when}, 95% sure under ${percent(summary.bound.fraction)} damaged`;
    }
    return `drilled ${when}`;
}

/** What plain `tas` shows: the vault, the newest files, and what to type next. */
function showHome() {
    const config = loadConfig(DATA_DIR);
    if (!config) {
        ui.header('tas', [
            ui.strong(`tas ${VERSION}`),
            'Your files, encrypted on this computer,',
            'kept in your own Telegram chat.'
        ]);
        ui.commands([['tas init', 'set it up, takes about two minutes'], ['tas --help', 'every command']]);
        ui.print();
        return;
    }
    const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
    db.init();
    const files = db.listAll().sort((a, b) => fromIndexTime(b.since || b.created_at) - fromIndexTime(a.since || a.created_at));
    const proof = files.length > 0 ? proofLine(proofSummary(db)) : '';
    db.close();
    ui.header(ui.crestId(config), [
        ui.strong(files.length > 0 ? `${ui.count(files.length, 'file')}, ${ui.bytes(bytesOf(files))}` : 'Empty vault'),
        `in @${getBotEntries(config)[0]?.username || 'your bot'} on Telegram`,
        proof ? ui.faint(proof) : '',
        ui.faint(`tas ${VERSION}`)
    ]);
    if (files.length > 0) {
        ui.files(files.slice(0, 5), file => [storedAt(file)]);
        ui.print();
    }
    ui.commands([
        ['tas push <file>', 'store a file'],
        ['tas mount <folder>', 'open the vault as a folder'],
        ['tas history', 'what changed, and how to get it back'],
        ['tas --help', 'every command']
    ]);
    ui.print();
}

// ============== INIT COMMAND ==============
program
    .command('init')
    .description('Initialize TAS and connect to Telegram')
    .option('--token <token>', 'Telegram bot token (non-interactive / CI mode)')
    .option('--chat <chatId>', 'Telegram chat ID (non-interactive / CI mode)')
    .option('--api-url <url>', 'Trusted local Bot API server URL')
    .option('-p, --password <password>', 'Encryption password (non-interactive / CI mode, or TAS_PASSWORD env)')
    .action(async (options) => {
        // Ensure data directory exists
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }

        const envPassword = process.env.TAS_PASSWORD;
        let token = options.token;
        let password = options.password || envPassword;
        let presetChatId = options.chat;
        let customApiUrl = options.apiUrl ? normalizeBotApiUrl(options.apiUrl) : null;

        const nonInteractive = Boolean(token && presetChatId && password);

        // A second init starts a new config with one bot. Files owned by the
        // other bots stop being readable, so keep the old config and say so.
        const previousConfigPath = path.join(DATA_DIR, 'config.json');
        const replacesConfig = fs.existsSync(previousConfigPath);
        if (replacesConfig && !nonInteractive) {
            ui.warn('TAS is already set up here. Running init again replaces the whole config, including every bot in the pool.');
            ui.note('Connection problem? Run `tas doctor`. New token for the same bot? Run `tas bot set-token`.');
            if (!await confirm('Replace the current config?')) return;
        }

        const refuse = reason => {
            ui.fail(reason);
            process.exit(1);
        };
        if (token && !token.includes(':')) refuse('Invalid bot token (should contain :)');
        if (password && password.length < 8) refuse('Password must be at least 8 characters');

        const crest = ui.newCrestId();
        ui.header(crest, [
            ui.strong(`tas ${VERSION}`),
            'Your files, encrypted on this computer,',
            'kept in your own Telegram chat.',
            ui.faint('The mark on the left is your vault\'s own seal.')
        ]);

        let live = null;
        try {
            if (!token) {
                ui.step(1, 'Make a bot', 'In Telegram, open @BotFather, send /newbot and copy the token it gives you.');
                token = (await askSecret('Bot token', validToken)).trim();
            }
            live = new ui.Live('Telegram').update('connecting');
            const client = new TelegramClient(DATA_DIR);
            const botInfo = await client.initialize(token, customApiUrl);
            live.stop();
            ui.done(`Connected to @${botInfo.username}`);

            if (!password) {
                ui.step(2, 'Choose a password', 'It encrypts every file before it leaves this computer. Nobody can reset it, so keep it somewhere safe.');
                password = await askSecret('Password', input => input.length >= 8 || 'At least 8 characters');
                await askSecret('Once more', input => input === password || 'The two passwords are different');
            }
            const encryptor = new Encryptor(password);

            let userInfo;
            if (presetChatId) {
                // Non-interactive: trust the provided chat ID (CI/Docker)
                client.setChatId(presetChatId);
                userInfo = { chatId: presetChatId, username: undefined, firstName: 'ci-user' };
            } else {
                ui.step(3, 'Say hi to your bot', `Open t.me/${botInfo.username} and send it any message. That chat becomes your vault.`);
                live = new ui.Live(`@${botInfo.username}`).update('waiting for your message');
                userInfo = await client.waitForChatId(120000);
                live.stop();
                ui.done(`Linked to ${userInfo.firstName}${userInfo.username ? ` (@${userInfo.username})` : ''}`);
            }

            // Save config (bot token encrypted with user's password)
            const encryptedToken = encryptor.encrypt(Buffer.from(token, 'utf-8')).toString('base64');
            let keepHistory = true;
            if (replacesConfig) {
                try { keepHistory = keepsHistory(loadConfig(DATA_DIR)); } catch { /* unreadable old config */ }
                const backupPath = `${previousConfigPath}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
                fs.copyFileSync(previousConfigPath, backupPath);
                fs.chmodSync(backupPath, 0o600);
                ui.note(`Previous config kept at ${backupPath}`);
            }
            saveConfig(DATA_DIR, {
                bots: [{
                    id: 'primary',
                    encryptedBotToken: encryptedToken,
                    chatId: userInfo.chatId,
                    username: botInfo.username,
                    ...(customApiUrl ? { customApiUrl } : {}),
                    enabled: true,
                    createdAt: new Date().toISOString()
                }],
                passwordHash: encryptor.getPasswordHash(),
                username: userInfo.username,
                createdAt: new Date().toISOString(),
                crest,
                configVersion: 3,
                // Someone who turned history off must not get it back by re-running init.
                ...(keepHistory ? {} : { history: false })
            });

            // Initialize database
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            db.close();

            // Send welcome message
            await client.bot.sendMessage(userInfo.chatId,
                '📦 *TAS - Telegram as Storage*\n\n' +
                '✅ Setup complete! This chat will store your encrypted files.\n\n' +
                '⚠️ Experimental: Telegram provides no TAS durability or account guarantee. Keep another backup.\n\n' +
                '_Do not delete messages in this chat._',
                { parse_mode: 'Markdown' }
            );

            ui.print();
            ui.warn('TAS is experimental. Telegram gives no guarantee for your files or account, and its current Bot Developer Terms may restrict cloud-storage use. Keep an independent backup.');
            ui.print();
            ui.say('Your vault is ready.');
            ui.print();
            ui.commands([
                ['tas push <file>', 'store your first file'],
                ['tas mount <folder>', 'use the vault as a normal folder'],
                ['tas sync add <folder>', 'keep a folder backed up by itself']
            ]);
            ui.print();
            if (!nonInteractive) ui.note('For servers, `tas init --token <token> --chat <id> --password <pw>` asks nothing.');

        } catch (err) {
            live?.stop();
            ui.fail(`Setup failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== BOT POOL COMMANDS ==============
const botCmd = program
    .command('bot')
    .description('Manage the experimental multi-bot storage pool');

botCmd
    .command('list')
    .description('List configured bots without exposing their tokens')
    .action(() => {
        const config = requireConfig(DATA_DIR);
        const bots = getBotEntries(config);
        let db = null;
        try {
            db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
        } catch { /* an empty vault may not have a database yet */ }

        ui.title(ui.count(bots.length, 'bot'));
        ui.table(bots.map(bot => [
            bot.id,
            isTelegramBot(bot)
                ? (bot.username ? `@${String(bot.username).replace(/^@/, '')}` : 'username unknown')
                : describeStorage(bot),
            bot.enabled === false ? 'disabled' : 'enabled',
            isTelegramBot(bot) ? `chat ${bot.chatId}` : bot.type,
            ui.count(db ? db.countChunksByBot(bot.id) : 0, 'chunk'),
            `${db ? db.countPendingChunksByBot(bot.id) : 0} pending`
        ]));
        ui.print();
        db?.close();
        ui.note('Disabled bots remain configured so TAS can read their existing chunks.');
    });

botCmd
    .command('add')
    .description('Add a bot to the experimental storage pool')
    .option('--token <token>', 'Telegram bot token')
    .option('--chat <chatId>', 'Telegram storage chat ID')
    .option('--name <id>', 'Stable bot ID (letters, numbers, _ and -)')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .option('--accept-risk', 'Acknowledge the multi-bot warning in non-interactive use')
    .action(async (options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);

        ui.warn(MULTI_BOT_WARNING);
        if (!options.acceptRisk) {
            if (!process.stdin.isTTY) {
                throw new Error('Non-interactive bot add requires --accept-risk');
            }
            if (!await confirm('I understand and still want to add another bot')) return;
        }

        let token = options.token;
        if (!token) {
            token = (await askSecret('Token of the new bot', validToken)).trim();
        }
        if (!token || !token.includes(':')) throw new Error('Invalid bot token (should contain :)');
        if (resolveConfig(rawConfig, password).bots.some(bot => bot.botToken === token)) {
            throw new Error('That bot token is already configured');
        }

        const client = new TelegramClient(DATA_DIR);
        const info = await client.initialize(token);
        let chatId = options.chat;
        if (!chatId) {
            ui.say(`Open t.me/${info.username} and send it any message. That chat will store its chunks.`);
            const live = new ui.Live(`@${info.username}`).update('waiting for your message');
            ({ chatId } = await client.waitForChatId(120000));
            live.stop();
        }
        client.setChatId(chatId);

        const config = migrateConfigToV3(rawConfig, password);
        const baseId = normalizeBotId(options.name || info.username);
        let id = baseId;
        let suffix = 2;
        while (config.bots.some(bot => bot.id === id)) id = `${baseId.slice(0, 28)}-${suffix++}`;

        config.bots.push({
            id,
            encryptedBotToken: encryptBotToken(token, password),
            chatId,
            username: info.username,
            enabled: true,
            createdAt: new Date().toISOString()
        });
        config.multiBotRiskAcceptedAt = new Date().toISOString();
        saveConfig(DATA_DIR, config);

        await client.bot.sendMessage(chatId,
            '📦 *TAS storage bot added*\n\n' +
            '⚠️ Experimental. This does not guarantee quota, durability, ban avoidance, or Terms compliance. Keep another backup.\n\n' +
            '_Do not delete TAS chunk messages in this chat._',
            { parse_mode: 'Markdown' }
        );
        ui.done(`Added @${info.username} as bot ID "${id}"`);
    });

botCmd
    .command('add-storage <type>')
    .description(`Add storage beyond Telegram to the pool (${STORAGE_TYPES.join(', ')}); chunks are routed to it like to a bot`)
    .option('--name <id>', 'Stable storage ID (letters, numbers, _ and -)')
    .option('--endpoint <url>', 's3: the service address, e.g. https://storage.googleapis.com')
    .option('--bucket <name>', 's3: bucket name')
    .option('--region <region>', 's3: region (Cloudflare R2 uses auto)')
    .option('--prefix <folder>', 's3: folder inside the bucket', 'tas')
    .option('--access-key <id>', 's3: access key id (or TAS_S3_ACCESS_KEY)')
    .option('--secret-key <secret>', 's3: secret key (or TAS_S3_SECRET_KEY, or asked)')
    .option('--virtual-host', 's3: put the bucket in the host name instead of the path')
    .option('--path <directory>', 'folder: where to keep chunks, e.g. a USB disk or NAS')
    .option('--client-id <id>', 'gdrive, onedrive, dropbox: your own app id from the provider (or TAS_CLIENT_ID)')
    .option('--client-secret <secret>', 'gdrive: your app secret (or TAS_CLIENT_SECRET)')
    .option('--refresh-token <token>', 'gdrive, onedrive, dropbox: skip the sign-in and use a token you already have')
    .option('--redirect-port <n>', 'gdrive, onedrive, dropbox: port for the browser sign-in on this computer (Dropbox needs it registered exactly; default 53682)')
    .option('--login <how>', 'gdrive, onedrive, dropbox: browser (open a link on this computer), device (type a code at a web page) or code (paste a code, Dropbox)')
    .option('--api-base <url>', 'drives: use another API address (for tests)')
    .option('--token-url <url>', 'drives: use another token address (for tests)')
    .option('--device-url <url>', 'drives: use another device sign-in address (for tests)')
    .option('--auth-url <url>', 'drives: use another sign-in page address (for tests)')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (type, options) => {
        if (!STORAGE_TYPES.includes(type)) throw new Error(`Storage type must be ${STORAGE_TYPES.join(' or ')}`);
        const rawConfig = requireConfig(DATA_DIR);
        // The app id and secret come first: they are checked before the password is asked.
        const app = DRIVE_PROVIDERS[type]
            ? await collectApp({
                provider: DRIVE_PROVIDERS[type], options, env: process.env, interactive: Boolean(process.stdin.isTTY),
                askText: (message, validate) => ask({ type: 'input', message, validate }),
                askHidden: askSecret
            })
            : null;
        const password = await getAndVerifyPassword(options.password, DATA_DIR);

        let storage;
        let credentials = '{}';
        if (type === 's3') {
            const accessKeyId = options.accessKey || process.env.TAS_S3_ACCESS_KEY;
            let secretAccessKey = options.secretKey || process.env.TAS_S3_SECRET_KEY;
            if (!options.endpoint || !options.bucket) throw new Error('s3 storage needs --endpoint and --bucket');
            if (!accessKeyId) throw new Error('s3 storage needs --access-key (or TAS_S3_ACCESS_KEY)');
            if (!secretAccessKey) secretAccessKey = (await askSecret('Secret key', value => value ? true : 'Required')).trim();
            storage = {
                endpoint: options.endpoint.replace(/\/+$/, ''),
                bucket: options.bucket,
                region: options.region || 'us-east-1',
                prefix: options.prefix || '',
                ...(options.virtualHost ? { virtualHost: true } : {})
            };
            credentials = JSON.stringify({ accessKeyId, secretAccessKey });
        } else if (DRIVE_PROVIDERS[type]) {
            const { clientId, clientSecret } = app;
            storage = {
                ...(options.apiBase ? { apiBase: options.apiBase.replace(/\/+$/, ''), ...(type === 'dropbox' ? { contentBase: options.apiBase.replace(/\/+$/, '') } : {}) } : {}),
                ...(options.tokenUrl ? { tokenUrl: options.tokenUrl } : {})
            };
            const refreshToken = await signInToDrive({ type, options, clientId, clientSecret });
            credentials = JSON.stringify({ clientId, ...(clientSecret ? { clientSecret } : {}), refreshToken });
        } else {
            if (!options.path) throw new Error('folder storage needs --path');
            storage = { directory: path.resolve(options.path) };
            fs.mkdirSync(storage.directory, { recursive: true });
        }

        const config = migrateConfigToV3(rawConfig, password);
        const base = normalizeBotId(options.name || (type === 's3' ? options.bucket : DRIVE_PROVIDERS[type] ? type : path.basename(storage.directory)));
        let id = base;
        let suffix = 2;
        while (config.bots.some(bot => bot.id === id)) id = `${base.slice(0, 28)}-${suffix++}`;
        const entry = {
            id,
            type,
            storage,
            encryptedBotToken: encryptBotToken(credentials, password),
            chatId: null,
            username: null,
            enabled: true,
            createdAt: new Date().toISOString()
        };

        // Prove it works before anything is routed there.
        await proveStorage(entry, credentials);

        config.bots.push(entry);
        saveConfig(DATA_DIR, config);
        ui.done(`Added ${describeStorage(entry)} as "${id}"`);
        ui.note(
            'New chunks are routed to it like to a bot. The recovery point stays in Telegram, ' +
            'so `tas recover` needs this storage added again (`tas bot add-storage`) to read what it holds.'
        );
    });

botCmd
    .command('relogin [id]')
    .description('Sign in again to a Google Drive, OneDrive or Dropbox storage whose sign-in has ended, keeping its ID so what is stored there stays readable')
    .option('--new-app', 'Ask for a new app ID and secret (after you deleted or replaced the app at the provider)')
    .option('--client-id <id>', 'A new app id (same as --new-app; or TAS_CLIENT_ID)')
    .option('--client-secret <secret>', 'A new app secret (Google Drive; or TAS_CLIENT_SECRET, or asked)')
    .option('--refresh-token <token>', 'Skip the sign-in and use a token you already have')
    .option('--redirect-port <n>', 'Port for the browser sign-in on this computer (Dropbox needs it registered exactly; default 53682)')
    .option('--login <how>', 'browser (open a link on this computer), device (type a code at a web page) or code (paste a code, Dropbox)')
    .option('--force', 'Save the new sign-in even when it cannot see what is stored there')
    .option('--token-url <url>', 'Use another token address (for tests)')
    .option('--device-url <url>', 'Use another device sign-in address (for tests)')
    .option('--auth-url <url>', 'Use another sign-in page address (for tests)')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (id, options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const entries = rawConfig.bots || [];
        const drives = entries.filter(bot => DRIVE_PROVIDERS[bot.type]);
        let target;
        if (id) {
            target = entries.find(bot => bot.id === id);
            if (!target) throw new Error(`Unknown storage ID: ${id}. Run \`tas bot list\` to see them`);
            if (!DRIVE_PROVIDERS[target.type]) {
                throw new Error(isTelegramBot(target)
                    ? `"${id}" is a Telegram bot. For a new token run \`tas bot set-token ${id}\``
                    : `"${id}" has no sign-in to renew. Signing in again is for Google Drive, OneDrive and Dropbox`);
            }
        } else if (drives.length === 1) {
            target = drives[0];
        } else if (!drives.length) {
            throw new Error('No Google Drive, OneDrive or Dropbox storage is configured. Add one with `tas bot add-storage`');
        } else {
            throw new Error(`Several drives are configured (${drives.map(bot => bot.id).join(', ')}). Say which one: tas bot relogin <id>`);
        }

        const provider = DRIVE_PROVIDERS[target.type];
        // A new app is checked first, so a paste that slipped shows up before the password is asked.
        const app = options.newApp || options.clientId || options.clientSecret
            ? await collectApp({
                provider, options, env: process.env, interactive: Boolean(process.stdin.isTTY),
                askText: (message, validate) => ask({ type: 'input', message, validate }),
                askHidden: askSecret
            })
            : null;
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const current = resolveConfig(rawConfig, password).bots.find(bot => bot.id === target.id);
        const stored = JSON.parse(current.botToken || '{}');
        const clientId = app ? app.clientId : stored.clientId;
        const clientSecret = app ? app.clientSecret : stored.clientSecret;
        if (!clientId) throw new Error(`The app ID stored for "${target.id}" is missing. Run \`tas bot relogin ${target.id} --new-app\``);
        if (app && stored.clientId && app.clientId !== stored.clientId) {
            ui.warn('This is a different app ID than before. A drive shows tas only the files that its own app stored, so what is already stored there may stay hidden. Keep the same app if it still exists.');
        }

        const refreshToken = await signInToDrive({ type: target.type, options, clientId, clientSecret, storage: current.storage || {} });
        const credentials = JSON.stringify({ clientId, ...(clientSecret ? { clientSecret } : {}), refreshToken });
        await proveStorage(current, credentials);

        // A sign-in with another account or app works, but finds an empty drive. That is not "renewed".
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();
        const sample = db.sampleChunksByBot(target.id, 3);
        db.close();
        if (sample.length) {
            const client = new StorageClient({ ...current, botToken: credentials });
            let seen = 0;
            for (const chunk of sample) {
                try {
                    await client.getFileInfo(chunk.file_telegram_id || chunk.message_id);
                    seen++;
                } catch (error) {
                    if (error?.response?.status !== 404) throw error;
                }
            }
            if (!seen && !options.force) {
                throw new Error(
                    `The new sign-in cannot see the chunks tas stored in "${target.id}" (${sample.length} of ${sample.length} checked are not there). ` +
                    'That usually means you chose another account, or another app, than before: run this again and sign in with the same one. ' +
                    'If those chunks were deleted from the drive on purpose, add --force to save this sign-in anyway'
                );
            }
        }

        const config = migrateConfigToV3(rawConfig, password);
        const bot = config.bots.find(entry => entry.id === target.id);
        bot.encryptedBotToken = encryptBotToken(credentials, password);
        delete bot.botToken;
        saveConfig(DATA_DIR, config);
        ui.done(`Signed in again to ${describeStorage(current)} as "${target.id}"`);
        ui.note(sample.length ? 'What tas stored there is readable again.' : 'Nothing is stored there yet.');
        ui.note('Restart a running `tas sync` or `tas mount` so it uses the new sign-in.');
    });

botCmd
    .command('space')
    .description('Show how much room each storage has, and the total when the services say')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async options => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const bots = resolveConfig(rawConfig, password).bots.filter(bot => bot.enabled !== false);
        const gb = bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
        let total = 0;
        let used = 0;
        let unknown = 0;
        for (const bot of bots) {
            if (isTelegramBot(bot)) { ui.say(`${bot.id}: Telegram, no limit published`); unknown++; continue; }
            try {
                const quota = await new StorageClient(bot).quota();
                if (quota?.total) { total += quota.total; used += quota.used || 0; ui.say(`${bot.id}: ${describeStorage(bot)}, ${gb(quota.used || 0)} used of ${gb(quota.total)}`); }
                else if (quota) { ui.say(`${bot.id}: ${describeStorage(bot)}, ${gb(quota.used || 0)} used, no limit stated`); unknown++; }
                else { ui.say(`${bot.id}: ${describeStorage(bot)}, the service does not say`); unknown++; }
            } catch (err) {
                ui.warn(`${bot.id}: could not read its space (${err.message})`);
            }
        }
        ui.print();
        ui.done(`${gb(total)} of stated space in the pool, ${gb(used)} used${unknown ? `, plus ${unknown} with no stated limit` : ''}`);
    });

async function setBotEnabled(id, enabled, options) {
    const rawConfig = requireConfig(DATA_DIR);
    const password = await getAndVerifyPassword(options.password, DATA_DIR);
    const config = migrateConfigToV3(rawConfig, password);
    const bot = config.bots.find(entry => entry.id === id);
    if (!bot) throw new Error(`Unknown bot ID: ${id}`);
    if (!enabled && config.bots.filter(entry => entry.enabled !== false).length <= 1) {
        throw new Error('Cannot disable the last enabled bot');
    }
    bot.enabled = enabled;
    saveConfig(DATA_DIR, config);
    ui.done(`${enabled ? 'Enabled' : 'Disabled'} bot "${id}"`);
    if (!enabled) ui.note('Existing chunks remain readable through this bot.');
}

botCmd
    .command('set-token [id]')
    .description('Replace the token of a configured bot after renewing it in @BotFather')
    .option('--token <token>', 'New Telegram bot token')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (id = 'primary', options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const current = resolveConfig(rawConfig, password).bots.find(bot => bot.id === id);
        if (!current) throw new Error(`Unknown bot ID: ${id}. Run \`tas bot list\` to see the configured bots`);

        let token = options.token;
        if (!token) {
            token = await askSecret(`New token for "${id}"`, validToken);
        }
        token = token.trim();
        if (!token.includes(':')) throw new Error('Invalid token format (should contain :)');

        // The number before the colon is the bot's permanent Telegram ID. File
        // IDs only work for the bot that created them, so another bot's token
        // here would make this bot's stored files unreadable.
        if (token.split(':')[0] !== current.botToken.split(':')[0]) {
            throw new Error(
                `That token belongs to a different Telegram bot. "${id}" needs a token of the same bot, ` +
                'because only that bot can read its stored files. Use `tas bot add` to add another bot'
            );
        }

        const info = await new TelegramClient(DATA_DIR).initialize(token, current.customApiUrl || null);
        const config = migrateConfigToV3(rawConfig, password);
        const bot = config.bots.find(entry => entry.id === id);
        bot.encryptedBotToken = encryptBotToken(token, password);
        delete bot.botToken;
        bot.username = info.username;
        saveConfig(DATA_DIR, config);
        ui.done(`Saved the new token for "${id}" (@${info.username})`);
        ui.note('Restart a running `tas sync` or `tas mount` so it uses the new token.');
    });

botCmd
    .command('enable <id>')
    .description('Enable a configured bot for new uploads')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action((id, options) => setBotEnabled(id, true, options));

botCmd
    .command('disable <id>')
    .description('Stop routing new chunks to a bot but keep old chunks readable')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action((id, options) => setBotEnabled(id, false, options));

botCmd
    .command('remove <id>')
    .description('Remove an unused bot (refuses while indexed chunks depend on it)')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (id, options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = migrateConfigToV3(rawConfig, password);
        const index = config.bots.findIndex(bot => bot.id === id);
        if (index < 0) throw new Error(`Unknown bot ID: ${id}`);
        if (config.bots.length === 1) throw new Error('Cannot remove the only configured bot');
        if (rawConfig.remoteManifest?.botId === id) {
            throw new Error(`Cannot remove "${id}": the current remote recovery manifest depends on it. Run \`tas index backup\` after enabling another bot first.`);
        }

        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();
        const chunkCount = db.countChunksByBot(id);
        const pendingChunkCount = db.countPendingChunksByBot(id);
        db.close();
        if (chunkCount > 0 || pendingChunkCount > 0) {
            throw new Error(
                `Cannot remove "${id}": ${chunkCount} indexed and ${pendingChunkCount} pending chunk(s) still depend on it. Disable it instead.`
            );
        }

        config.bots.splice(index, 1);
        if (!config.bots.some(bot => bot.enabled !== false)) config.bots[0].enabled = true;
        saveConfig(DATA_DIR, config);
        ui.done(`Removed unused bot "${id}"`);
    });

botCmd
    .command('endpoint [url]')
    .description('Configure a trusted local Bot API server for a bot, and optionally big chunks')
    .option('--bot <id>', 'Bot ID to configure', 'primary')
    .option('--clear', 'Remove the custom endpoint (and big chunks)')
    .option('--chunk-size <size>', 'Store new chunks this big, e.g. 256M (needs a server started with --local; "default" goes back to 19M)')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (url, options) => {
        if (options.clear && (url || options.chunkSize)) throw new Error('Pass either an endpoint URL or --clear');

        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = migrateConfigToV3(rawConfig, password);
        const bot = config.bots.find(entry => entry.id === options.bot);
        if (!bot) throw new Error(`Unknown bot ID: ${options.bot}`);
        if (!options.clear && !url && !(options.chunkSize && bot.customApiUrl)) {
            throw new Error('Pass a Bot API URL or use --clear');
        }

        if (options.clear) {
            const index = new FileIndex(path.join(DATA_DIR, 'index.db'));
            index.init();
            const oversized = index.db.prepare(
                "SELECT COUNT(*) AS n FROM chunks WHERE COALESCE(bot_id, 'primary') = ? AND size > ?"
            ).get(bot.id, MAX_CHUNK_SIZE + 64).n;
            index.close();
            delete bot.customApiUrl;
            delete bot.chunkSize;
            saveConfig(DATA_DIR, config);
            ui.done(`Bot API endpoint cleared for "${bot.id}"`);
            if (oversized > 0) {
                ui.warn(
                    `${ui.count(oversized, 'big chunk')} can only be read through a local Bot API server`,
                    'Telegram\'s own server hands out files up to 20 MB. Set the endpoint again to read them.'
                );
            }
            return;
        }

        const customApiUrl = url ? normalizeBotApiUrl(url) : bot.customApiUrl;
        const resolved = resolveConfig(rawConfig, password);
        const resolvedBot = resolved.bots.find(entry => entry.id === bot.id);
        const client = new TelegramClient(DATA_DIR);
        const info = await client.initialize(resolvedBot.botToken, customApiUrl);

        let chunkSize = null;
        if (options.chunkSize && options.chunkSize !== 'default') {
            chunkSize = parseSize(options.chunkSize);
            if (chunkSize <= MAX_CHUNK_SIZE || chunkSize > MAX_LOCAL_CHUNK_SIZE) {
                throw new Error(`Chunks can be from ${Math.floor(MAX_CHUNK_SIZE / 1048576) + 1}M to ${MAX_LOCAL_CHUNK_SIZE / 1048576}M`);
            }
            // Prove the server takes and returns a file the hosted API would refuse
            // before any chunk of that size is stored.
            client.setChatId(bot.chatId);
            const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-probe-'));
            const probePath = path.join(probeDir, 'probe.bin');
            try {
                fs.writeFileSync(probePath, crypto.randomBytes(21 * 1024 * 1024));
                const sent = await client.sendFile(probePath, 'tas:probe');
                try {
                    const back = await client.downloadFile(sent.fileId);
                    if (back.length !== 21 * 1024 * 1024) throw new Error(`it returned ${back.length} bytes`);
                } finally {
                    await client.deleteMessage(sent.messageId).catch(() => { });
                }
            } catch (err) {
                throw new Error(
                    `The server did not take and return a 21 MiB file (${err.message}). ` +
                    'Start telegram-bot-api with --local and run tas on the same computer (or a shared folder).'
                );
            } finally {
                fs.rmSync(probeDir, { recursive: true, force: true });
            }
        }

        bot.customApiUrl = customApiUrl;
        if (options.chunkSize === 'default') delete bot.chunkSize;
        else if (chunkSize) bot.chunkSize = chunkSize;
        saveConfig(DATA_DIR, config);
        ui.done(`Local Bot API endpoint saved for "${bot.id}" (@${info.username})`);
        if (chunkSize) {
            ui.note(`New chunks will be up to ${Math.round(chunkSize / 1048576)} MiB. Files stored this way can only be read through a local Bot API server, and a pool uses its smallest chunk size.`);
        }
    });

// ============== REMOTE INDEX RECOVERY ==============
const indexCmd = program
    .command('index')
    .description('Back up or rebuild the local SQLite index');

indexCmd
    .command('backup')
    .description('Publish a fresh encrypted index manifest to Telegram')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        const pool = new TelegramPool(DATA_DIR, config.bots);
        const manifest = await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: pool });
        ui.done(`Encrypted recovery manifest published (${manifest.files} files, ${manifest.chunks} chunks)${manifest.pinned ? ', pinned in the chat' : ''}`);
        if (!manifest.pinned) {
            ui.warn('The chat would not pin it', 'A bot token and the password alone cannot find this recovery point, so keep a copy of config.json.');
        }
    });

indexCmd
    .command('rebuild')
    .description('Rebuild index.db from the encrypted remote manifest')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .option('--force', 'Replace the current index without an interactive confirmation')
    .action(async (options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        const pool = new TelegramPool(DATA_DIR, config.bots);

        const live = new ui.Live('Recovery manifest', { direction: 'open' }).update('downloading and checking');
        const manifest = await downloadRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: pool });
        live.stop();
        ui.done(`Recovery manifest is genuine: ${ui.count(manifest.files.length, 'file')}, ${ui.count(manifest.chunks.length, 'chunk')}`);

        const dbPath = path.join(DATA_DIR, 'index.db');
        let currentCount = 0;
        if (fs.existsSync(dbPath)) {
            const current = new FileIndex(dbPath);
            current.init();
            currentCount = current.getStats().file_count;
            current.close();
        }
        if (currentCount > 0 && !options.force) {
            if (!process.stdin.isTTY) throw new Error('Refusing to replace a non-empty index without --force');
            if (!await confirm(`Replace the current ${currentCount}-file index with the remote recovery point?`)) return;
        }

        let backupPath = null;
        if (fs.existsSync(dbPath)) {
            backupPath = `${dbPath}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
            const current = new FileIndex(dbPath);
            current.init();
            current.db.pragma('wal_checkpoint(TRUNCATE)');
            current.close();
            fs.copyFileSync(dbPath, backupPath);
        }

        const rebuilt = new FileIndex(dbPath);
        rebuilt.init();
        rebuilt.importManifest(manifest);
        const integrity = rebuilt.db.pragma('integrity_check', { simple: true });
        rebuilt.close();
        if (integrity !== 'ok') throw new Error(`SQLite integrity check failed after rebuild: ${integrity}`);

        ui.done(`Rebuilt index with ${manifest.files.length} files`);
        if (backupPath) ui.note(`Previous index backup: ${backupPath}`);
    });

indexCmd
    .command('repair')
    .description('Inspect incomplete legacy index records')
    .option('--remove-zero-chunk', 'Remove only records with no chunk metadata')
    .option('--yes', 'Confirm removal without an interactive prompt')
    .action(async (options) => {
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();
        const incomplete = db.getIncompleteFileRecords();
        const zeroChunk = incomplete.filter(file => file.actual_chunks === 0);
        const partial = incomplete.filter(file => file.actual_chunks > 0);

        if (incomplete.length === 0) {
            ui.done('Index has no incomplete file records');
            db.close();
            return;
        }

        ui.warn(`${incomplete.length} incomplete file record(s) found`);
        if (zeroChunk.length > 0) {
            ui.say(`${zeroChunk.length} record(s) have no chunk metadata and are hidden from mounts`);
            for (const file of zeroChunk.slice(0, 20)) {
                ui.note(`  ${file.filename}`);
            }
            if (zeroChunk.length > 20) ui.note(`… and ${zeroChunk.length - 20} more`);
        }
        if (partial.length > 0) {
            ui.say(`${partial.length} record(s) have only some expected chunks`);
            ui.note('Leave these intact for manual recovery or a remote index rebuild');
        }

        if (!options.removeZeroChunk) {
            ui.note('Run `tas index repair --remove-zero-chunk` to remove only records with no Telegram chunk metadata');
            db.close();
            return;
        }

        if (zeroChunk.length === 0) {
            ui.note('No zero-chunk records to remove');
            db.close();
            return;
        }

        let confirmed = options.yes;
        if (!confirmed) {
            if (!process.stdin.isTTY) {
                db.close();
                throw new Error('Non-interactive repair requires --yes');
            }
            confirmed = await confirm(`Remove ${zeroChunk.length} local record(s) with no chunk metadata?`);
        }

        if (confirmed) {
            const remove = db.db.transaction(records => {
                for (const file of records) db.deleteFileCascade(file.id);
            });
            remove(zeroChunk);
            ui.done(`Removed ${zeroChunk.length} zero-chunk index record(s)`);
        }
        db.close();
    });

// ============== RECOVER COMMAND ==============
program
    .command('recover')
    .description('Rebuild your vault on a new computer from only a bot token and the password')
    .option('--token <token>', 'Bot token (or TAS_BOT_TOKEN)')
    .option('--more-token <token>', 'Token of another bot the vault used (repeat for more)', (token, all) => [...all, token], [])
    .option('--chat <chatId>', 'Telegram chat ID, if you would rather not message the bot')
    .option('--api-url <url>', 'Trusted local Bot API server URL')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .option('--force', 'Replace the vault in this data directory (the old config and index are kept beside it)')
    .action(async (options) => {
        const configPath = path.join(DATA_DIR, 'config.json');
        const dbPath = path.join(DATA_DIR, 'index.db');
        if (fs.existsSync(configPath) && !options.force) {
            ui.fail(`A vault already exists in ${DATA_DIR}.`, 'To recover somewhere else, set TAS_DATA_DIR. To replace it, add --force: the old config and index stay beside the new ones.');
            process.exit(1);
        }

        let live = null;
        try {
            const apiUrl = options.apiUrl ? normalizeBotApiUrl(options.apiUrl) : null;
            ui.title('Recover a vault', 'from a bot token and the password');
            let token = options.token || process.env.TAS_BOT_TOKEN;
            if (token && !token.includes(':')) throw new Error('Invalid bot token (should contain :)');
            if (!token) {
                ui.step(1, 'Your bot', 'In Telegram, open @BotFather, send /mybots, pick your bot and choose API Token.');
                token = (await askSecret('Bot token', validToken)).trim();
            }
            live = new ui.Live('Telegram').update('connecting');
            const { client, info } = await connectBot({ token, apiUrl, chatId: options.chat ?? null, dataDir: DATA_DIR });
            live.stop();
            ui.done(`Connected to @${info.username}`);

            let chatId = options.chat ?? null;
            if (chatId === null) {
                ui.step(2, 'Say hi to your bot', `Open t.me/${info.username} and send it any message, so tas can find your chat.`);
                live = new ui.Live(`@${info.username}`).update('waiting for your message');
                const user = await client.waitForChatId(120000);
                live.stop();
                chatId = user.chatId;
                ui.done(`Linked to ${user.firstName}${user.username ? ` (@${user.username})` : ''}`);
            }

            // A pool saves the recovery point through one of its bots, so any token given may be the one.
            const offered = [];
            for (const more of options.moreToken) {
                if (!more.includes(':')) throw new Error('Invalid bot token (should contain :)');
                const other = await connectBot({ token: more, apiUrl, chatId, dataDir: DATA_DIR });
                offered.push({ token: more, info: other.info, client: other.client, chatId, apiUrl });
            }
            const holders = [{ token, info, client, chatId, apiUrl }, ...offered];
            live = new ui.Live('Recovery point').update('looking for the pinned message');
            const found = await findRecoveryPointAmong(holders);
            live.stop();
            const point = found.point;
            ui.done(`Found the recovery point pinned in ${offered.length > 0 ? `the chat of @${found.info.username}` : 'the chat'}`,
                point.sentAt ? `saved ${ui.ago(new Date(point.sentAt))}` : '');

            let password = options.password || process.env.TAS_PASSWORD || null;
            const interactive = !password && process.stdin.isTTY;
            let manifest = null;
            for (let attempt = 0; !manifest; attempt++) {
                if (!password) password = await askSecret('Password');
                live = new ui.Live('Recovery point', { direction: 'open' }).update('downloading and opening');
                try {
                    manifest = await openRecoveryPoint({ client: found.client, point, password });
                    live.stop();
                } catch (error) {
                    live.stop();
                    if (error.code !== 'bad-password' || !interactive || attempt >= 2) throw error;
                    ui.warn(error.message);
                    password = null;
                }
            }
            ui.done(`Opened it: ${ui.count(manifest.files.length, 'file')}, ${ui.count(manifest.chunks.length, 'chunk')}`);

            // Other bots the vault used: their files can only be read with their own tokens.
            const known = manifest.vault?.bots || [];
            const extraBots = holders.filter(other => other.token !== found.token)
                .map(other => ({
                    token: other.token,
                    info: other.info,
                    apiUrl: known.find(meta => meta.username === other.info.username)?.customApiUrl || null
                }));
            for (const meta of known.filter(bot => bot.username && bot.username !== found.info.username)) {
                if (extraBots.some(extra => extra.info.username === meta.username)) continue;
                if (!process.stdin.isTTY || options.token) continue;
                const typed = (await askSecret(`Token of @${meta.username}, which also held chunks (Enter to skip)`)).trim();
                if (!typed) continue;
                try {
                    const other = await connectBot({ token: typed, apiUrl: meta.customApiUrl || null, dataDir: DATA_DIR });
                    extraBots.push({ token: typed, info: other.info, apiUrl: meta.customApiUrl || null });
                } catch (error) {
                    ui.warn(`That token did not work: ${error.message}`);
                }
            }

            const { config, missingBots } = buildVaultConfig({
                manifest, password, point,
                primary: { token: found.token, info: found.info, chatId, apiUrl: found.apiUrl },
                extraBots
            });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            for (const file of [configPath, dbPath]) {
                if (!fs.existsSync(file)) continue;
                if (file === dbPath) {
                    const old = new FileIndex(dbPath);
                    old.init();
                    old.db.pragma('wal_checkpoint(TRUNCATE)');
                    old.close();
                }
                fs.copyFileSync(file, `${file}.backup-${stamp}`);
                fs.chmodSync(`${file}.backup-${stamp}`, 0o600);
                ui.note(`Kept the old ${path.basename(file)} as ${path.basename(file)}.backup-${stamp}`);
            }
            for (const suffix of ['-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
            fs.rmSync(dbPath, { force: true });
            writeRecoveredVault({ dataDir: DATA_DIR, config, manifest });

            ui.print();
            ui.done(`Your vault is back in ${DATA_DIR}`);
            ui.facts([
                ['files', ui.count(manifest.files.length, 'file')],
                ['chunks', `${ui.count(manifest.chunks.length, 'chunk')}, ${ui.count((manifest.fingerprints || []).length, 'fingerprint')}`],
                ['saved', ui.when(new Date(manifest.createdAt))]
            ]);
            for (const meta of missingBots.filter(bot => bot.type && bot.type !== 'telegram')) {
                ui.warn(
                    `Storage "${meta.id}" (${describeStorage(meta)}) also held chunks`,
                    'Add it back with `tas bot add-storage` to read them. Its keys were never stored in Telegram.'
                );
            }
            for (const meta of missingBots.filter(bot => !bot.type || bot.type === 'telegram')) {
                ui.warn(
                    `Bot "${meta.id}"${meta.username ? ` (@${meta.username})` : ''} also held chunks, and no token was given for it`,
                    'Their files cannot be read until it is added back with `tas bot add`.'
                );
            }
            const partial = (manifest.versionsLeftOut || 0) > 0;
            if (partial) ui.note('Some old versions did not fit in the recovery point, so they are not in this vault.');
            ui.print();
            ui.commands([
                ['tas', 'look at your files'],
                ['tas pull <file>', 'take one out'],
                ['tas drill', 'read a sample back from Telegram']
            ]);
            ui.print();
        } catch (error) {
            live?.stop();
            ui.fail(error instanceof RecoveryError ? error.message : `Recovery failed: ${error.message}`);
            process.exit(1);
        }
    });

/**
 * `--parallel n` (or TAS_PARALLEL): how many chunks go at once. The pool reads it from the
 * environment, so everything that moves chunks during this command obeys it.
 */
function useParallel(options) {
    try {
        const asked = parseParallel(options.parallel);
        if (asked) process.env.TAS_PARALLEL = String(asked);
        else parseParallel(process.env.TAS_PARALLEL, 'TAS_PARALLEL');
    } catch (error) {
        ui.fail(error.message);
        process.exit(1);
    }
}

/** One dim line after a big transfer: how many chunks, how many went at once, how fast. */
function speedNote(verb, { chunks, parallel }, size, milliseconds) {
    if (!(chunks > 1) || !(milliseconds > 0)) return;
    const speed = `${ui.bytes(size / (milliseconds / 1000))}/s`;
    ui.note(`${verb} ${ui.count(chunks, 'chunk')}${parallel > 1 ? `, up to ${parallel} at a time` : ''}, ${speed}`);
}

// ============== PUSH COMMAND ==============
program
    .command('push <files...>')
    .description('Upload one or more files to Telegram storage')
    .option('-n, --name <name>', 'Custom name for the file (single-file uploads only)')
    .option('--parallel <n>', 'Chunks sent at once, 1 to 16 (default: what each storage suits)')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .action(async (files, options) => {
        useParallel(options);
        if (files.length > 1 && options.name) {
            ui.fail('--name can only be used with a single file');
            process.exit(1);
        }

        const rawConfig = requireConfig(DATA_DIR);

        // Get and verify password once for the whole batch
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        warnIfMultiBot(config);
        const telegramPool = new TelegramPool(DATA_DIR, config.bots);
        await telegramPool.initialize({ includeDisabled: false });

        let succeeded = 0;
        let failed = 0;
        const names = nameWidth(files.map(file => options.name || path.basename(file)));
        if (files.length > 1) ui.print();

        for (const file of files) {
            let live = null;
            try {
                if (!fs.existsSync(file)) throw new Error('File not found');
                if (!fs.statSync(file).isFile()) throw new Error('Not a file, skipped');

                live = new ui.Live(options.name || path.basename(file));
                const startedAt = Date.now();
                const result = await processFile(file, {
                    password,
                    dataDir: DATA_DIR,
                    customName: options.name,
                    config,
                    telegramPool,
                    updateManifest: false,
                    onProgress: message => live.update(message),
                    onByteProgress: ({ uploaded, total }) => live.progress(uploaded, total)
                });

                const took = live.stop();
                ui.files(
                    [{ filename: result.filename, hash: result.hash, original_size: result.originalSize }],
                    () => [`${ui.bytes(result.storedSize)} sealed`.padStart(15), took.padStart(6), shortHash(result.hash)],
                    { names }
                );
                if (files.length === 1) speedNote('sent', result, result.storedSize, Date.now() - startedAt);
                succeeded++;
            } catch (err) {
                live?.stop();
                ui.fail(`${file}: ${err.message}`);
                failed++;
            }
        }

        if (files.length > 1) {
            ui.print();
            ui.done(`${succeeded} uploaded${failed > 0 ? `, ${failed} failed` : ''}`);
        }
        if (succeeded > 0) {
            try {
                await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool });
            } catch (error) {
                ui.warn(`Files uploaded, but recovery manifest update failed: ${error.message}`);
                process.exitCode = 1;
            }
        }
        if (failed > 0) process.exitCode = 1;
    });

// ============== PULL COMMAND ==============
program
    .command('pull <identifier> [output]')
    .description('Download a file from Telegram storage (by filename or hash)')
    .option('-o, --output <path>', 'Output path for the file')
    .option('--at <when>', 'Download the file as it was then, e.g. "yesterday" or "2026-12-24 18:30"')
    .option('--parallel <n>', 'Chunks fetched at once, 1 to 16 (default: what each storage suits)')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .action(async (identifier, output, options) => {
        useParallel(options);
        let live = null;
        try {
            const rawConfig = requireConfig(DATA_DIR);

            // Find file in index
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            let fileRecord;
            if (options.at) {
                const moment = resolveMoment(db, options.at);
                fileRecord = findRecord(db.listFilesAt(moment.at), identifier);
                printMoment(moment);
            } else {
                fileRecord = db.findByHash(identifier) || db.findByName(identifier);
            }
            if (!fileRecord) {
                ui.fail(`File not found: ${identifier}${options.at ? ` (${options.at})` : ''}`);
                if (!options.at && findRecord(db.listVersions(), identifier)) {
                    ui.note(`An old version exists. See it with \`tas history "${identifier}"\`.`);
                }
                db.close();
                process.exit(1);
            }
            db.close();

            // Get and verify password
            const password = await getAndVerifyPassword(options.password, DATA_DIR);
            const config = resolveConfig(rawConfig, password);
            warnIfMultiBot(config);

            const outputPath = output || options.output || resolveLogicalPath(process.cwd(), fileRecord.filename);
            live = new ui.Live(path.basename(fileRecord.filename), { direction: 'open' });
            const startedAt = Date.now();
            const received = await retrieveFile(fileRecord, {
                password,
                dataDir: DATA_DIR,
                outputPath,
                config,
                onProgress: message => live.update(message),
                onByteProgress: ({ downloaded, total }) => {
                    if (total > 0) live.progress(downloaded, total);
                }
            });

            const took = live.stop();
            ui.files([fileRecord], () => [took]);
            speedNote('received', received, received.size, Date.now() - startedAt);
            ui.note(`saved to ${outputPath}`);

        } catch (err) {
            live?.stop();
            ui.fail(`Download failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== LIST COMMAND ==============
program
    .command('list')
    .alias('ls')
    .description('List all stored files')
    .option('-l, --long', 'Show detailed information')
    .option('--at <when>', 'List the files as they were then, e.g. "last tuesday"')
    .option('--json', 'Output as JSON (for scripting)')
    .action(async (options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const moment = options.at ? resolveMoment(db, options.at) : null;
            const files = moment ? db.listFilesAt(moment.at) : db.listAll();
            if (moment && !options.json) printMoment(moment);

            if (options.json) {
                console.log(JSON.stringify(files, null, 2));
                db.close();
                return;
            }

            if (files.length === 0) {
                ui.print();
                if (moment) ui.say('Nothing was stored at that time.');
                else ui.say('Nothing stored yet. `tas push <file>` stores your first file.');
                ui.print();
                db.close();
                return;
            }

            ui.title(ui.count(files.length, 'file'), ui.bytes(bytesOf(files)));
            ui.files(files, file => options.long
                ? [`${ui.bytes(file.stored_size)} sealed`, ui.count(file.chunks, 'chunk'), shortHash(file.hash), storedAt(file)]
                : [storedAt(file)]);
            ui.print();
            db.close();

        } catch (err) {
            ui.fail(`Error listing files: ${err.message}`);
            process.exit(1);
        }
    });

// ============== DELETE COMMAND ==============
program
    .command('delete <identifier>')
    .alias('rm')
    .description('Remove a file (it stays restorable while history is on)')
    .option('--hard', 'Also erase its old versions and delete the Telegram messages')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (identifier, options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            let fileRecord = db.findByHash(identifier) || db.findByName(identifier);
            if (!fileRecord) {
                ui.fail(`File not found: ${identifier}`);
                process.exit(1);
            }

            const keepHistory = keepsHistory(requireConfig(DATA_DIR));
            if (!options.hard && keepHistory) {
                ui.note(`You can bring it back later with \`tas restore "${fileRecord.filename}"\`. Use --hard to erase it and its old versions.`);
            } else if (!options.hard) {
                ui.note('Default delete removes the local index entry only — the encrypted copy stays on Telegram. Use --hard to also delete the Telegram message.');
            } else {
                ui.note('--hard deletes the Telegram message, but Telegram refuses to let bots delete messages older than 48 hours and may retain the underlying file blob (file_id can outlive the message). Treat as best-effort, not cryptographic erasure.');
            }

            ui.print();
            ui.files([fileRecord], file => [storedAt(file)]);
            ui.print();
            const confirmed = await confirm(
                `Delete "${fileRecord.filename}" from index${options.hard ? ', its old versions and the Telegram messages' : ' (Telegram copy retained)'}?`
            );

            if (confirmed) {
                const rawConfig = requireConfig(DATA_DIR);
                const password = await getAndVerifyPassword(options.password, DATA_DIR);
                const config = resolveConfig(rawConfig, password);
                warnIfMultiBot(config);
                const client = new TelegramPool(DATA_DIR, config.bots);
                const before = db.exportManifest({ includeShares: true });
                let erasable = [];
                if (options.hard) erasable = db.purgeFile(fileRecord.id);
                else db.retireFile(fileRecord.id, { reason: 'deleted', keepHistory });

                try {
                    await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: client });
                } catch (error) {
                    db.importManifest(before);
                    throw new Error(`Delete rolled back because the recovery manifest could not be updated: ${error.message}`);
                }

                await deleteMessages(client, erasable);
                ui.done(`Removed "${fileRecord.filename}"`);
            }

        } catch (err) {
            ui.fail(`Error deleting file: ${err.message}`);
            process.exit(1);
        }
    });

// ============== TIME TRAVEL ==============

/** Turn --at text into an index time, and note whether history reaches that far back. */
function resolveMoment(db, text) {
    const date = parseMoment(text);
    const at = toIndexTime(date);
    const completeSince = db.getHistoryCompleteSince();
    return { at, date, completeSince, complete: at >= completeSince };
}

function printMoment(moment) {
    ui.print();
    ui.say(`As it was ${moment.date.toLocaleString()}`);
    if (!moment.complete) {
        ui.warn(
            `History is only complete since ${fromIndexTime(moment.completeSince).toLocaleString()}. ` +
            'Files changed or deleted before that may be missing here.'
        );
    }
}

/** Same matching order as `tas pull`: exact hash, hash prefix, exact name, part of a name. */
function findRecord(records, identifier) {
    const needle = identifier.toLowerCase();
    return records.find(record => record.hash === identifier) ||
        records.find(record => record.hash.startsWith(identifier)) ||
        records.find(record => record.filename === identifier) ||
        records.find(record => record.filename.toLowerCase().includes(needle));
}

/** Delete messages and say how many Telegram refused (bots cannot delete after 48 hours). */
async function deleteMessages(pool, chunks) {
    let refused = 0;
    for (const chunk of chunks) {
        let deleted = false;
        try { deleted = await pool.deleteMessage(chunk.message_id, chunk.bot_id || null); } catch { }
        if (!deleted) refused++;
    }
    if (refused > 0) {
        ui.warn(
            `Telegram kept ${refused} of ${chunks.length} encrypted message(s). Bots cannot delete messages older than 48 hours; ` +
            'delete them in the bot\'s chat if you want them gone.'
        );
    }
}

async function openVault(passwordOption) {
    const rawConfig = requireConfig(DATA_DIR);
    const password = await getAndVerifyPassword(passwordOption, DATA_DIR);
    const config = resolveConfig(rawConfig, password);
    warnIfMultiBot(config);
    return { password, config, pool: new TelegramPool(DATA_DIR, config.bots) };
}

program
    .command('restore <path>')
    .description('Bring back a file or folder from the past without uploading it again ("/" is everything)')
    .option('--at <when>', 'The moment to go back to. Without it, only deleted files come back')
    .option('-o, --output <folder>', 'Download the old files into this folder and leave the storage as it is')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (target, options) => {
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        try {
            const rawConfig = requireConfig(DATA_DIR);
            db.init();
            const logical = normalizeLogicalPath(target, { allowRoot: true });
            const moment = options.at ? resolveMoment(db, options.at) : null;
            if (moment) printMoment(moment);
            const records = recordsUnder(moment ? db.listFilesAt(moment.at) : db.listDeleted(), logical);

            if (records.length === 0) {
                if (moment) throw new Error(`Nothing was stored at "${target}" at that time`);
                if (recordsUnder(db.listAll(), logical).length > 0) {
                    throw new Error(`Nothing deleted at "${target}". To go back to an older version, add --at, e.g. --at yesterday`);
                }
                throw new Error(`No deleted file found at "${target}". \`tas history\` lists what can be restored`);
            }

            const { password, config, pool } = await openVault(options.password);

            if (options.output) {
                let failed = 0;
                const names = nameWidth(records.map(record => record.filename));
                ui.print();
                for (const record of records) {
                    const live = new ui.Live(record.filename, { direction: 'open' });
                    try {
                        const outputPath = resolveLogicalPath(options.output, record.filename);
                        await retrieveFile(record, {
                            password,
                            dataDir: DATA_DIR,
                            outputPath,
                            config,
                            telegramPool: pool,
                            onByteProgress: ({ downloaded, total }) => live.progress(downloaded, total)
                        });
                        live.stop();
                        ui.files([record], () => [], { names });
                    } catch (error) {
                        failed++;
                        live.stop();
                        ui.fail(`${record.filename}: ${error.message}`);
                    }
                }
                ui.print();
                ui.done(`${ui.count(records.length - failed, 'file')} saved in ${options.output}${failed > 0 ? `, ${failed} failed` : ''}`);
                if (failed > 0) process.exitCode = 1;
                return;
            }

            const before = db.exportManifest({ includeShares: true });
            const { restored, unchanged } = db.restoreRecords(records, { keepHistory: keepsHistory(rawConfig) });
            if (restored.length > 0) {
                try {
                    await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: pool });
                } catch (error) {
                    db.importManifest(before);
                    throw new Error(`Restore rolled back because the recovery manifest could not be updated: ${error.message}`);
                }
            }
            const back = new Set(restored);
            if (restored.length > 0) {
                ui.print();
                ui.files(records.filter(record => back.has(record.filename)).slice(0, 20), () => ['back']);
                if (restored.length > 20) ui.note(`… and ${restored.length - 20} more`);
                ui.print();
            }
            ui.done(`Restored ${ui.count(restored.length, 'file')}`, unchanged.length > 0 ? `${unchanged.length} already the same` : '');
        } catch (error) {
            ui.fail(`Restore failed: ${error.message}`);
            process.exitCode = 1;
        } finally {
            db.close();
        }
    });

const historyCmd = program
    .command('history [path]')
    .description('Show old versions of a file, or what changed recently')
    .option('--json', 'Output as JSON (for scripting)')
    .action(async (target, options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();
        try {
            const all = db.listVersions();
            let versions = all;
            if (target) {
                const logical = normalizeLogicalPath(target, { allowRoot: true });
                versions = recordsUnder(all, logical);
                if (versions.length === 0) {
                    const match = findRecord(all, target);
                    if (match) versions = all.filter(version => version.filename === match.filename);
                }
            }
            if (options.json) {
                console.log(JSON.stringify(versions, null, 2));
                return;
            }

            const stats = db.getHistoryStats();
            const shown = versions.slice(0, 30);
            ui.title(target ? `Old versions of ${target}` : 'What changed', shown.length > 0 ? 'newest first' : '');
            if (shown.length === 0) {
                ui.note('No old versions yet.');
            } else {
                // For one file, its current version on top shows what the old ones became.
                const single = target && shown.every(version => version.filename === shown[0].filename)
                    ? db.findByExactName(shown[0].filename)
                    : null;
                ui.files([...(single ? [{ ...single, current: true }] : []), ...shown],
                    version => [`from ${storedAt(version)}`],
                    { lead: version => version.current ? ['now', 'current'] : [ui.when(fromIndexTime(version.removed_at)), version.reason] });
            }
            if (versions.length > 30) ui.note(`… and ${versions.length - 30} more (use --json for all)`);
            ui.print();
            ui.note((stats.versions > 0 ? `${ui.count(stats.versions, 'old version')}, ${ui.bytes(stats.bytes)} extra on Telegram. ` : '') +
                `Complete since ${fromIndexTime(stats.completeSince).toLocaleString()}.`);
            if (shown.length > 0) ui.note('Bring one back with `tas restore <path> --at "<when>"`.');
            if (!keepsHistory(rawConfig)) ui.say('History is off, so new changes are not kept. Turn it on with `tas history on`.');
            ui.print();
        } finally {
            db.close();
        }
    });

for (const [name, enabled, description] of [
    ['on', true, 'Keep old versions when files change or are deleted (default)'],
    ['off', false, 'Stop keeping old versions; the ones already kept stay until `tas history clear`']
]) {
    historyCmd.command(name).description(description).action(async () => {
        const rawConfig = requireConfig(DATA_DIR);
        if (keepsHistory(rawConfig) === enabled) {
            ui.note(`History is already ${name}`);
            return;
        }
        if (enabled) {
            // Changes made while it was off were not recorded.
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            db.setHistoryCompleteSince();
            db.close();
            delete rawConfig.history;
        } else {
            rawConfig.history = false;
        }
        saveConfig(DATA_DIR, rawConfig);
        ui.done(`History is ${name}`);
        ui.note('Restart a running `tas sync start` or `tas mount` to apply it there.');
    });
}

historyCmd
    .command('clear [path]')
    .description('Forget old versions for good: all of them, or those of one file or folder')
    .option('--older-than <age>', 'Only versions that ended before this, e.g. "90 days"')
    .option('--yes', 'Skip the confirmation')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (target, options) => {
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        try {
            requireConfig(DATA_DIR);
            db.init();
            const before = options.olderThan ? toIndexTime(parseMoment(options.olderThan)) : null;
            const pathPrefix = target ? normalizeLogicalPath(target) : null;
            const affected = recordsUnder(db.listVersions(), pathPrefix || '')
                .filter(version => before === null || version.removed_at <= before).length;
            if (affected === 0) {
                ui.note('No old versions to clear');
                return;
            }
            if (!options.yes) {
                if (!process.stdin.isTTY) throw new Error('Clearing history without a terminal needs --yes');
                if (!await confirm(`Forget ${affected} old version(s)? This cannot be undone. Current files are not touched.`)) return;
            }

            const { password, config, pool } = await openVault(options.password);
            const snapshot = db.exportManifest({ includeShares: true });
            const { versions, chunks } = db.clearVersions({ before, pathPrefix });
            try {
                await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: pool });
            } catch (error) {
                db.importManifest(snapshot);
                throw new Error(`Nothing was cleared because the recovery manifest could not be updated: ${error.message}`);
            }
            await deleteMessages(pool, chunks);
            ui.done(`Forgot ${versions} old version(s)`);
        } catch (error) {
            ui.fail(`Clear failed: ${error.message}`);
            process.exitCode = 1;
        } finally {
            db.close();
        }
    });

// ============== STATUS COMMAND ==============
program
    .command('status')
    .description('Show TAS status and statistics')
    .option('--json', 'Output as JSON (for scripting)')
    .action(async (options) => {
        const configPath = path.join(DATA_DIR, 'config.json');

        if (!fs.existsSync(configPath)) {
            if (options.json) {
                console.log(JSON.stringify({ initialized: false }));
            } else {
                ui.warn('TAS is not set up yet. Run `tas init` first.');
            }
            return;
        }

        const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();

        const files = db.listAll();
        const totalSize = files.reduce((acc, f) => acc + f.original_size, 0);
        const storedSize = files.reduce((acc, f) => acc + f.stored_size, 0);
        const savings = totalSize > 0 ? Math.round((1 - storedSize / totalSize) * 100) : 0;
        const bots = getBotEntries(config);
        const history = { enabled: keepsHistory(config), ...db.getHistoryStats() };

        if (options.json) {
            console.log(JSON.stringify({
                initialized: true,
                createdAt: config.createdAt,
                username: config.username || 'unknown',
                botCount: bots.length,
                enabledBots: bots.filter(bot => bot.enabled !== false).length,
                remoteManifest: config.remoteManifest || null,
                proof: (() => {
                    const summary = proofSummary(db);
                    return summary.drilled ? {
                        lastDrill: summary.latest.started_at,
                        chunksInTrouble: summary.standing,
                        fingerprinted: summary.counts.fingerprinted,
                        chunks: summary.counts.total,
                        damagedAtMostFraction: summary.bound?.fraction ?? null
                    } : null;
                })(),
                fileCount: files.length,
                totalSize,
                storedSize,
                savingsPercent: savings,
                history,
                dataDir: DATA_DIR
            }, null, 2));
            db.close();
            return;
        }

        const enabledBots = bots.filter(bot => bot.enabled !== false).length;
        ui.header(ui.crestId(config), [
            ui.strong(`${ui.count(files.length, 'file')}, ${ui.bytes(totalSize)}`),
            `${ui.bytes(storedSize)} on Telegram${savings > 0 ? `, ${savings}% smaller` : ''}`,
            `in @${bots[0]?.username || 'unknown'}${bots.length > 1 ? ` and ${ui.count(bots.length - 1, 'more bot')}` : ''}`,
            ui.faint(`since ${new Date(config.createdAt).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' })}, tas ${VERSION}`)
        ]);
        ui.facts([
            ['owner', config.username ? `@${config.username}` : 'unknown'],
            ['bots', `${enabledBots} of ${bots.length} enabled`],
            ['history', `${history.enabled ? 'on' : 'off'}, ${ui.count(history.versions, 'old version')}, ${ui.bytes(history.bytes)} extra`],
            ['recovery', config.remoteManifest
                ? `manifest from ${ui.when(new Date(config.remoteManifest.createdAt))}${config.remoteManifest.pinned ? ', pinned in the chat' : ', not pinned'}`
                : 'no manifest yet, the next upload publishes one'],
            ['proof', proofLine(proofSummary(db))],
            ['folder', DATA_DIR]
        ]);
        ui.print();
        db.close();
    });

// ============== MOUNT COMMAND ==============
program
    .command('mount <mountpoint>')
    .description('Mount Telegram storage as a local folder (Linux FUSE or current macFUSE)')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .option('--allow-other', 'Allow other local users and services such as Samba to access the mount')
    .option('--at <when>', 'Mount everything read-only as it was then, e.g. "last tuesday" or "2026-12-24 18:30"')
    .action(async (mountpoint, options) => {
        // Check the time before asking for a password.
        let moment = null;
        if (options.at) {
            requireConfig(DATA_DIR);
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            moment = resolveMoment(db, options.at);
            db.close();
        }

        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);

        const live = new ui.Live(path.basename(path.resolve(mountpoint)), { direction: 'open' }).update('mounting');

        try {
            // Resolve mount point to absolute path
            const absMount = path.resolve(mountpoint);

            // Dynamic import to avoid loading fuse-native if not needed
            const { TelegramFS } = await import('./fuse/mount.js');

            const tfs = new TelegramFS({
                dataDir: DATA_DIR,
                password,
                config,
                mountPoint: absMount,
                allowOther: options.allowOther,
                at: moment?.at
            });

            await tfs.initialize();
            await tfs.mount();

            live.stop();

            if (moment) printMoment(moment);
            ui.header(ui.crestId(rawConfig), [
                ui.strong(moment ? 'Your vault, as it was' : 'Your vault is a folder now'),
                ui.clean(absMount),
                moment ? 'Read-only. Copy out what you need.' : 'Copy, open and delete files as usual.',
                ui.faint('Ctrl+C unmounts it')
            ]);
            if (options.allowOther) ui.note('Shared access is on. Unix file permissions still apply.');

            // Handle graceful shutdown
            const cleanup = async () => {
                ui.print();
                await tfs.unmount();
                ui.done('Unmounted');
                process.exit(0);
            };

            process.on('SIGINT', cleanup);
            process.on('SIGTERM', cleanup);

            // Keep process running
            await new Promise(() => { });

        } catch (err) {
            live.stop();
            ui.fail(`Mount failed: ${err.message}`);
            ui.print();
            ui.note('Mounting needs FUSE on this computer:');
            ui.facts([
                ['Ubuntu, Debian', 'sudo apt install fuse libfuse-dev'],
                ['Fedora', 'sudo dnf install fuse fuse-devel'],
                ['macOS', 'install current macFUSE and Xcode Command Line Tools, then reinstall TAS'],
                ['Samba', 'enable user_allow_other in /etc/fuse.conf and mount with --allow-other']
            ]);
            process.exit(1);
        }
    });

// ============== UNMOUNT COMMAND ==============
program
    .command('unmount <mountpoint>')
    .alias('umount')
    .description('Unmount a previously mounted Telegram folder')
    .action(async (mountpoint) => {
        const absMount = path.resolve(mountpoint);

        try {
            const { execFileSync } = await import('child_process');

            // Match fuse-native's platform unmount mechanism without invoking a shell.
            const isMac = process.platform === 'darwin';
            const executable = isMac ? 'diskutil' : 'fusermount';
            const args = isMac ? ['unmount', 'force', absMount] : ['-u', absMount];
            execFileSync(executable, args, { stdio: 'pipe' });

            ui.done(`Unmounted ${absMount}`);
        } catch (err) {
            ui.fail(`Unmount failed: ${err.message}`);
            const retry = process.platform === 'darwin' ? `diskutil unmount force ${absMount}` : `fusermount -u ${absMount}`;
            ui.note(`Try: ${retry}`);
            process.exit(1);
        }
    });

// ============== TAG COMMAND ==============
const tagCmd = program
    .command('tag')
    .description('Manage file tags');

tagCmd
    .command('add <file> <tags...>')
    .description('Add tags to a file')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (file, tags, options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            const before = db.exportManifest({ includeShares: true });

            const fileRecord = db.findByHash(file) || db.findByName(file);
            if (!fileRecord) {
                ui.fail(`File not found: ${file}`);
                process.exit(1);
            }

            for (const tag of tags) {
                db.addTag(fileRecord.id, tag);
            }

            const rawConfig = requireConfig(DATA_DIR);
            const password = await getAndVerifyPassword(options.password, DATA_DIR);
            const config = resolveConfig(rawConfig, password);
            try {
                await backupRemoteManifest({ dataDir: DATA_DIR, password, config });
            } catch (error) {
                db.importManifest(before);
                throw new Error(`Tag update rolled back because the recovery manifest failed: ${error.message}`);
            }

            const allTags = db.getFileTags(fileRecord.id);
            ui.files([fileRecord], () => [allTags.join(', ')]);

            db.close();
        } catch (err) {
            ui.fail(err.message);
            process.exit(1);
        }
    });

tagCmd
    .command('remove <file> <tags...>')
    .description('Remove tags from a file')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (file, tags, options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            const before = db.exportManifest({ includeShares: true });

            const fileRecord = db.findByHash(file) || db.findByName(file);
            if (!fileRecord) {
                ui.fail(`File not found: ${file}`);
                process.exit(1);
            }

            for (const tag of tags) {
                db.removeTag(fileRecord.id, tag);
            }

            const rawConfig = requireConfig(DATA_DIR);
            const password = await getAndVerifyPassword(options.password, DATA_DIR);
            const config = resolveConfig(rawConfig, password);
            try {
                await backupRemoteManifest({ dataDir: DATA_DIR, password, config });
            } catch (error) {
                db.importManifest(before);
                throw new Error(`Tag update rolled back because the recovery manifest failed: ${error.message}`);
            }

            const allTags = db.getFileTags(fileRecord.id);
            ui.files([fileRecord], () => [allTags.length > 0 ? allTags.join(', ') : 'no tags']);

            db.close();
        } catch (err) {
            ui.fail(err.message);
            process.exit(1);
        }
    });

tagCmd
    .command('list [tag]')
    .description('List all tags, or files with a specific tag')
    .action(async (tag) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            if (tag) {
                // List files with this tag
                const files = db.findByTag(tag);
                if (files.length === 0) {
                    ui.say(`No files with tag "${tag}"`);
                } else {
                    ui.title(`Tagged "${tag}"`, ui.count(files.length, 'file'));
                    ui.files(files, file => [storedAt(file)]);
                    ui.print();
                }
            } else {
                // List all tags
                const tags = db.getAllTags();
                if (tags.length === 0) {
                    ui.say('No tags created yet. Use `tas tag add <file> <tag>` to add tags.');
                } else {
                    ui.title(ui.count(tags.length, 'tag'));
                    ui.table(tags.map(({ tag: name, count }) => [name, ui.count(count, 'file')]));
                    ui.print();
                }
            }

            db.close();
        } catch (err) {
            ui.fail(err.message);
            process.exit(1);
        }
    });

// ============== SYNC COMMAND ==============
const syncCmd = program
    .command('sync')
    .description('Folder sync (Dropbox-like auto-sync)');

syncCmd
    .command('add <folder>')
    .description('Register a folder for sync')
    .action(async (folder) => {
        try {
            const absPath = path.resolve(folder);

            if (!fs.existsSync(absPath)) {
                ui.fail(`Folder not found: ${absPath}`);
                process.exit(1);
            }

            if (!fs.statSync(absPath).isDirectory()) {
                ui.fail(`Not a directory: ${absPath}`);
                process.exit(1);
            }

            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            db.addSyncFolder(absPath);
            ui.done(`Added sync folder: ${absPath}`);
            ui.note('Use `tas sync start` to begin syncing');

            db.close();
        } catch (err) {
            ui.fail(err.message);
            process.exit(1);
        }
    });

syncCmd
    .command('remove <folder>')
    .description('Remove a folder from sync')
    .action(async (folder) => {
        try {
            const absPath = path.resolve(folder);

            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            db.removeSyncFolder(absPath);
            ui.done(`Removed sync folder: ${absPath}`);

            db.close();
        } catch (err) {
            ui.fail(err.message);
            process.exit(1);
        }
    });

syncCmd
    .command('status')
    .description('Show sync status')
    .action(async () => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const folders = db.getSyncFolders();
            const pending = db.getPendingUploads();
            const syncProcess = readSyncLock(DATA_DIR);

            if (syncProcess?.running) {
                ui.done('Sync is running', `process ${syncProcess.pid}`);
            } else if (syncProcess) {
                ui.say('Sync stopped without cleaning up. The next start takes care of it.');
            } else {
                ui.say('Sync is not running');
            }

            if (folders.length === 0) {
                ui.say('No folders registered for sync.');
                ui.note('Use `tas sync add <folder>` to add a folder.');
            } else {
                ui.title(ui.count(folders.length, 'folder'));
                for (const folder of folders) {
                    const states = db.getFolderSyncStates(folder.id);
                    const unstored = db.getUnstoredSyncPaths(folder.id);
                    ui.done(folder.local_path, folder.enabled ? '' : 'disabled');
                    ui.note(`Files tracked: ${states.length} | Stored: ${states.length - unstored.length}`);
                    if (unstored.length > 0) {
                        ui.print();
                        ui.warn(`${unstored.length} tracked file(s) have no stored copy:`);
                        for (const file of unstored.slice(0, 10)) ui.note(`  ${file}`);
                        if (unstored.length > 10) ui.note(`  … and ${unstored.length - 10} more`);
                        ui.note('Sync skips these. To upload them again: `tas sync start --reupload-missing`');
                    }
                }
                ui.print();
            }

            if (pending.length > 0) {
                ui.say(ui.count(pending.length, 'unfinished upload'));
                ui.files(pending, upload => [`${upload.uploaded_chunks} of ${ui.count(upload.total_chunks, 'chunk')}`]);
                ui.note('`tas sync start` resumes these automatically.');
            }

            db.close();
        } catch (err) {
            ui.fail(err.message);
            process.exit(1);
        }
    });

syncCmd
    .command('start')
    .description('Start syncing all registered folders')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .option('--password-file <path>', 'Read the encryption password from a private file')
    .option('-l, --limit <limit>', 'Bandwidth limit (e.g. 500k, 1m)')
    .option('--no-resume', 'Skip automatic recovery of interrupted uploads')
    .option('--reupload-missing', 'Upload tracked files again when their stored copy is gone')
    .action(async (options) => {
        let password;
        let config;
        try {
            const rawConfig = requireConfig(DATA_DIR);
            if (options.password && options.passwordFile) {
                throw new Error('Use either --password or --password-file, not both');
            }
            const passwordOption = options.passwordFile
                ? readPrivatePasswordFile(options.passwordFile)
                : options.password;
            password = await getAndVerifyPassword(passwordOption, DATA_DIR);
            config = resolveConfig(rawConfig, password);
        } catch (error) {
            ui.fail(`Sync failed: ${error.message}`);
            process.exit(1);
        }

        let limitRate = null;
        if (options.limit) {
            const match = options.limit.match(/^(\d+)([kmg]?)$/i);
            if (!match) {
                ui.fail('Invalid limit format. Use e.g. 500k, 1m');
                process.exit(1);
            }
            const val = parseInt(match[1]);
            const unit = match[2].toLowerCase();
            if (unit === 'k') limitRate = val * 1024;
            else if (unit === 'm') limitRate = val * 1024 * 1024;
            else if (unit === 'g') limitRate = val * 1024 * 1024 * 1024;
            else limitRate = val;

            ui.note(`Bandwidth limit: ${options.limit}/s`);
        }

        let syncLock = null;
        try {
            syncLock = acquireSyncLock(DATA_DIR);
            const { SyncEngine } = await import('./sync/sync.js');

            const syncEngine = new SyncEngine({
                dataDir: DATA_DIR,
                password,
                config,
                limitRate,
                autoResume: options.resume,
                reuploadMissing: options.reuploadMissing
            });

            await syncEngine.initialize();

            // Set up event handlers
            // Counts go on one moving line in a terminal and to the log elsewhere.
            let scan = null;
            const scanning = (folder, status) => {
                if (!process.stderr.isTTY) ui.note(status);
                else scan = (scan || new ui.Live(path.basename(folder))).update(status);
            };
            const endScan = () => {
                scan?.stop();
                scan = null;
            };
            let scanned = '';
            const stored = file => {
                const record = syncEngine.db.findByExactName(file);
                if (record) ui.files([record], () => [storedAt(record)], { names: 32 });
                else ui.done(file, 'stored');
            };

            syncEngine.on('sync-start', ({ folder }) => {
                scanned = folder;
                ui.title(folder);
            });

            syncEngine.on('sync-complete', ({ uploaded, skipped }) => {
                endScan();
                ui.note(`${uploaded} uploaded, ${skipped} unchanged`);
            });

            syncEngine.on('reupload-missing', ({ count }) => {
                ui.say(`${ui.count(count, 'tracked file')} with no stored copy, uploading the ones still in this folder`);
            });

            syncEngine.on('scan-progress', (progress) => {
                if (progress.phase === 'discover') {
                    scanning(scanned, `${progress.files} files across ${progress.directories} directories so far`);
                } else if (progress.phase === 'discovered') {
                    endScan();
                    ui.note(`${ui.count(progress.files, 'file')} across ${ui.count(progress.directories, 'directory', 'directories')}`);
                } else if (progress.phase === 'check') {
                    scanning(scanned, `checked ${progress.checked} of ${progress.total}  ${progress.file}`);
                }
            });

            let upload = null;
            const endUpload = () => {
                upload?.stop();
                upload = null;
            };

            syncEngine.on('file-upload-start', ({ file }) => {
                endScan();
                if (process.stderr.isTTY) upload = new ui.Live(file).update('uploading');
            });

            syncEngine.on('progress', ({ message }) => upload?.update(message));

            syncEngine.on('file-upload-complete', ({ file }) => {
                endUpload();
                stored(file);
            });

            syncEngine.on('file-upload-error', ({ file, error }) => {
                endUpload();
                ui.fail(`${file}: ${error}`);
            });

            syncEngine.on('manifest-error', ({ error }) => {
                ui.warn(`Files synced, but remote recovery manifest failed: ${error}`);
            });

            syncEngine.on('resume-upload-start', ({ file }) => {
                if (process.stderr.isTTY) upload = new ui.Live(file).update('finishing an interrupted upload');
            });

            syncEngine.on('resume-upload-complete', ({ file }) => {
                endUpload();
                stored(file);
            });

            syncEngine.on('resume-upload-error', ({ file, error }) => {
                endUpload();
                ui.warn(`Could not resume ${file}: ${error}`);
            });

            syncEngine.on('resume-complete', ({ completed, remaining }) => {
                ui.note(`${ui.count(completed, 'interrupted upload')} finished, ${remaining} still pending`);
            });

            syncEngine.on('staging-pruned', ({ removed, reclaimedBytes }) => {
                ui.note(`Cleaned ${removed} stale staging director${removed === 1 ? 'y' : 'ies'} (${ui.bytes(reclaimedBytes)})`);
            });

            syncEngine.on('watch-start', ({ folder }) => {
                ui.note(`Watching ${folder}`);
            });

            syncEngine.on('watch-error', ({ folder, error }) => {
                ui.fail(`Cannot watch ${folder}: ${error}`);
            });

            // Install shutdown handlers before the initial scan. Large or slow
            // mounted folders must remain interruptible while startup is active.
            let stopping = false;
            const cleanup = () => {
                if (stopping) return;
                stopping = true;
                ui.stopLive();
                ui.print();
                syncEngine.stop();
                syncLock.release();
                ui.done('Sync stopped');
                // A handled shutdown is clean. This also prevents
                // Restart=on-failure service managers from reviving it.
                process.exit(0);
            };
            const onSigint = () => cleanup();
            const onSigterm = () => cleanup();

            process.once('SIGINT', onSigint);
            process.once('SIGTERM', onSigterm);

            // Start syncing
            await syncEngine.start();

            if (!syncEngine.running) return;

            ui.print();
            ui.done('In sync. Changes upload by themselves.', `process ${process.pid}, Ctrl+C stops it`);
            ui.print();

            // Keep process running
            await new Promise(() => { });

        } catch (err) {
            syncLock?.release();
            ui.stopLive();
            ui.fail(`Sync failed: ${err.message}`);
            process.exit(1);
        }
    });

syncCmd
    .command('pull')
    .description('Download all Telegram files to sync folders (two-way sync)')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .action(async (options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        warnIfMultiBot(config);

        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const folders = db.getSyncFolders();
            if (folders.length === 0) {
                ui.warn('No sync folders registered. Use `tas sync add <folder>` first.');
                process.exit(0);
            }

            // Get all files from Telegram index
            const files = db.listAll();
            if (files.length === 0) {
                ui.say('Nothing stored yet.');
                process.exit(0);
            }

            ui.title(ui.count(files.length, 'file'), `into ${folders[0].local_path}`);
            const names = nameWidth(files.map(file => file.filename));

            // Download each file that matches a sync folder.
            // Remote files are stored under their sync relative path
            // (customName at upload time), so join directly. A local file
            // is skipped only when its content hash matches the index —
            // existence alone is not enough (edited files must re-pull).
            // Each file goes to the first folder only to avoid duplicates
            // when several folders are registered.
            let downloaded = 0;
            let skipped = 0;
            const { hashFile } = await import('./crypto/encryption.js');
            const telegramPool = new TelegramPool(DATA_DIR, config.bots);

            for (const file of files) {
                const folder = folders[0];
                let targetPath;
                try {
                    targetPath = resolveLogicalPath(folder.local_path, file.filename);
                } catch (error) {
                    ui.fail(`Refusing unsafe logical path ${file.filename}: ${error.message}`);
                    continue;
                }

                // Skip only when local content already matches the index
                if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
                    try {
                        const localHash = await hashFile(targetPath);
                        if (localHash === file.hash) {
                            skipped++;
                            continue;
                        }
                    } catch {
                        // Hash failed — fall through and re-download
                    }
                }

                // Ensure directory exists
                const targetDir = path.dirname(targetPath);
                if (!fs.existsSync(targetDir)) {
                    fs.mkdirSync(targetDir, { recursive: true });
                }

                const live = new ui.Live(file.filename, { direction: 'open' });
                try {
                    await retrieveFile(file, {
                        password,
                        dataDir: DATA_DIR,
                        outputPath: targetPath,
                        config,
                        telegramPool,
                        onByteProgress: ({ downloaded: received, total }) => live.progress(received, total)
                    });

                    // Update sync state
                    const hash = await hashFile(targetPath);
                    const stats = fs.statSync(targetPath);
                    db.updateSyncState(folder.id, file.filename, hash, stats.mtimeMs);

                    live.stop();
                    ui.files([file], () => ['saved'], { names });
                    downloaded++;
                } catch (err) {
                    live.stop();
                    ui.fail(`${file.filename}: ${err.message}`);
                }
            }

            ui.print();
            ui.done(`${downloaded} downloaded, ${skipped} already the same`);

            db.close();
        } catch (err) {
            ui.stopLive();
            ui.fail(`Pull failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== VERIFY COMMAND ==============
program
    .command('verify')
    .description('Check Telegram references; use --deep to download, decrypt, and hash every file')
    .option('-p, --password <password>', 'Encryption password')
    .option('--deep', 'Download, authenticate, decompress, and SHA-256 verify every file')
    .action(async (options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        warnIfMultiBot(config);

        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const files = db.listAll();
            if (files.length === 0) {
                ui.say('Nothing stored yet.');
                process.exit(0);
            }

            const client = new TelegramPool(DATA_DIR, config.bots);
            const entries = files.map(file => ({ file, chunks: db.getChunks(file.id) }));
            const allChunks = entries.flatMap(entry => entry.chunks);

            ui.title(`Checking ${ui.count(files.length, 'file')}`, options.deep ? 'downloading and opening every one' : 'asking Telegram for every chunk');
            const names = nameWidth(files.map(file => file.filename));

            // One pass over every chunk, several at a time, instead of one call after another.
            let live = new ui.Live('Telegram', { direction: 'open' }).update('asking about every chunk');
            const census = await runCensus({
                pool: client,
                chunks: allChunks,
                concurrency: 8,
                onProgress: ({ done, total }) => live.update(`${done.toLocaleString('en-US')} of ${ui.count(total, 'chunk')}`)
            });
            live.stop();

            // What Telegram just said also goes into the drill's ledger.
            const at = new Date().toISOString();
            db.registerChunks(at);
            db.db.transaction(() => {
                allChunks.forEach((chunk, index) => {
                    const state = census.states[index];
                    if (state === 'alive' || state === 'missing') db.markChunkSeen(chunk.bot_id || 'primary', chunk.message_id, at, state === 'alive');
                });
            })();

            let valid = 0;
            let missing = 0;
            let errors = [];
            const verifyDir = options.deep ? fs.mkdtempSync(path.join(os.tmpdir(), 'tas-verify-')) : null;
            // A big vault would print thousands of lines: then only the files in trouble get one.
            const terse = files.length > 300 && !options.deep;
            let position = 0;

            for (const { file, chunks } of entries) {
                const states = chunks.map(() => census.states[position++]);
                let fileValid = true;

                if (chunks.length !== file.chunks) {
                    fileValid = false;
                    errors.push({ file: file.filename, error: `The index has ${chunks.length} of ${file.chunks} chunks` });
                } else if (chunks.some(chunk => !chunk.file_telegram_id)) {
                    fileValid = false;
                    errors.push({ file: file.filename, error: 'Missing Telegram file ID' });
                } else if (states.includes('missing')) {
                    fileValid = false;
                    errors.push({
                        file: file.filename,
                        chunk: chunks[states.indexOf('missing')].chunk_index,
                        error: 'A chunk is gone from where it was stored'
                    });
                } else if (states.includes('unreachable')) {
                    fileValid = false;
                    errors.push({ file: file.filename, error: 'Could not ask Telegram (connection problem), run it again' });
                }

                if (fileValid && options.deep) {
                    live = new ui.Live(file.filename, { direction: 'open' }).update('checking');
                    try {
                        const verifyPath = path.join(verifyDir, String(file.id));
                        await retrieveFile(file, {
                            password,
                            dataDir: DATA_DIR,
                            outputPath: verifyPath,
                            config,
                            telegramPool: client,
                            onByteProgress: ({ downloaded, total }) => live.progress(downloaded, total)
                        });
                        try { fs.unlinkSync(verifyPath); } catch { }
                    } catch (error) {
                        fileValid = false;
                        errors.push({ file: file.filename, error: `Deep verification failed: ${error.message}` });
                    }
                    live.stop();
                }

                if (!terse || !fileValid) {
                    ui.files([file], () => [fileValid ? 'ok' : 'damaged or missing'], { names, alert: !fileValid });
                }
                if (fileValid) valid++;
                else missing++;
            }

            ui.print();
            if (verifyDir) {
                try { fs.rmSync(verifyDir, { recursive: true, force: true }); } catch { }
            }
            if (errors.length > 0) {
                ui.warn(`${missing} of ${ui.count(files.length, 'file')} cannot be read back`);
                for (const err of errors) ui.note(`  ${err.file}: ${err.error}`);
                ui.note('If you still have them, store them again with `tas push <file>`.');
            } else {
                ui.done(valid === 1
                    ? `The file ${options.deep ? 'came back intact' : 'is still on Telegram'}`
                    : `All ${ui.count(valid, 'file')} ${options.deep ? 'came back intact' : 'are still on Telegram'}`);
            }

            ui.print();
            db.close();

        } catch (err) {
            ui.stopLive();
            ui.fail(`Verification failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== DRILL COMMAND ==============
/** The drill's result as a screen. */
function showDrill(result, { chunks }) {
    const { biopsy, census, zero, proof } = result;
    ui.title('Vault drill', `${ui.count(result.coverage.total, 'chunk')} in the vault`);
    const rows = [];
    if (biopsy) {
        const parts = [];
        if (biopsy.asked === 0 && biopsy.rechecked === 0) {
            parts.push(proof.population === 0
                ? 'nothing to read: no chunk has a fingerprint yet'
                : 'every fingerprinted chunk has already been read back in this window');
        } else {
            parts.push(`${biopsy.verified} matched their fingerprint`);
            if (biopsy.learned) parts.push(`${ui.count(biopsy.learned, 'new fingerprint')} learned`);
            if (biopsy.failed) parts.push(`${biopsy.failed} changed`);
            if (biopsy.gone) parts.push(`${biopsy.gone} gone`);
            if (biopsy.unreadable) parts.push(`${biopsy.unreadable} could not be read`);
            if (biopsy.rechecked) parts.push(`${biopsy.repaired} of ${biopsy.rechecked} earlier problems fine now`);
        }
        rows.push(['biopsy', parts.join(', ')]);
        if (biopsy.bytes > 0) rows.push(['', ui.faint(`${ui.bytes(biopsy.bytes)} read in ${result.seconds < 10 ? result.seconds.toFixed(1) : Math.round(result.seconds)}s`)]);
    }
    if (census) {
        rows.push(['census', census.missing > 0
            ? `${ui.count(census.missing, 'chunk')} of ${census.checked.toLocaleString('en-US')} no longer on Telegram`
            : `Telegram still knows all ${census.checked.toLocaleString('en-US')} chunks${census.unreachable ? `, ${census.unreachable} could not be asked` : ''}`]);
    }
    if (zero) {
        if (zero.error) rows.push(['from zero', `failed: ${zero.error}`]);
        else {
            rows.push(['from zero', `rebuilt in a scratch folder from the token and password alone: ${ui.count(zero.files, 'file')}`
                + (!zero.opened ? ''
                    : zero.opened.partial
                        ? `, read the first ${ui.bytes(zero.opened.bytes)} of ${ui.clean(zero.opened.filename)} (${ui.bytes(zero.opened.size)}, too big to open whole)${zero.opened.fingerprinted ? ' and it matched its fingerprint' : ''}`
                        : `, opened ${ui.clean(zero.opened.filename)} (${ui.bytes(zero.opened.size)}) and its hash matched`)]);
            rows.push(['', ui.faint(`recovery point saved ${ui.ago(new Date(zero.createdAt))}`)]);
        }
    }
    if (rows.length > 0) ui.facts(rows);

    ui.print();
    const bound = proof.bound;
    if (!bound) {
        ui.say('No proof yet: nothing has been drawn from a fingerprinted chunk in this window.');
        ui.note('New uploads are fingerprinted as they go. Older chunks get theirs the first time a drill or a download reads them, and count from the next window.');
    } else if (bound.exact) {
        const all = proof.population === 1 ? 'The only fingerprinted chunk was'
            : proof.population === 2 ? 'Both fingerprinted chunks were'
            : `Every one of the ${ui.count(proof.population, 'fingerprinted chunk')} was`;
        ui.say(`${all} read back this window${proof.failed ? `, ${proof.failed} did not match` : ' and matched'}.`);
    } else {
        ui.say(`${proof.failed === 0 ? '95% sure that under' : '95% sure that at most'} ${percent(bound.fraction)} of the ${ui.count(proof.population, 'fingerprinted chunk')} are damaged.`);
        ui.note(`${ui.count(proof.probed, 'chunk')} drawn since ${ui.when(new Date(result.windowStart))}, ${proof.failed === 0 ? 'none failed' : `${proof.failed} failed`}. More drills tighten it.`);
    }
    if (result.coverage.fingerprinted < result.coverage.total) {
        ui.note(`${result.coverage.fingerprinted.toLocaleString('en-US')} of ${result.coverage.total.toLocaleString('en-US')} chunks have a fingerprint so far. \`tas verify --deep\` adds the rest for certain, a drill adds a few each time.`);
    }
    if (zero && !zero.error && zero.notInRecovery.length > 0) {
        ui.warn(`${ui.count(zero.notInRecovery.length, 'file')} added since the recovery point was saved`, 'Run `tas index backup` to save a new one.');
    }

    if (result.ambiguousChunks > 0) {
        ui.note(`${ui.count(result.ambiguousChunks, 'chunk')} skipped: another chunk from an earlier chat has the same Telegram message number. Remove the entry that cannot be read (\`tas rm --hard <file>\`) and the drill checks the other again.`);
    }
    ui.print();
    if (result.problems > 0) {
        const headline = [];
        if (result.problemChunks.length > 0) headline.push(`${ui.count(result.problemChunks.length, 'chunk')} in trouble`);
        if (zero?.error) headline.push('the recovery point could not be rebuilt');
        ui.warn(headline.join(', '),
            result.files.length > 0 ? `In: ${result.files.slice(0, 10).map(ui.clean).join(', ')}${result.files.length > 10 ? `, and ${result.files.length - 10} more` : ''}. If you still have them, remove the unreadable entry with \`tas rm --hard <file>\`, then store the file again with \`tas push <file>\`.` : '');
    } else if (chunks !== 0 || census || zero) {
        ui.done('Nothing wrong found');
    }
    ui.print();
}

program
    .command('drill')
    .description('Read a sample of your vault back from Telegram and say how sure that makes us')
    .option('-p, --password <password>', 'Encryption password')
    .option('--chunks <n>', `Chunks to read back, about 19 MiB each (default ${DEFAULT_CHUNKS}, 0 skips the reading)`)
    .option('--budget <size>', 'Stop reading at about this much, for example 500M')
    .option('--census', 'Also ask Telegram about every chunk. Nothing is downloaded')
    .option('--from-zero', 'Also rebuild the vault from a bot token and the password alone, and open a file')
    .option('--notify [when]', 'Tell the storage chat: "problems" (default) or "always". Counts only, never names')
    .option('--history', 'Show earlier drills instead of running one')
    .option('--json', 'Print the result as JSON. Exit code 0 is clean, 1 problems, 2 could not run')
    .action(async (options) => {
        const json = Boolean(options.json);
        const fail = message => {
            if (json) console.log(JSON.stringify({ ok: false, error: message }));
            else ui.fail(message);
            process.exit(2);
        };
        const rawConfig = loadConfig(DATA_DIR);
        if (!rawConfig) fail('TAS is not set up yet. Run `tas init` first.');

        if (options.history) {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            const audits = db.listAudits({ limit: 200 });
            const summary = proofSummary(db);
            db.close();
            if (json) {
                console.log(JSON.stringify({ ok: true, audits, summary }, null, 2));
                return;
            }
            ui.title('Earlier drills', summary.drilled ? proofLine(summary) : 'none yet');
            if (audits.length === 0) {
                ui.say('No drill has run yet. `tas drill` reads a sample back from Telegram.');
                ui.print();
                return;
            }
            ui.print(`  ${ui.strip(proofStrip(audits))}  ${ui.faint('last 30 days')}`);
            ui.print();
            ui.table(audits.slice(0, 15).map(audit => [
                ui.when(new Date(audit.started_at)),
                `${audit.checked} read`,
                audit.problems > 0 ? `${audit.problems} in trouble` : 'clean',
                audit.bytes > 0 ? ui.bytes(audit.bytes) : '',
                (audit.detail?.parts || []).join(' + ')
            ]));
            ui.print();
            return;
        }

        let chunks;
        let budget = null;
        try {
            chunks = options.chunks === undefined ? DEFAULT_CHUNKS : Number(options.chunks);
            if (!Number.isInteger(chunks) || chunks < 0) throw new Error('--chunks must be a whole number, 0 or more');
            if (options.budget) budget = parseSize(options.budget);
            if (options.notify !== undefined && options.notify !== true && !['problems', 'always'].includes(options.notify)) {
                throw new Error('--notify takes "problems" or "always"');
            }
        } catch (error) {
            fail(error.message);
        }

        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        if (!json) warnIfMultiBot(config);

        let live = null;
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            const files = db.listAll();
            if (files.length === 0) {
                db.close();
                if (json) console.log(JSON.stringify({ ok: true, empty: true }));
                else ui.say('Nothing stored yet.');
                return;
            }

            const pool = new TelegramPool(DATA_DIR, config.bots);
            if (!json) live = new ui.Live('Vault drill', { direction: 'open' }).update('starting');
            const phase = { biopsy: 'reading chunks back', census: 'asking Telegram', zero: 'rebuilding from nothing' };
            const result = await runDrill({
                db,
                pool,
                chunks,
                bytes: budget,
                census: Boolean(options.census),
                fromZero: options.fromZero
                    ? () => rehearseRecovery({ config, password, localFiles: files, onStep: step => live?.update(step) })
                    : null,
                onProgress: progress => live?.update(progress.total
                    ? `${phase[progress.phase]}: ${progress.done.toLocaleString('en-US')} of ${progress.total.toLocaleString('en-US')}`
                    : phase[progress.phase])
            });
            live?.stop();

            let notified = null;
            const when = options.notify === true ? 'problems' : options.notify;
            if (when && (result.problems > 0 || when === 'always')) {
                // Telegram sees this message, so it carries counts and never a name.
                const text = result.problems > 0
                    ? `tas drill found a problem: ${ui.count(result.problemChunks.length, 'chunk')} gone or changed` +
                      `${result.zero?.error ? ', and the recovery point could not be opened' : ''}. Run tas drill on your computer for details.`
                    : `tas drill: all clear. ${ui.count(result.biopsy?.verified || 0, 'chunk')} read back` +
                      `${result.proof.bound && !result.proof.bound.exact ? `, 95% sure under ${percent(result.proof.bound.fraction)} damaged` : ''}.`;
                try {
                    await pool.sendText(text, config.remoteManifest?.botId || null, { silent: result.problems === 0 });
                    notified = true;
                } catch (error) {
                    notified = false;
                    if (!json) ui.warn('Could not send the message to the chat', error.message);
                }
            }

            const audits = db.listAudits({ limit: 200 });
            db.close();
            if (json) {
                console.log(JSON.stringify({ ok: result.problems === 0, notified, ...result }, null, 2));
            } else {
                showDrill(result, { chunks });
                ui.print(`  ${ui.strip(proofStrip(audits))}  ${ui.faint('last 30 days')}`);
                ui.print();
            }
            process.exitCode = result.problems > 0 ? 1 : 0;
        } catch (error) {
            live?.stop();
            ui.stopLive();
            if (json) console.log(JSON.stringify({ ok: false, error: error.message }));
            else ui.fail(`The drill could not run: ${error.message}`);
            process.exit(2);
        }
    });

// ============== SEARCH COMMAND ==============
program
    .command('search <query>')
    .description('Search files by name or tag')
    .option('-t, --tag', 'Search by tag instead of filename')
    .action(async (query, options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const results = options.tag
                ? db.searchByTag(query)
                : db.search(query);

            if (results.length === 0) {
                ui.say(`No files found matching "${query}"`);
                db.close();
                return;
            }

            ui.title(`"${query}"`, ui.count(results.length, 'file'));
            ui.files(results, file => [storedAt(file), (file.tags || '').replaceAll(',', ', ')]);
            ui.print();
            db.close();
        } catch (err) {
            ui.fail(`Search failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== RESUME COMMAND ==============
program
    .command('resume')
    .description('Resume interrupted uploads')
    .option('--parallel <n>', 'Chunks sent at once, 1 to 16 (default: what each storage suits)')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .option('-y, --yes', 'Resume all pending uploads without prompting')
    .option('--clear', 'Clear pending uploads and staged files instead of resuming')
    .action(async (options) => {
        useParallel(options);
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const pending = db.getPendingUploads();
            // Leftovers from pre-2.5 interrupted uploads (before processFile
            // cleaned up partial rows atomically). Offer to clear them so a
            // retry doesn't hit a phantom "duplicate hash".
            let orphans = [];
            try { orphans = db.getIncompleteUploads(); } catch { orphans = []; }

            if (pending.length === 0 && orphans.length === 0) {
                ui.say('No interrupted uploads found.');
                db.close();
                return;
            }

            if (orphans.length > 0) {
                ui.warn(`${orphans.length} incomplete file record(s) from interrupted uploads (pre-2.5):`);
                for (const o of orphans) {
                    ui.done(`  ${o.filename}`, `${o.actual_chunks} of ${ui.count(o.chunks, 'chunk')}`);
                }
                ui.note('Current versions clean up partial uploads automatically.');
                ui.note('Clear these leftovers, then re-run `tas push <file>` to retry.');

                if (await confirm('Delete incomplete file records now?', true)) {
                    for (const o of orphans) {
                        try { db.deleteFileCascade(o.id); } catch { }
                    }
                    ui.done('Cleared incomplete uploads. Retry with `tas push <file>`');
                }
                orphans = [];
            }

            if (pending.length === 0) {
                db.close();
                return;
            }

            ui.title(ui.count(pending.length, 'unfinished upload'));
            ui.files(pending, upload => [
                `${upload.uploaded_chunks} of ${ui.count(upload.total_chunks, 'chunk')} sent`,
                `started ${ui.when(fromIndexTime(upload.created_at))}`
            ]);
            ui.print();

            let action = options.clear ? 'clear' : options.yes ? 'resume' : null;
            if (!action) {
                action = await ask({
                    type: 'list',
                    message: 'What should happen to them?',
                    choices: [
                        { name: 'Finish them', value: 'resume' },
                        { name: 'Throw them away', value: 'clear' },
                        { name: 'Nothing for now', value: 'cancel' }
                    ]
                });
            }

            if (action === 'cancel') {
                db.close();
                return;
            }

            if (action === 'clear') {
                const rawConfig = requireConfig(DATA_DIR);
                const password = await getAndVerifyPassword(options.password, DATA_DIR);
                const config = resolveConfig(rawConfig, password);
                const result = await clearPendingUploads({ dataDir: DATA_DIR, config, db });
                ui.done(`Cleared ${result.cleared} pending upload${result.cleared === 1 ? '' : 's'}`);
                db.close();
                return;
            }

            // Resume uploads
            const rawConfig = loadConfig(DATA_DIR);
            if (!rawConfig) {
                ui.fail('TAS is not set up yet. Run `tas init` first.');
                db.close();
                return;
            }

            // Get and verify password
            const password = await getAndVerifyPassword(options.password, DATA_DIR);
            const config = resolveConfig(rawConfig, password);
            warnIfMultiBot(config);

            let live = null;
            const result = await resumePendingUploads({
                dataDir: DATA_DIR,
                password,
                config,
                db,
                onUploadStart: upload => { live = new ui.Live(upload.filename); },
                onChunkStart: (upload, chunk) => live?.update(`chunk ${chunk.chunk_index + 1} of ${upload.total_chunks}`),
                onUploadComplete: upload => {
                    live?.stop();
                    ui.files([upload], () => ['stored']);
                },
                onUploadError: (upload, error) => {
                    live?.stop();
                    ui.fail(`${upload.filename}: ${error.message}`);
                },
                onManifestError: error => ui.warn(`Uploads resumed, but recovery manifest failed: ${error.message}`)
            });
            db.close();
            if (result.remaining === 0) {
                ui.done('All uploads finished');
            } else {
                ui.warn(`${result.remaining} upload(s) remain incomplete. Review the errors above or clear them with \`tas resume --clear\`.`);
                process.exitCode = 1;
            }

        } catch (err) {
            ui.fail(`Resume failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== SHARE COMMAND ==============
const shareCmd = program
    .command('share')
    .description('Share files via temporary download links');

shareCmd
    .command('create <file>')
    .description('Create a temporary download link for a file')
    .option('-e, --expire <duration>', 'Expiry duration (e.g. 1h, 24h, 7d)', '24h')
    .option('-m, --max-downloads <n>', 'Maximum number of downloads', '1')
    .option('--port <port>', 'HTTP server port', '3000')
    .option('--host <host>', 'HTTP server bind address (default 127.0.0.1; use 0.0.0.0 for LAN)', '127.0.0.1')
    .option('-p, --password <password>', 'Encryption password')
    .action(async (file, options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);

        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const fileRecord = db.findByHash(file) || db.findByName(file);
            if (!fileRecord) {
                ui.fail(`File not found: ${file}`);
                process.exit(1);
            }

            // Generate token and calculate expiry
            const { generateToken, parseDuration } = await import('./share/server.js');
            const token = generateToken();
            const expiresAt = new Date(Date.now() + parseDuration(options.expire)).toISOString();
            const maxDownloads = parseInt(options.maxDownloads) || 1;

            // Add share to DB
            db.addShare(fileRecord.id, token, expiresAt, maxDownloads);

            // Start share server
            const { ShareServer } = await import('./share/server.js');
            const port = parseInt(options.port) || 3000;

            const server = new ShareServer({
                dataDir: DATA_DIR,
                password,
                config,
                port,
                host: options.host || '127.0.0.1'
            });

            await server.initialize();
            await server.start();

            const open = options.host && options.host !== '127.0.0.1' && options.host !== 'localhost';
            const address = options.host === '0.0.0.0' ? '<your-lan-ip>' : options.host;
            ui.print();
            ui.files([fileRecord], () => [`${ui.count(maxDownloads, 'download')} within ${options.expire}`]);
            ui.print();
            ui.facts([
                ['this computer', `http://localhost:${port}/d/${token}`],
                ...(open ? [['your network', `http://${address}:${port}/d/${token}`]] : [])
            ]);
            ui.print();
            if (options.host === '0.0.0.0') {
                ui.warn('Anyone on your network can fetch this link until it expires.');
            } else if (!open) {
                ui.note('Only this computer can open it. Use --host 0.0.0.0 to share it on your network.');
            }
            ui.note('The link works while this runs. Ctrl+C stops it.');
            ui.note(`To cancel the link for good: tas share revoke ${token.substring(0, 8)}`);

            // Handle graceful shutdown
            const cleanup = async () => {
                ui.print();
                await server.stop();
                ui.done('Sharing stopped');
                process.exit(0);
            };

            process.on('SIGINT', cleanup);
            process.on('SIGTERM', cleanup);

            // Keep process running
            await new Promise(() => { });

        } catch (err) {
            ui.fail(`Share failed: ${err.message}`);
            process.exit(1);
        }
    });

shareCmd
    .command('list')
    .description('List all active share links')
    .action(async () => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            // Clean expired first
            const cleaned = db.cleanExpiredShares();
            if (cleaned > 0) {
                ui.note(`${ui.count(cleaned, 'expired link')} removed`);
            }

            const shares = db.listShares();

            if (shares.length === 0) {
                ui.say('No active shares. Use `tas share create <file>` to create one.');
            } else {
                const hashes = new Map(db.listAll().map(file => [file.id, file.hash]));
                ui.title(ui.count(shares.length, 'shared file'));
                ui.files(shares.map(share => ({ ...share, hash: hashes.get(share.file_id) })), share => [
                    share.token.substring(0, 8),
                    `${share.download_count} of ${ui.count(share.max_downloads, 'download')}`,
                    `until ${ui.when(new Date(share.expires_at))}`
                ]);
                ui.print();
            }

            db.close();
        } catch (err) {
            ui.fail(err.message);
            process.exit(1);
        }
    });

shareCmd
    .command('revoke <token>')
    .description('Revoke a share link')
    .action(async (token) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            // Support partial token match
            const shares = db.listShares();
            const match = shares.find(s => s.token === token || s.token.startsWith(token));

            if (!match) {
                ui.fail(`Share not found: ${token}`);
                process.exit(1);
            }

            db.revokeShare(match.token);
            ui.done(`Revoked share for "${match.filename}"`);

            db.close();
        } catch (err) {
            ui.fail(err.message);
            process.exit(1);
        }
    });

// ============== DOCTOR COMMAND ==============
program
    .command('doctor')
    .description('Run self-diagnostics and check system health')
    .option('-p, --password <password>', 'Encryption password (to verify every configured Telegram bot)')
    .action(async (options) => {
        ui.title('Check-up', `tas ${VERSION}`);

        const checks = [];
        let configuredBots = [];
        const report = (status, label, detail) => {
            checks.push({ label, status, detail });
            ui.check(status, label, detail);
        };
        const ok = label => report('ok', label);
        const warn = (label, detail) => report('warn', label, detail);
        const fail = (label, detail) => report('fail', label, detail);

        // 1. Check Node.js version
        const nodeVer = process.versions.node;
        const major = parseInt(nodeVer.split('.')[0]);
        if (major >= 18) ok(`Node.js ${nodeVer}`);
        else warn(`Node.js ${nodeVer}`, 'Requires >= 18.0.0');

        // 2. Check data directory
        if (fs.existsSync(DATA_DIR)) ok(`Data directory: ${DATA_DIR}`);
        else warn('Data directory missing', `Run \`tas init\` to create ${DATA_DIR}`);

        // 3. Check config
        const configPath = path.join(DATA_DIR, 'config.json');
        if (fs.existsSync(configPath)) {
            try {
                const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
                if (config.configVersion === 3 && Array.isArray(config.bots)) {
                    const enabled = config.bots.filter(bot => bot.enabled !== false).length;
                    ok(`Config v3 (${config.bots.length} bot(s), ${enabled} enabled)`);
                    const telegramEnabled = config.bots.filter(bot => bot.enabled !== false && isTelegramBot(bot)).length;
                    if (telegramEnabled > 1) warn('Experimental multi-bot mode enabled', MULTI_BOT_WARNING);
                }
                else if (config.configVersion === 2) ok('Config v2 (encrypted token)');
                else if (config.botToken) warn('Config v1 (plaintext token)', 'Re-run `tas init` to encrypt token');
                else fail('Config invalid', 'Missing bot token');

                configuredBots = getBotEntries(config);
                if (configuredBots.length > 0 && configuredBots.filter(isTelegramBot).every(bot => bot.chatId !== undefined && bot.chatId !== null)) {
                    ok(`Storage chats configured: ${configuredBots.length}`);
                }
                else fail('Chat ID missing', 'Run `tas init`');

                const endpointCount = configuredBots.filter(bot => bot.customApiUrl).length;
                if (endpointCount > 0) ok(`Custom Bot API endpoint configured for ${endpointCount} bot(s)`);
            } catch (e) {
                fail('Config corrupted', e.message);
            }
        } else {
            warn('Config not found', 'Run `tas init`');
        }

        // 4. Check database
        const dbPath = path.join(DATA_DIR, 'index.db');
        if (fs.existsSync(dbPath)) {
            try {
                const db = new FileIndex(dbPath);
                db.init();
                const stats = db.getStats();
                ok(`Database: ${stats.file_count} files, ${ui.bytes(stats.total_original)} total`);
                const integrity = db.getFileIntegritySummary();
                const zeroChunkFiles = Number(integrity.zero_chunk_files || 0);
                const incompleteFiles = Number(integrity.incomplete_files || 0);
                const partialFiles = Math.max(0, incompleteFiles - zeroChunkFiles);
                if (zeroChunkFiles > 0) {
                    warn(
                        `${zeroChunkFiles} file record(s) have no chunk metadata`,
                        'They are hidden from mounts. Run `tas index repair` to inspect them.'
                    );
                }
                if (partialFiles > 0) {
                    warn(
                        `${partialFiles} file record(s) have incomplete chunk sets`,
                        'They are hidden from mounts. Preserve them for manual recovery or use `tas index rebuild`.'
                    );
                }
                const oversized = db.db.prepare('SELECT COUNT(*) AS count FROM chunks WHERE size > ?')
                    .get(HOSTED_BOT_API_DOWNLOAD_LIMIT).count;
                if (oversized > 0) {
                    const endpointHint = configuredBots.some(bot => bot.customApiUrl)
                        ? 'A custom endpoint is configured. Every bot that owns an oversized chunk must use one.'
                        : 'Run a local Bot API server, then set it with `tas bot endpoint <url> --password <password>`.';
                    warn(
                        `${oversized} legacy chunk(s) exceed the hosted 20 MB getFile limit`,
                        `${endpointHint} New uploads use 19 MiB payloads.`
                    );
                } else {
                    ok('Chunk sizes are hosted Bot API round-trip safe');
                }
                const configuredIds = new Set(configuredBots.map(bot => bot.id));
                for (const owner of db.getChunkOwners()) {
                    if (configuredBots.length === 0 || configuredIds.has(owner.bot_id)) continue;
                    fail(
                        `${owner.count} stored chunk(s) belong to bot "${owner.bot_id}", which is not configured`,
                        `Their files cannot be read. Add the same Telegram bot back with \`tas bot add --name ${owner.bot_id}\`.`
                    );
                }
                const pointer = loadConfig(DATA_DIR)?.remoteManifest;
                if (!pointer) {
                    warn('No recovery point published yet', 'The next upload publishes one, or run `tas index backup`.');
                } else if (pointer.pinned) {
                    ok(`Recovery point pinned in the chat, saved ${ui.ago(new Date(pointer.createdAt))}`);
                } else {
                    warn(
                        'Recovery point is not pinned in the chat',
                        'On a new computer a bot token and the password could not find it. Run `tas index backup` to pin one. ' +
                        'Some chats refuse pins: then keep a copy of config.json.'
                    );
                }
                const proof = proofSummary(db);
                if (!proof.drilled) {
                    warn('The vault has never been drilled', 'Run `tas drill` to read a sample back from Telegram and see how sure that makes us.');
                } else if (proof.standing > 0) {
                    fail(`${ui.count(proof.standing, 'chunk')} known to be damaged or gone`, 'Run `tas drill` for the files that are affected.');
                } else {
                    ok(`Last drill ${ui.ago(new Date(proof.latest.started_at))}, nothing wrong found`);
                }
                const leftOut = loadConfig(DATA_DIR)?.remoteManifest?.versionsLeftOut || 0;
                if (leftOut > 0) {
                    warn(
                        `${leftOut} old version(s) did not fit in the recovery manifest`,
                        'Current files are safe. These old versions are lost if index.db is lost. Trim with `tas history clear --older-than "90 days"`.'
                    );
                }
                db.close();
            } catch (e) {
                fail('Database error', e.message);
            }
        } else {
            warn('Database not found', 'Will be created on first upload');
        }

        // 5. Check the native FUSE stack with a real mount/read/unmount smoke test
        try {
            const { checkFuseRuntime } = await import('./fuse/mount.js');
            const fuse = await checkFuseRuntime();
            if (fuse.supported) ok('FUSE runtime: mount → readdir → unmount passed');
            else warn('FUSE mount unavailable', fuse.reason);
        } catch (e) {
            warn('FUSE smoke test failed', e.message);
        }

        // 6. Check disk space
        try {
            const { execFileSync } = await import('child_process');
            const df = execFileSync('df', ['-h', DATA_DIR], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
            const lines = df.split('\n');
            if (lines.length > 1) {
                const parts = lines[1].split(/\s+/);
                const avail = parts[3] || 'unknown';
                const usage = parts[4] || 'unknown';
                if (parseInt(usage) > 90) warn(`Disk space: ${avail} free (${usage} used)`, 'Running low!');
                else ok(`Disk space: ${avail} free (${usage} used)`);
            }
        } catch (e) { /* ignore */ }

        // 7. Security check
        const iterations = 600000;
        ok(`Encryption: AES-256-GCM, PBKDF2-SHA512 ${iterations.toLocaleString()} iterations`);

        // 8. Telegram connectivity (authenticated only when we can decrypt
        // the token without prompting — never block doctor on a password).
        try {
            const cfgRaw = loadConfig(DATA_DIR);
            const pw = options.password || process.env.TAS_PASSWORD;
            if (!cfgRaw) {
                warn('Telegram connectivity not checked', 'Run `tas init` first');
            } else if (cfgRaw.botToken || pw) {
                if (!cfgRaw.botToken && !verifyPassword(pw, cfgRaw)) throw new Error('Incorrect password');
                const { bots } = resolveConfig(cfgRaw, pw);
                for (const bot of bots) {
                    try {
                        const me = await new TelegramClient(DATA_DIR).initialize(bot.botToken, bot.customApiUrl || null);
                        ok(`Telegram connectivity: "${bot.id}" OK (@${me.username})`);
                    } catch (e) {
                        fail(`Telegram connectivity: "${bot.id}" failed`, e.message);
                    }
                }
            } else {
                warn('Telegram connectivity not checked', 'Set TAS_PASSWORD or use --password to verify');
            }
        } catch (e) {
            fail('Telegram connectivity failed', e.message);
        }

        // Summary
        const fails = checks.filter(c => c.status === 'fail').length;
        const warns = checks.filter(c => c.status === 'warn').length;
        ui.print();
        if (fails > 0) ui.say(`${ui.count(fails, 'problem')} to fix${warns > 0 ? `, ${ui.count(warns, 'warning')}` : ''}.`);
        else if (warns > 0) ui.say(`TAS works. ${ui.count(warns, 'warning')}.`);
        else ui.say('Everything works.');
        ui.print();
    });

program.parse();
