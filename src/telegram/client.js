/**
 * Telegram Bot client wrapper
 * Uses the official Telegram Bot API.
 * Includes exponential backoff retry and rate limiting for production reliability.
 */

import TelegramBot from 'node-telegram-bot-api';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import {
    allowSlowConnections,
    describeConnectionError,
    httpStatus,
    isRetryable,
    networkErrorCode,
    retryAfterSeconds
} from './network.js';
import { notice } from '../utils/ui.js';
import { Semaphore } from '../utils/parallel.js';

const MAX_RETRIES = 5;
const CONNECT_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 60000;

allowSlowConnections();

/**
 * Retry an async function with exponential backoff + jitter when the network
 * or Telegram's servers fail. Respects retry_after on 429 (rate limit) errors.
 */
async function withRetry(fn, label = 'operation', { retries = MAX_RETRIES, baseDelayMs = BASE_DELAY_MS, onWait = null } = {}) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= retries || !isRetryable(err)) throw err;

            const retryAfter = retryAfterSeconds(err);
            const delay = retryAfter !== null
                ? retryAfter * 1000 + 500
                : Math.min(baseDelayMs * Math.pow(2, attempt) + Math.random() * baseDelayMs, MAX_DELAY_MS);

            const reason = networkErrorCode(err) || `HTTP ${httpStatus(err)}`;
            const sec = (delay / 1000).toFixed(1);
            notice(`${label} failed (${reason}). Trying again in ${sec}s, ${attempt + 1} of ${retries}`);
            onWait?.(err, delay);
            await new Promise(r => setTimeout(r, delay));
        }
    }
}

export class TelegramClient {
    /**
     * `maxParallelSends`: how many files may be on the way at once. They still START one at a
     * time, `sendSpacingMs` apart, which is what Telegram's one-message-a-second rule is about.
     */
    constructor(dataDir, { retryDelayMs = BASE_DELAY_MS, maxParallelSends = 3, sendSpacingMs = 1000 } = {}) {
        this.dataDir = dataDir;
        this.retryDelayMs = retryDelayMs;
        this.sendSpacingMs = sendSpacingMs;
        this.bot = null;
        this.chatId = null;
        this.customApiUrl = null;
        this._lastSendTime = 0;
        this._pausedUntil = 0;
        this._startTurn = Promise.resolve();
        this._sends = new Semaphore(maxParallelSends);
    }

    /**
     * Initialize with bot token
     * Get token from @BotFather on Telegram
     */
    async initialize(token, customApiUrl = null) {
        const options = { polling: false };
        this.customApiUrl = customApiUrl || null;
        if (customApiUrl) {
            options.baseApiUrl = customApiUrl;
        }
        this.bot = new TelegramBot(token, options);

        // Verify the token works
        try {
            const me = await withRetry(() => this.bot.getMe(), 'Connecting to Telegram', {
                retries: CONNECT_RETRIES,
                baseDelayMs: this.retryDelayMs
            });
            return me;
        } catch (err) {
            throw new Error(describeConnectionError(err, this.customApiUrl), { cause: err });
        }
    }

    /**
     * Set the chat ID for storage (your personal chat with the bot)
     */
    setChatId(chatId) {
        this.chatId = chatId;
    }

    /**
     * Wait for user to send a message to get their chat ID
     * This is needed for first-time setup
     */
    async waitForChatId(timeout = 120000) {
        return new Promise((resolve, reject) => {
            const pollingOptions = { polling: true };
            if (this.customApiUrl) pollingOptions.baseApiUrl = this.customApiUrl;
            const pollingBot = new TelegramBot(this.bot.token, pollingOptions);

            const timer = setTimeout(() => {
                pollingBot.stopPolling();
                reject(new Error('Timeout waiting for message. Please message your bot on Telegram.'));
            }, timeout);

            pollingBot.on('message', (msg) => {
                clearTimeout(timer);
                pollingBot.stopPolling();
                this.chatId = msg.chat.id;
                resolve({
                    chatId: msg.chat.id,
                    username: msg.from.username,
                    firstName: msg.from.first_name
                });
            });

            pollingBot.on('polling_error', (err) => {
                // Ignore polling errors during shutdown
                if (!err.message.includes('ETELEGRAM')) {
                    console.error('Polling error:', err.message);
                }
            });
        });
    }

    /**
     * Rate-limit: ensure at least 1s between sends to same chat (Telegram limit), and that
     * nothing starts while Telegram has asked everyone to wait.
     */
    async _rateLimit() {
        // Looks again after each wait: a 429 may have asked for a longer pause in the meantime.
        for (;;) {
            const now = Date.now();
            const wait = Math.max(this._pausedUntil - now, this._lastSendTime + this.sendSpacingMs - now);
            if (wait <= 0) break;
            await new Promise(r => setTimeout(r, wait));
        }
        this._lastSendTime = Date.now();
    }

    /**
     * Sends may overlap, but they start one at a time. Without this turn-taking, files that are
     * sent together would all pass the timestamp check at once and burst the API.
     */
    _startSlot() {
        const turn = this._startTurn.then(() => this._rateLimit());
        this._startTurn = turn.catch(() => { });
        return turn;
    }

    /**
     * Telegram answered 429 (flood control). Everybody waits as long as it asked, and from here
     * on files go one at a time.
     */
    _sawFloodWait(err, delayMs) {
        if (retryAfterSeconds(err) === null) return;
        this._pausedUntil = Math.max(this._pausedUntil, Date.now() + delayMs);
        if (this._sends.limit > 1) {
            this._sends.setLimit(1);
            notice('Telegram asked to slow down, so files go one at a time from here');
        }
    }

