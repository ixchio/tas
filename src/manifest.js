/**
 * Encrypted remote index manifest.
 *
 * Telegram file IDs are not discoverable from ciphertext alone. TAS therefore
 * keeps a compact encrypted snapshot of files/chunks/tags and stores
 * the latest manifest pointer in config.json. Losing index.db is recoverable as
 * long as config.json, the password, and the manifest message still exist.
 *
 * The newest manifest is also pinned in the chat, and it carries what config.json
 * holds besides secrets (crest, bot names and chats). A bot can read a chat's
 * pinned message without any history, so a bot token and the password are enough
 * to rebuild the whole vault on a machine that has nothing (`tas recover`).
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import zlib from 'zlib';
import { FileIndex } from './db/index.js';
import { Encryptor } from './crypto/encryption.js';
import { TelegramPool } from './telegram/pool.js';
import { getBotEntries, loadConfig, saveConfig } from './utils/cli-helpers.js';
import { MAX_CHUNK_SIZE } from './utils/chunker.js';

const queues = new Map();

/** What the recovery point looks like in Telegram, so it can be found again. */
export const MANIFEST_FILENAME = 'tas-index.m1';
export const MANIFEST_CAPTION = 'tas:m1';

/**
 * What a fresh machine needs to know about a vault besides its files: the look,
 * the name, and which bots and chats hold the chunks. Never a token.
 */
export function describeVault(config) {
    if (!config) return null;
    return {
        crest: config.crest || null,
        username: config.username || null,
        createdAt: config.createdAt || null,
        history: config.history !== false,
        bots: getBotEntries(config).map(bot => ({
            id: bot.id,
            username: bot.username || null,
            chatId: bot.chatId ?? null,
            customApiUrl: bot.customApiUrl || null,
            ...(bot.type && bot.type !== 'telegram' ? { type: bot.type, storage: bot.storage || null } : {}),
            enabled: bot.enabled !== false
        }))
    };
}

/**
 * Encode the index for upload. The current files always come first: when the
 * history makes the manifest too big for one message, fingerprints go first
 * (a drill learns them again) and then the oldest versions are left out of
 * the recovery point (they stay in the local index).
 */
function encodeManifest(snapshot, password, maxBytes) {
    const encode = manifest => new Encryptor(password).encrypt(
        zlib.gzipSync(Buffer.from(JSON.stringify(manifest)), { level: 9 })
    );
    let encrypted = encode(snapshot);
    if (encrypted.length > maxBytes && snapshot.fingerprints?.length > 0) {
        snapshot = { ...snapshot, fingerprints: [], fingerprintsLeftOut: snapshot.fingerprints.length };
        encrypted = encode(snapshot);
    }
    while (encrypted.length > maxBytes && snapshot.versions.length > 0) {
        const newestFirst = [...snapshot.versions].sort((a, b) =>
            a.removed_at < b.removed_at ? 1 : a.removed_at > b.removed_at ? -1 : b.id - a.id
        );
        const versions = newestFirst.slice(0, Math.floor(newestFirst.length / 2));
        const dropped = newestFirst[versions.length];
        const kept = new Set(versions.map(version => version.id));
        snapshot = {
            ...snapshot,
            versions,
            versionChunks: snapshot.versionChunks.filter(chunk => kept.has(chunk.version_id)),
            historyCompleteSince: dropped.removed_at > snapshot.historyCompleteSince
                ? dropped.removed_at
                : snapshot.historyCompleteSince
        };
        encrypted = encode(snapshot);
    }
    return { snapshot, encrypted };
}

/**
 * Which bot keeps the recovery point. A pool used to pick one by hashing the
 * time, so the newest copy could sit in any of its chats and one bot token could
 * not find it. It now stays with the bot that kept the last one, or else with the
 * primary (or first enabled) bot.
 */
function recoveryBotId(pool, config, previous, routingKey) {
    // Only a Telegram chat can pin the recovery point, and only a bot token can find it.
    const enabled = getBotEntries(config || {}).filter(bot => bot.enabled !== false && (!bot.type || bot.type === 'telegram'));
    if (previous?.botId && enabled.some(bot => bot.id === previous.botId)) return previous.botId;
    const home = enabled.find(bot => bot.id === 'primary') || enabled[0];
    return home ? home.id : pool.selectBotId(routingKey, 0);
}

