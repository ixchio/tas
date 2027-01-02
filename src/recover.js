/**
 * Rebuild a vault on a machine that has nothing but a bot token and the password.
 *
 * A bot cannot read a chat's history, but it can read the chat's pinned
 * message, and `writeRemoteManifest` pins the newest recovery point there. The
 * recovery point carries the file index and the vault's own details (crest,
 * name, bots, chats), so no config.json is needed.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { TelegramClient } from './telegram/client.js';
import { TelegramPool } from './telegram/pool.js';
import { httpStatus } from './telegram/network.js';
import { Encryptor } from './crypto/encryption.js';
import { FileIndex } from './db/index.js';
import { MANIFEST_CAPTION, MANIFEST_FILENAME, decodeManifest } from './manifest.js';
import { encryptBotToken, resolveConfig, saveConfig } from './utils/cli-helpers.js';
import { newCrestId } from './utils/ui.js';

/**
 * `tas drill --from-zero` opens the smallest file to prove the whole chain. When
 * even that one is bigger than this (bytes on Telegram), it reads only the
 * file's first chunk through the rebuilt index instead of downloading the file.
 */
export const OPEN_LIMIT = 64 * 1024 * 1024;

/** A failure with a known cause and a sentence the person can act on. */
export class RecoveryError extends Error {
    constructor(code, message, options) {
        super(message, options);
        this.name = 'RecoveryError';
        this.code = code;
    }
}

/** Connect with a token. Chat is optional: finding it may need the person to write to the bot. */
export async function connectBot({ token, apiUrl = null, chatId = null, dataDir = os.tmpdir() }) {
    const client = new TelegramClient(dataDir);
    const info = await client.initialize(token, apiUrl);
    if (chatId !== null && chatId !== undefined) client.setChatId(chatId);
    return { client, info };
}

/** The chat's newest pinned message, provided it is a TAS recovery point. */
export async function findPinnedRecoveryPoint(client) {
    let pinned;
    try {
        pinned = await client.getPinnedMessage();
    } catch (error) {
        if (httpStatus(error) === 400) {
            throw new RecoveryError(
                'no-chat',
                `Telegram does not know chat ${client.chatId} for this bot. Send the bot a message and try again, or check the chat id.`,
                { cause: error }
            );
        }
        throw error;
    }
    if (!pinned) {
        throw new RecoveryError(
            'no-pin',
            'Nothing is pinned in this chat. TAS 3.4 and newer pin a recovery point every time they save the index. ' +
            'A vault last saved by an older TAS needs its old config.json instead. With several bots, try the token of the one that saved last.'
        );
    }
    const document = pinned.document;
    if (!document?.file_id || (pinned.caption !== MANIFEST_CAPTION && document.file_name !== MANIFEST_FILENAME)) {
        throw new RecoveryError('not-manifest', 'The message pinned in this chat is not a TAS recovery point.');
    }
    return {
        messageId: String(pinned.message_id),
        fileId: document.file_id,
        size: document.file_size ?? null,
        sentAt: pinned.date ? new Date(pinned.date * 1000).toISOString() : null
    };
}

/**
 * A pool of bots may have saved the recovery point through any of them, so it
 * can be in any of their chats. Try each in turn; the first that has one wins.
 * When none has, the first bot's explanation is the one worth showing.
 *
 * @param {Array<{ client: object }>} candidates connected bots, most likely first
 * @returns {Promise<object>} the winning candidate, with its `point`
 */
export async function findRecoveryPointAmong(candidates) {
    let first = null;
    for (const candidate of candidates) {
        try {
            return { ...candidate, point: await findPinnedRecoveryPoint(candidate.client) };
        } catch (error) {
            // A connection problem says nothing about the pin: do not hide it behind "nothing is pinned".
            if (!(error instanceof RecoveryError)) throw error;
            first ??= error;
        }
    }
    throw first || new RecoveryError('no-bot', 'No bot to try.');
}

/** Download and open the recovery point. A wrong password shows up here. */
export async function openRecoveryPoint({ client, point, password }) {
    const encrypted = await client.downloadFile(point.fileId);
    try {
        return decodeManifest(encrypted, password);
    } catch (error) {
        throw new RecoveryError('bad-password', 'Wrong password, or the recovery point is damaged.', { cause: error });
    }
}

const botIdFrom = name => String(name || 'bot')
    .toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'bot';

