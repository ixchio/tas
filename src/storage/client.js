/**
 * Storage other than Telegram, shaped like a Telegram client so the pool can route
 * chunks to it the same way it routes them to a bot.
 *
 * An object is named after the id tas keeps in its index: `chunks/<id>`. The id
 * fills both the "message id" and the "file id" of a chunk, so reads, checks and
 * deletes need nothing else.
 */

import crypto from 'crypto';
import fs from 'fs';
import { pipeline } from 'stream/promises';
import { S3Client } from './s3.js';
import { FolderStore } from './folder.js';
import { DRIVE_PROVIDERS, createDrive } from './drives.js';
import { isRetryable } from '../telegram/network.js';
import { Semaphore } from '../utils/parallel.js';

export const STORAGE_TYPES = ['s3', 'folder', ...Object.keys(DRIVE_PROVIDERS)];

/** A bot entry that is Telegram unless it says otherwise. */
export const isTelegramBot = bot => !bot?.type || bot.type === 'telegram';

/** What a person sees for a storage entry, with no secret in it. */
export function describeStorage(bot) {
    if (bot.type === 's3') return `S3 ${bot.storage?.bucket}${bot.storage?.prefix ? `/${bot.storage.prefix}` : ''} at ${bot.storage?.endpoint}`;
    if (bot.type === 'folder') return `folder ${bot.storage?.directory}`;
    if (DRIVE_PROVIDERS[bot.type]) return DRIVE_PROVIDERS[bot.type].label;
    return 'Telegram';
}

function createBackend(bot) {
    const options = bot.storage || {};
    if (bot.type === 's3') {
        const credentials = JSON.parse(bot.botToken || '{}');
        return new S3Client({ ...options, ...credentials });
    }
    if (bot.type === 'folder') return new FolderStore(options);
    if (DRIVE_PROVIDERS[bot.type]) return createDrive(bot.type, options, JSON.parse(bot.botToken || '{}'));
    throw new Error(`Unknown storage type "${bot.type}"`);
}

async function withRetry(operation, attempts = 4, baseDelayMs = 400) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await operation();
        } catch (error) {
            if (attempt >= attempts - 1 || !(isRetryable(error) || error?.cause?.code === 'ECONNRESET')) throw error;
            await new Promise(resolve => setTimeout(resolve, baseDelayMs * 2 ** attempt));
        }
    }
}

export class StorageClient {
    /** `maxParallelSends`: how many chunks may be on the way to this storage at once. */
    constructor(bot, { maxParallelSends = 3 } = {}) {
        this.bot = bot;
        this.backend = createBackend(bot);
        this.customApiUrl = null;
        this._sends = new Semaphore(maxParallelSends);
    }

    setChatId() { /* a storage has no chat */ }

    /**
     * Runs one request. When a drive says its sign-in has ended (the person's approval ran out,
     * or the app's ID or secret is no longer accepted), the error says what to run, so that
     * "failed (HTTP 400)" is never the last word.
     */
    async guard(operation) {
        try {
            return await operation();
        } catch (error) {
            if (error?.signInEnded && !error.tasHint) {
                const id = this.bot.id;
                const fix = error.signInEnded === 'app'
                    ? `The app ID or secret for ${describeStorage(this.bot)} is no longer accepted. Run \`tas bot relogin ${id} --new-app\` to enter them again`
                    : `The sign-in to ${describeStorage(this.bot)} has ended. Run \`tas bot relogin ${id}\` to sign in again, and what is stored there is readable again`;
                error.message = `${fix} (${error.message})`;
                error.tasHint = true;
            }
            throw error;
        }
    }

    keyFor(id) { return this.backend.nativeIds ? id : `chunks/${id}`; }

    async sendFile(filePath, caption = '', options = {}) {
        return this._sends.run(async () => {
            const id = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
            const stored = await this.guard(() => withRetry(() => this.backend.put(this.keyFor(id), filePath)));
            const finalId = typeof stored === 'string' ? stored : id; // Google Drive names its own files
            return { messageId: finalId, fileId: finalId, timestamp: Math.floor(Date.now() / 1000) };
        });
    }

    async downloadFile(fileId) {
        return this.guard(() => withRetry(() => this.backend.get(this.keyFor(fileId))));
    }

    async downloadFileToPath(fileId, destPath) {
        const data = await this.downloadFile(fileId);
        await pipeline(async function* () { yield data; }, fs.createWriteStream(destPath));
        return destPath;
    }

    /** Asks whether the object is still there. Rejects with a 404 when it is not. */
    async getFileInfo(fileId) {
        const { size } = await this.guard(() => withRetry(() => this.backend.head(this.keyFor(fileId))));
        return { file_id: fileId, file_size: size, file_path: this.keyFor(fileId) };
    }

    /** Used and total bytes, when the service says. */
    async quota() { return this.backend.quota ? this.guard(() => this.backend.quota()) : null; }

    async deleteMessage(messageId) {
        try {
            await this.backend.delete(this.keyFor(messageId));
            return true;
        } catch {
            return false;
        }
    }

    // Storage has no chat to write to or pin in.
    async sendText() { throw new Error('This storage has no chat'); }
    async pinMessage() { throw new Error('This storage has no chat'); }
    async unpinMessage() { throw new Error('This storage has no chat'); }
    async getPinnedMessage() { return null; }
}