    /**
     * Send a file to the storage chat
     * Send a document through the configured Bot API endpoint.
     * Includes automatic retry with exponential backoff.
     */
    async sendFile(filePath, caption = '', options = {}) {
        if (!this.chatId) {
            throw new Error('Chat ID not set. Run init first.');
        }

        if (!fs.existsSync(filePath)) {
            throw new Error(`File not found: ${filePath}`);
        }

        const filename = path.basename(filePath);

        const operation = () => withRetry(async () => {
            await this._startSlot();

            let fileStream = fs.createReadStream(filePath);

            if (options.limitRate) {
                const { Throttle } = await import('../utils/throttle.js');
                fileStream = fileStream.pipe(new Throttle(options.limitRate));
            }

            const message = await this.bot.sendDocument(this.chatId, fileStream, {
                caption: caption
            }, {
                filename: filename,
                contentType: 'application/octet-stream'
            });

            return {
                messageId: message.message_id,
                fileId: message.document.file_id,
                timestamp: message.date
            };
        }, `Upload ${filename}`, {
            baseDelayMs: this.retryDelayMs,
            onWait: (err, delayMs) => this._sawFloodWait(err, delayMs)
        });

        // A few files may be on the way at once (a single connection is often slower than the
        // line), but each one waits for its turn to start, see _startSlot.
        return this._sends.run(operation);
    }

    /**
     * Download a file from Telegram (In-Memory buffer)
     * Includes automatic retry with exponential backoff.
     */
    async downloadFile(fileId) {
        return withRetry(async () => {
            const local = await this._localFilePath(fileId);
            if (local) return fs.promises.readFile(local);
            const fileStream = await this.bot.getFileStream(fileId);

            const chunks = [];
            for await (const chunk of fileStream) {
                chunks.push(chunk);
            }

            return Buffer.concat(chunks);
        }, `Download ${fileId.substring(0, 12)}...`, { baseDelayMs: this.retryDelayMs });
    }

    /**
     * Efficiently download a file from Telegram straight to disk
     */
    async downloadFileToPath(fileId, destPath) {
        return withRetry(async () => {
            const local = await this._localFilePath(fileId);
            if (local) {
                await pipeline(fs.createReadStream(local), fs.createWriteStream(destPath));
                return destPath;
            }
            const fileStream = await this.bot.getFileStream(fileId);
            const writeStream = fs.createWriteStream(destPath);
            await pipeline(fileStream, writeStream);
            return destPath;
        }, `Download ${fileId.substring(0, 12)}...`, { baseDelayMs: this.retryDelayMs });
    }

    /**
     * A Bot API server started with --local answers getFile with the absolute path
     * of the file on its own disk instead of a URL path. When that path is readable
     * from this computer, read the file directly. Returns null otherwise, and the
     * normal download runs.
     */
    async _localFilePath(fileId) {
        if (!this.customApiUrl) return null;
        const info = await this.bot.getFile(fileId);
        const filePath = info?.file_path;
        if (typeof filePath === 'string' && path.isAbsolute(filePath) && fs.existsSync(filePath)) return filePath;
        return null;
    }

    /**
     * Ask Telegram for a file's download path. Fails with HTTP 400 when Telegram
     * no longer has the file. Moves no file data, so checking many is cheap.
     */
    async getFileInfo(fileId) {
        return withRetry(
            () => this.bot.getFile(fileId),
            `Check ${fileId.substring(0, 12)}...`,
            { baseDelayMs: this.retryDelayMs }
        );
    }

    /**
     * Send a plain message into the storage chat. Silent by default, so a
     * phone only buzzes when `silent` is false.
     */
    async sendText(text, { silent = true } = {}) {
        if (!this.chatId) {
            throw new Error('Chat ID not set. Run init first.');
        }
        // A message counts toward the same one-a-second rule as a file, so it takes its turn too.
        const operation = () => withRetry(async () => {
            await this._startSlot();
            const message = await this.bot.sendMessage(this.chatId, text, { disable_notification: silent });
            return { messageId: message.message_id };
        }, 'Send message', {
            baseDelayMs: this.retryDelayMs,
            onWait: (err, delayMs) => this._sawFloodWait(err, delayMs)
        });
        return this._sends.run(operation);
    }

    /**
     * Pin a message in the storage chat. A private chat needs no admin rights.
     * Telegram never notifies a private chat about a pin.
     */
    async pinMessage(messageId) {
        return withRetry(
            () => this.bot.pinChatMessage(this.chatId, messageId, { disable_notification: true }),
            'Pin recovery point',
            { baseDelayMs: this.retryDelayMs }
        );
    }

    async unpinMessage(messageId) {
        return withRetry(
            () => this.bot.unpinChatMessage(this.chatId, { message_id: messageId }),
            'Unpin recovery point',
            { baseDelayMs: this.retryDelayMs }
        );
    }

    /** The most recently pinned message of the storage chat, or null. */
    async getPinnedMessage() {
        const chat = await withRetry(
            () => this.bot.getChat(this.chatId),
            'Look up the pinned message',
            { baseDelayMs: this.retryDelayMs }
        );
        return chat?.pinned_message || null;
    }

    /**
     * Delete a message (optional cleanup)
     */
    async deleteMessage(messageId) {
        try {
            await this.bot.deleteMessage(this.chatId, messageId);
            return true;
        } catch (err) {
            // Message might already be deleted
            return false;
        }
    }
}