async function writeRemoteManifest({ dataDir, password, config, telegramPool, maxBytes = MAX_CHUNK_SIZE }) {
    const db = new FileIndex(path.join(dataDir, 'index.db'));
    db.init();
    const full = db.exportManifest();
    db.close();
    full.vault = describeVault(loadConfig(dataDir));

    const { snapshot, encrypted } = encodeManifest(full, password, maxBytes);
    if (encrypted.length > maxBytes) {
        throw new Error(
            `Encrypted index manifest is ${encrypted.length} bytes, above the single-message recovery limit. ` +
            'Refusing to publish an incomplete recovery point.'
        );
    }

    const pool = telegramPool || new TelegramPool(dataDir, config.bots);
    const routingKey = `manifest:${snapshot.createdAt}`;
    const current = loadConfig(dataDir);
    const botId = recoveryBotId(pool, current, current?.remoteManifest, routingKey);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-manifest-'));
    const manifestPath = path.join(tempDir, MANIFEST_FILENAME);
    fs.writeFileSync(manifestPath, encrypted, { mode: 0o600 });

    let result;
    try {
        result = await pool.sendFile(manifestPath, MANIFEST_CAPTION, { botId, routingKey, chunkIndex: 0 });
    } finally {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { }
    }

    const rawConfig = loadConfig(dataDir);
    if (!rawConfig) throw new Error('Config disappeared while publishing remote manifest');
    const previous = rawConfig.remoteManifest;
    rawConfig.remoteManifest = {
        version: 1,
        botId: result.botId,
        messageId: String(result.messageId),
        fileId: result.fileId,
        createdAt: snapshot.createdAt,
        files: snapshot.files.length,
        chunks: snapshot.chunks.length,
        versions: snapshot.versions.length,
        versionsLeftOut: full.versions.length - snapshot.versions.length,
        fingerprints: snapshot.fingerprints?.length || 0
    };
    saveConfig(dataDir, rawConfig);

    // Pin it, so a bot token and the password are enough to find it again. A
    // chat that refuses pins still has its recovery point; `tas doctor` says so.
    let pinned = false;
    if (typeof pool.pinMessage === 'function') {
        try {
            await pool.pinMessage(result.messageId, result.botId);
            pinned = true;
        } catch { }
    }
    const pointer = loadConfig(dataDir);
    if (pointer?.remoteManifest?.messageId === String(result.messageId)) {
        pointer.remoteManifest.pinned = pinned;
        if (pinned) pointer.remoteManifest.pinnedAt = new Date().toISOString();
        saveConfig(dataDir, pointer);
    }

    // The new pointer is durable locally before the prior recovery point is
    // removed. Failure to remove merely leaves an encrypted orphan manifest.
    if (previous?.messageId && String(previous.messageId) !== String(result.messageId)) {
        if (previous.pinned && typeof pool.unpinMessage === 'function') {
            try { await pool.unpinMessage(previous.messageId, previous.botId || null); } catch { }
        }
        try { await pool.deleteMessage(previous.messageId, previous.botId || null); } catch { }
    }
    return { ...rawConfig.remoteManifest, pinned };
}

/** Serialize manifest writes inside one TAS process (notably sync workers). */
export function backupRemoteManifest(options) {
    const key = path.resolve(options.dataDir);
    const previous = queues.get(key) || Promise.resolve();
    const next = previous.catch(() => { }).then(() => writeRemoteManifest(options));
    queues.set(key, next);
    return next.finally(() => {
        if (queues.get(key) === next) queues.delete(key);
    });
}

export async function downloadRemoteManifest({ dataDir, password, config, telegramPool }) {
    const rawConfig = loadConfig(dataDir);
    const pointer = rawConfig?.remoteManifest;
    if (!pointer?.fileId) {
        throw new Error('No remote manifest pointer exists in config.json');
    }

    const pool = telegramPool || new TelegramPool(dataDir, config.bots);
    const encrypted = await pool.downloadFile(pointer.fileId, pointer.botId || null);
    return decodeManifest(encrypted, password);
}

/** Open a downloaded manifest: authenticate, decompress, check its shape. */
export function decodeManifest(encrypted, password) {
    let manifest;
    try {
        const compressed = new Encryptor(password).decrypt(encrypted);
        manifest = JSON.parse(zlib.gunzipSync(compressed).toString('utf8'));
    } catch (error) {
        throw new Error(`Remote manifest authentication/decode failed: ${error.message}`);
    }
    if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || !Array.isArray(manifest.chunks)) {
        throw new Error('Remote manifest is malformed or unsupported');
    }
    return manifest;
}
