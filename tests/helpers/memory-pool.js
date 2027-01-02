/**
 * Telegram in memory, shaped like TelegramPool, for tests that do not need HTTP.
 * Faults: corrupt() flips a byte, forget() makes Telegram lose the file,
 * offline makes every call fail like a dead connection.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const telegramError = (status, description) => Object.assign(new Error(`ETELEGRAM: ${status} ${description}`), {
    code: 'ETELEGRAM',
    response: { status, body: { ok: false, error_code: status, description } }
});
const networkError = () => Object.assign(new Error('EFATAL: fetch failed'), { code: 'ECONNRESET' });

export class MemoryPool {
    constructor({ bot = 'primary', failPins = false } = {}) {
        this.bot = bot;
        this.failPins = failPins;
        this.messages = new Map();
        this.pinned = new Set();
        this.texts = [];
        this.downloads = [];
        this.counter = 0;
        this.offline = false;
        this.undeletable = new Set();
    }

    selectBotId() { return this.bot; }

    async sendFile(filePath, caption, options = {}) {
        const id = ++this.counter;
        this.messages.set(id, {
            id, caption, data: fs.readFileSync(filePath), name: path.basename(filePath),
            fileId: `file-${id}`, lost: false, date: Math.floor(Date.now() / 1000)
        });
        return { messageId: id, fileId: `file-${id}`, botId: options.botId || this.bot };
    }

    /** Store bytes as if they had been uploaded, for tests that only need chunks. */
    add(data, caption = 'tas:c1:1:1/1') {
        const id = ++this.counter;
        this.messages.set(id, { id, caption, data: Buffer.from(data), name: `chunk-${id}.tas`, fileId: `file-${id}`, lost: false, date: 0 });
        return { messageId: id, fileId: `file-${id}` };
    }

    _look(fileId) {
        if (this.offline) throw networkError();
        const message = [...this.messages.values()].find(item => item.fileId === fileId);
        if (!message || message.lost) throw telegramError(400, 'Bad Request: wrong file_id or the file is temporarily unavailable');
        return message;
    }

    async downloadFile(fileId) {
        const message = this._look(fileId);
        this.downloads.push(fileId);
        return Buffer.from(message.data);
    }

    async getFile(fileId) {
        const message = this._look(fileId);
        return { file_id: fileId, file_size: message.data.length, file_path: `documents/${message.id}` };
    }

    async deleteMessage(messageId) {
        if (this.undeletable.has(Number(messageId))) throw telegramError(400, 'Bad Request: message can\'t be deleted');
        this.pinned.delete(Number(messageId));
        return this.messages.delete(Number(messageId));
    }

    async pinMessage(messageId) {
        if (this.failPins) throw telegramError(400, 'Bad Request: not enough rights to pin a message');
        this.pinned.add(Number(messageId));
        return true;
    }

    async unpinMessage(messageId) {
        this.pinned.delete(Number(messageId));
        return true;
    }

    async getPinnedMessage() {
        const newest = [...this.pinned].sort((a, b) => b - a)[0];
        if (!newest) return null;
        const message = this.messages.get(newest);
        return {
            message_id: message.id,
            caption: message.caption,
            date: message.date,
            document: { file_id: message.fileId, file_name: message.name, file_size: message.data.length }
        };
    }

    async sendText(text, botId, options = {}) {
        this.texts.push({ text, options });
        return { messageId: ++this.counter };
    }

    corrupt(messageId, offset = 100) {
        const message = this.messages.get(Number(messageId));
        message.data = Buffer.from(message.data);
        message.data[Math.min(offset, message.data.length - 1)] ^= 0xff;
    }

    forget(messageId) { this.messages.get(Number(messageId)).lost = true; }
}

/** A chunk-shaped blob: starts with the TAS magic so a first look accepts it. */
export const chunkBytes = (size = 300) => Buffer.concat([Buffer.from('WAS1'), crypto.randomBytes(size - 4)]);

/**
 * Put `count` one-chunk files into an index and a pool. `fingerprinted: false`
 * leaves out the fingerprints, like a vault written before they existed.
 */
export function seedVault(db, pool, count, { fingerprinted = true, at = '2027-01-01T00:00:00.000Z', prefix = 'file' } = {}) {
    const seeded = [];
    for (let index = 0; index < count; index++) {
        const data = chunkBytes(300 + index);
        const { messageId, fileId } = pool.add(data);
        const fileRow = db.addFile({
            filename: `${prefix}-${index}.bin`, hash: crypto.createHash('sha256').update(`${prefix}${index}`).digest('hex'),
            originalSize: 100, storedSize: data.length, chunks: 1, compressed: false
        });
        db.addChunk(fileRow, 0, String(messageId), data.length, fileId, null);
        const sha256 = crypto.createHash('sha256').update(data).digest('hex');
        if (fingerprinted) db.recordFingerprint({ bot: 'primary', messageId, sha256, size: data.length, origin: 'upload' }, at);
        seeded.push({ messageId, fileId, sha256, size: data.length, fileRow });
    }
    return seeded;
}

/** Repeatable "random" for tests that pick chunks (mulberry32, whole numbers below `limit`). */
export function seededRandom(seed = 1) {
    let state = seed >>> 0;
    return limit => {
        state = (state + 0x6D2B79F5) >>> 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * limit);
    };
}