/**
 * The config a machine needs to talk to this vault again.
 *
 * @param {object} options
 * @param {object} options.manifest       the opened recovery point
 * @param {string} options.password
 * @param {object} options.point          where it was found (from findPinnedRecoveryPoint)
 * @param {{ token: string, info: { username?: string }, chatId: number|string, apiUrl?: string|null }} options.primary
 *        the bot whose chat held the recovery point
 * @param {Array<{ token: string, info: { username?: string }, apiUrl?: string|null }>} [options.extraBots]
 * @returns {{ config: object, missingBots: object[] }}
 *   missingBots are bots the vault used that no token was given for
 */
export function buildVaultConfig({ manifest, password, point, primary, extraBots = [] }) {
    const vault = manifest.vault || {};
    const known = Array.isArray(vault.bots) ? vault.bots : [];
    const named = info => known.find(bot => bot.username && bot.username === info?.username);
    const entry = (id, token, info, chatId, apiUrl) => ({
        id,
        encryptedBotToken: encryptBotToken(token, password),
        chatId,
        username: info?.username,
        ...(apiUrl ? { customApiUrl: apiUrl } : {}),
        enabled: true,
        createdAt: manifest.createdAt
    });

    const telegramBots = known.filter(bot => !bot.type || bot.type === 'telegram');
    const primaryMeta = named(primary.info) || telegramBots.find(bot => bot.id === 'primary') || telegramBots[0] || null;
    const primaryId = primaryMeta?.id || 'primary';
    const bots = [entry(primaryId, primary.token, primary.info, primary.chatId, primary.apiUrl || primaryMeta?.customApiUrl)];
    for (const extra of extraBots) {
        const meta = named(extra.info);
        const id = meta?.id || botIdFrom(extra.info?.username);
        if (bots.some(bot => bot.id === id)) continue;
        bots.push(entry(id, extra.token, extra.info, meta?.chatId ?? primary.chatId, extra.apiUrl || meta?.customApiUrl));
    }

    const config = {
        bots,
        passwordHash: new Encryptor(password).getPasswordHash(),
        ...(vault.username ? { username: vault.username } : {}),
        createdAt: vault.createdAt || manifest.createdAt,
        crest: vault.crest || newCrestId(),
        configVersion: 3,
        ...(vault.history === false ? { history: false } : {}),
        remoteManifest: {
            version: 1,
            botId: primaryId,
            messageId: point.messageId,
            fileId: point.fileId,
            createdAt: manifest.createdAt,
            files: manifest.files.length,
            chunks: manifest.chunks.length,
            versions: (manifest.versions || []).length,
            versionsLeftOut: 0,
            fingerprints: (manifest.fingerprints || []).length,
            pinned: true,
            pinnedAt: new Date().toISOString()
        }
    };
    return { config, missingBots: known.filter(meta => !bots.some(bot => bot.id === meta.id)) };
}

/** Write config.json and index.db into `dataDir`. */
export function writeRecoveredVault({ dataDir, config, manifest }) {
    fs.mkdirSync(dataDir, { recursive: true });
    saveConfig(dataDir, config);
    const index = new FileIndex(path.join(dataDir, 'index.db'));
    index.init();
    try {
        index.importManifest(manifest);
        const integrity = index.db.pragma('integrity_check', { simple: true });
        if (integrity !== 'ok') throw new Error(`SQLite integrity check failed after recovery: ${integrity}`);
    } finally {
        index.close();
    }
}

/**
 * Rebuild the vault in a scratch folder from bot tokens and the password alone,
 * the way a fresh machine would, and open one file through the rebuilt index.
 * Nothing from the real vault's config.json or index is used for the rebuild.
 *
 * @param {object} options
 * @param {object} options.config     resolved config (bots with tokens), only used for the tokens and chats
 * @param {string} options.password
 * @param {object[]} [options.localFiles] the real index's files, to see what the recovery point lacks
 * @param {number} [options.openLimit]   largest file (stored bytes) to download whole
 * @param {(step: string) => void} [options.onStep]
 */
export async function rehearseRecovery({ config, password, localFiles = null, openLimit = OPEN_LIMIT, onStep }) {
    // Uploads delete TAS_TMP_DIR whenever it is empty, so it may not exist right now.
    const root = process.env.TAS_TMP_DIR ? path.resolve(process.env.TAS_TMP_DIR) : os.tmpdir();
    fs.mkdirSync(root, { recursive: true });
    const workDir = fs.mkdtempSync(path.join(root, 'tas-zero-'));
    try {
        // The bot that holds the recovery point comes first, but any of them may.
        const preferred = config.remoteManifest?.botId;
        const order = [...config.bots].sort((a, b) => (b.id === preferred) - (a.id === preferred));
        const connected = [];
        for (const bot of order.filter(bot => bot.enabled !== false)) {
            const { client, info } = await connectBot({
                token: bot.botToken, apiUrl: bot.customApiUrl || null, chatId: bot.chatId, dataDir: workDir
            });
            connected.push({ bot, client, info });
        }
        if (connected.length === 0) throw new RecoveryError('no-bot', 'No enabled bot to try.');

        onStep?.('looking for the pinned recovery point');
        const found = await findRecoveryPointAmong(connected);

        onStep?.('opening it with the password');
        const manifest = await openRecoveryPoint({ client: found.client, point: found.point, password });

        const { config: rebuilt } = buildVaultConfig({
            manifest,
            password,
            point: found.point,
            primary: { token: found.bot.botToken, info: found.info, chatId: found.bot.chatId, apiUrl: found.bot.customApiUrl || null },
            extraBots: connected.filter(other => other !== found).map(other => ({
                token: other.bot.botToken, info: other.info, apiUrl: other.bot.customApiUrl || null
            }))
        });
        onStep?.('rebuilding the index in a scratch folder');
        writeRecoveredVault({ dataDir: workDir, config: rebuilt, manifest });

        const key = file => `${file.filename}\u0000${file.hash}`;
        const inRecovery = new Set(manifest.files.map(key));
        const notInRecovery = localFiles ? localFiles.filter(file => !inRecovery.has(key(file))) : [];

        // Open the smallest real file through the rebuilt index: token, password,
        // pinned message, index, chunk, decryption and hash, all in one go. A
        // vault of only big files would make that a long download, so then only
        // the first chunk is read and checked against what the index knows.
        let opened = null;
        const index = new FileIndex(path.join(workDir, 'index.db'));
        index.init();
        const candidates = index.listReadableFiles().filter(file => file.original_size > 0)
            .sort((a, b) => a.stored_size - b.stored_size);
        const smallest = candidates[0] || null;
        const firstChunk = smallest ? index.getChunks(smallest.id).sort((a, b) => a.chunk_index - b.chunk_index)[0] : null;
        const knownFingerprint = firstChunk
            ? index.getChunkCheck(firstChunk.bot_id || 'primary', String(firstChunk.message_id))?.sha256 || null
            : null;
        index.close();
        if (smallest) {
            const resolved = resolveConfig(rebuilt, password);
            const pool = new TelegramPool(workDir, resolved.bots);
            if (smallest.stored_size <= openLimit) {
                onStep?.(`opening ${smallest.filename} from the rebuilt index`);
                const { retrieveFile } = await import('./index.js');
                const outputPath = path.join(workDir, 'opened');
                const result = await retrieveFile(smallest, {
                    password, dataDir: workDir, outputPath, config: resolved, telegramPool: pool
                });
                opened = { filename: smallest.filename, size: result.size };
            } else {
                onStep?.(`reading the first chunk of ${smallest.filename} through the rebuilt index`);
                const data = await pool.downloadFile(firstChunk.file_telegram_id, firstChunk.bot_id || null);
                if (data.length < 64 || data.subarray(0, 4).toString('latin1') !== 'WAS1') {
                    throw new RecoveryError('bad-chunk', `The first chunk of ${smallest.filename} does not start like a TAS chunk.`);
                }
                if (firstChunk.size && data.length !== firstChunk.size) {
                    throw new RecoveryError('bad-chunk', `The first chunk of ${smallest.filename} is ${data.length} bytes, the index says ${firstChunk.size}.`);
                }
                if (knownFingerprint && crypto.createHash('sha256').update(data).digest('hex') !== knownFingerprint) {
                    throw new RecoveryError('bad-chunk', `The first chunk of ${smallest.filename} does not match its fingerprint.`);
                }
                opened = { filename: smallest.filename, size: smallest.original_size, partial: true, bytes: data.length, fingerprinted: Boolean(knownFingerprint) };
            }
        }

        return {
            pinnedAt: found.point.sentAt,
            createdAt: manifest.createdAt,
            files: manifest.files.length,
            chunks: manifest.chunks.length,
            fingerprints: (manifest.fingerprints || []).length,
            notInRecovery,
            opened
        };
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { }
        // Leave no empty staging folder behind, as uploads do.
        if (process.env.TAS_TMP_DIR) {
            try { fs.rmdirSync(root); } catch { }
        }
    }
}
