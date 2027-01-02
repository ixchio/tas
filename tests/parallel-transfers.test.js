/**
 * Chunks travel several at a time: a push sends them together, a pull fetches them ahead of the
 * decryption. What has to hold: the limits (per storage, and Telegram's one start a second),
 * order and integrity of the result, failures that stop cleanly, and a stop that can be resumed.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Semaphore, parallelFor, parseParallel } from '../src/utils/parallel.js';
import { createChunkReader } from '../src/utils/prefetch.js';
import { sendChunks } from '../src/uploads/send-chunks.js';
import { resumePendingUploads } from '../src/uploads/resume.js';
import { TelegramClient } from '../src/telegram/client.js';
import { TelegramPool } from '../src/telegram/pool.js';
import { StorageClient } from '../src/storage/client.js';
import { TokenSource } from '../src/storage/oauth.js';
import { processFile, retrieveFile } from '../src/index.js';
import { FileIndex } from '../src/db/index.js';
import { startFakeBotApi } from './helpers/fake-bot-api.js';
import { startFakeDrives } from './helpers/fake-drives.js';
import { MemoryPool } from './helpers/memory-pool.js';

const MIB = 1024 * 1024;
const PASSWORD = 'parallel transfers';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Counts how many tasks are inside `run` at once. */
function gauge() {
    const state = { now: 0, peak: 0 };
    return {
        peak: () => state.peak,
        async run(task) {
            state.now++;
            state.peak = Math.max(state.peak, state.now);
            try { return await task(); } finally { state.now--; }
        }
    };
}

/** Promise rejections nobody handled while `during` ran (they would crash a real command). */
async function unhandledDuring(during) {
    const seen = [];
    const listener = reason => seen.push(reason);
    process.on('unhandledRejection', listener);
    try {
        await during();
        await sleep(20);
    } finally {
        process.off('unhandledRejection', listener);
    }
    return seen;
}

describe('How many chunks at once', () => {
    it('reads --parallel and TAS_PARALLEL as a whole number from 1 to 16, and says what is wrong otherwise', () => {
        assert.equal(parseParallel(undefined), null);
        assert.equal(parseParallel(''), null);
        assert.equal(parseParallel('4'), 4);
        assert.equal(parseParallel(16), 16);
        for (const bad of ['0', '17', '2.5', 'many', '-1']) assert.throws(() => parseParallel(bad), /--parallel takes a whole number from 1 to 16/);
        assert.throws(() => parseParallel('x', 'TAS_PARALLEL'), /TAS_PARALLEL takes a whole number/);
    });

    it('gives each kind of storage what suits it, and lets --parallel decide', () => {
        assert.equal(parallelFor('upload', { id: 'a' }), 3);
        assert.equal(parallelFor('download', { id: 'a', type: 'telegram' }), 4);
        assert.equal(parallelFor('upload', { type: 'folder' }), 1, 'copies to one disk are not helped by more');
        assert.equal(parallelFor('upload', { type: 'dropbox' }), 2, 'Dropbox is touchy about writes that overlap');
        assert.equal(parallelFor('upload', { type: 'gdrive' }, 1), 1, '--parallel 1 is the old way');
        assert.equal(parallelFor('download', { type: 'gdrive' }, 8), 8);
        assert.equal(parallelFor('upload', null), 3, 'a bot that is no longer configured still reads like Telegram');
    });

    it('a pool picks its limits from --parallel, then TAS_PARALLEL, then the kind of storage', () => {
        const bots = [{ id: 'primary' }, { id: 'drive', type: 'gdrive' }, { id: 'usb', type: 'folder' }];
        const before = process.env.TAS_PARALLEL;
        try {
            delete process.env.TAS_PARALLEL;
            const pool = new TelegramPool('/nowhere', bots);
            assert.deepEqual([pool.uploadParallel('primary'), pool.uploadParallel('drive'), pool.uploadParallel('usb')], [3, 3, 1]);
            assert.deepEqual([pool.downloadParallel('primary'), pool.downloadParallel('usb')], [4, 2]);
            assert.equal(pool.downloadParallel('gone'), 4, 'a removed bot can still have chunks to read');

            assert.equal(new TelegramPool('/nowhere', bots, { parallel: 1 }).uploadParallel('primary'), 1);
            process.env.TAS_PARALLEL = '6';
            assert.equal(new TelegramPool('/nowhere', bots).uploadParallel('usb'), 6);
            assert.equal(new TelegramPool('/nowhere', bots, { parallel: 2 }).uploadParallel('usb'), 2, 'the flag beats the environment');
            process.env.TAS_PARALLEL = 'lots';
            assert.throws(() => new TelegramPool('/nowhere', bots), /TAS_PARALLEL takes a whole number/);
        } finally {
            if (before === undefined) delete process.env.TAS_PARALLEL;
            else process.env.TAS_PARALLEL = before;
        }
    });

    it('a semaphore keeps tasks at the limit, first come first served, and the limit can drop while it runs', async () => {
        const gate = new Semaphore(2);
        const running = gauge();
        const order = [];
        await Promise.all([1, 2, 3, 4, 5].map(number => gate.run(() => running.run(async () => {
            order.push(number);
            await sleep(10);
        }))));
        assert.equal(running.peak(), 2);
        assert.deepEqual(order, [1, 2, 3, 4, 5]);

        const narrowing = new Semaphore(3);
        const early = gauge();
        const late = gauge();
        const tasks = [1, 2, 3].map(() => narrowing.run(() => early.run(() => sleep(25))));
        await sleep(5);
        narrowing.setLimit(1);
        tasks.push(...[4, 5, 6].map(() => narrowing.run(() => late.run(() => sleep(5)))));
        await Promise.all(tasks);
        assert.equal(early.peak(), 3);
        assert.equal(late.peak(), 1, 'what starts after the limit dropped runs one at a time');
    });
});

describe('Fetching chunks ahead of the reader', () => {
    const chunk = (index, bot = null, size = 100) => ({ chunk_index: index, bot_id: bot, size });
    const drain = async reader => {
        const got = [];
        for (let data = await reader.next(); data !== null; data = await reader.next()) got.push(data.toString());
        return got;
    };

    it('hands chunks over in order although later ones arrive first', async () => {
        const delays = [60, 10, 30, 5];
        const reader = createChunkReader({
            chunks: delays.map((_, index) => chunk(index)),
            fetch: async ({ chunk_index: index }) => { await sleep(delays[index]); return Buffer.from(String(index)); },
            limitFor: () => 4
        });
        assert.deepEqual(await drain(reader), ['0', '1', '2', '3']);
        assert.equal(reader.peak(), 4, 'all four were on the way together');
        assert.equal(await reader.next(), null, 'nothing is left afterwards');
    });

    it('keeps each storage to its own limit, and the storages do not share one', async () => {
        const slow = gauge();
        const quick = gauge();
        const chunks = Array.from({ length: 12 }, (_, index) => chunk(index, index % 2 ? 'quick' : 'slow'));
        const reader = createChunkReader({
            chunks,
            fetch: async item => {
                await (item.bot_id === 'quick' ? quick : slow).run(() => sleep(item.bot_id === 'quick' ? 4 : 15));
                return Buffer.from(String(item.chunk_index));
            },
            limitFor: item => (item.bot_id === 'quick' ? 2 : 3),
            maxHeld: 100
        });
        assert.equal((await drain(reader)).length, 12);
        assert.equal(slow.peak(), 3);
        assert.equal(quick.peak(), 2);
    });

    it('with one at a time it is the old way: nothing overlaps', async () => {
        const one = gauge();
        const reader = createChunkReader({
            chunks: Array.from({ length: 5 }, (_, index) => chunk(index)),
            fetch: ({ chunk_index: index }) => one.run(async () => { await sleep(3); return Buffer.from(String(index)); })
        });
        assert.deepEqual(await drain(reader), ['0', '1', '2', '3', '4']);
        assert.equal(one.peak(), 1);
    });

    it('holds no more in memory than its budget allows, and always at least one chunk', async () => {
        let began = 0;
        const reader = createChunkReader({
            chunks: Array.from({ length: 6 }, (_, index) => chunk(index, null, 40)),
            fetch: async () => { began++; return Buffer.alloc(1); },
            limitFor: () => 10,
            maxHeld: 10,
            budgetBytes: 100
        });
        await reader.next();
        await sleep(10);
        assert.equal(began, 3, 'the one handed over, and two waiting (80 bytes of 100)');
        await drain(reader);

        const huge = createChunkReader({
            chunks: [chunk(0, null, 5000), chunk(1, null, 5000)],
            fetch: async () => Buffer.alloc(1),
            budgetBytes: 100
        });
        assert.equal((await drain(huge)).length, 2, 'a chunk bigger than the budget still goes through, alone');
    });

    it('reports a failed chunk when the reader gets to it, with the chunks before it delivered, and no crash', async () => {
        const reader = createChunkReader({
            chunks: Array.from({ length: 5 }, (_, index) => chunk(index)),
            fetch: async ({ chunk_index: index }) => {
                await sleep(5 * (index + 1));
                if (index >= 2) throw new Error(`chunk ${index} is gone`);
                return Buffer.from([index]);
            },
            limitFor: () => 5,
            maxHeld: 10
        });
        const unhandled = await unhandledDuring(async () => {
            assert.equal((await reader.next())[0], 0);
            assert.equal((await reader.next())[0], 1);
            await assert.rejects(reader.next(), /chunk 2 is gone/);
            reader.stop();
            await sleep(40); // chunks 3 and 4 fail as well, with nobody waiting for them
        });
        assert.deepEqual(unhandled, []);
    });

    it('starts nothing new after it is stopped', async () => {
        let fetches = 0;
        const reader = createChunkReader({
            chunks: Array.from({ length: 6 }, (_, index) => chunk(index)),
            fetch: async () => { fetches++; await sleep(5); return Buffer.alloc(1); },
            limitFor: () => 1
        });
        await reader.next();
        const soFar = fetches;
        reader.stop();
        await sleep(30);
        assert.equal(fetches, soFar);
    });
});

describe('Sending staged chunks', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-send-chunks-'));
    after(() => fs.rmSync(scratch, { recursive: true, force: true }));

    function stage(count) {
        const dir = fs.mkdtempSync(path.join(scratch, 'staged-'));
        return Array.from({ length: count }, (_, index) => {
            const file = path.join(dir, `chunk-${index}.tas`);
            fs.writeFileSync(file, `chunk ${index}`);
            return { index, path: file, size: 8 };
        });
    }

    class SlowPool {
        constructor({ bots = ['a'], limits = { a: 3 }, delay = 20 } = {}) {
            Object.assign(this, { bots, limits, delay });
            this.sent = [];
            this.onTheWay = Object.fromEntries(bots.map(bot => [bot, gauge()]));
            this.total = gauge();
            this.options = [];
        }
        selectBotId(_key, index) { return this.bots[index % this.bots.length]; }
        uploadParallel(botId) { return this.limits[botId] ?? 1; }
        sendFile(_path, caption, options) {
            return this.total.run(() => this.onTheWay[options.botId].run(async () => {
                this.options.push(options);
                await sleep(this.delay);
                const id = this.sent.length + 1;
                this.sent.push({ index: options.chunkIndex, bot: options.botId, caption });
                return { messageId: id, fileId: `f${id}`, botId: options.botId };
            }));
        }
    }

    const record = () => {
        const written = [];
        return { written, done: ({ chunk, result, fingerprint }) => written.push({ index: chunk.index, botId: result.botId, fingerprint }) };
    };

    it("sends up to each storage's limit at once, every chunk exactly once, and writes each down with its fingerprint", async () => {
        const pool = new SlowPool({ bots: ['a', 'b'], limits: { a: 3, b: 1 } });
        const { written, done } = record();
        const { peak } = await sendChunks({
            chunks: stage(12), pool, routingKey: 'key', caption: index => `tas:c1:7:${index + 1}/12`, done
        });

        assert.equal(pool.onTheWay.a.peak(), 3);
        assert.equal(pool.onTheWay.b.peak(), 1);
        assert.equal(peak, 4, 'three to one storage and one to the other, together');
        assert.deepEqual(written.map(item => item.index).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
        assert.ok(written.every(item => /^[0-9a-f]{64}$/.test(item.fingerprint)));
        assert.equal(pool.sent.find(item => item.index === 5).caption, 'tas:c1:7:6/12');
        assert.ok(pool.sent.every(item => item.bot === (item.index % 2 === 0 ? 'a' : 'b')), 'each chunk went where routing put it');
    });

    it('goes one chunk at a time, in order, when the pool cannot say or a speed limit is set', async () => {
        const blind = new SlowPool({ bots: ['a', 'b'], delay: 5 });
        blind.uploadParallel = undefined;
        await sendChunks({ chunks: stage(6), pool: blind, routingKey: 'key', caption: String, done: () => { } });
        assert.equal(blind.total.peak(), 1);
        assert.deepEqual(blind.sent.map(item => item.index), [0, 1, 2, 3, 4, 5]);

        const limited = new SlowPool({ bots: ['a', 'b'], limits: { a: 3, b: 3 }, delay: 5 });
        await sendChunks({ chunks: stage(6), pool: limited, routingKey: 'key', caption: String, limitRate: 1000, done: () => { } });
        assert.equal(limited.total.peak(), 1, 'a speed limit is for the whole upload, not for each chunk');
        assert.ok(limited.options.every(options => options.limitRate === 1000));
    });

    it('a failure stops new chunks, lets the ones on the way finish and be written down, and is reported', async () => {
        // Each send waits until the test lets it go, so what happens when does not depend on timing.
        const waiting = new Map();
        const started = [];
        const sent = [];
        const pool = {
            selectBotId: () => 'a',
            uploadParallel: () => 3,
            sendFile: (_path, _caption, options) => new Promise((resolve, reject) => {
                started.push(options.chunkIndex);
                waiting.set(options.chunkIndex, {
                    succeed: () => { sent.push(options.chunkIndex); resolve({ messageId: options.chunkIndex, fileId: `f${options.chunkIndex}`, botId: 'a' }); },
                    fail: error => reject(error)
                });
            })
        };
        const until = async condition => { for (let waited = 0; !condition(); waited++) { assert.ok(waited < 2000, 'waited too long'); await sleep(2); } };
        const { written, done } = record();

        const run = sendChunks({ chunks: stage(9), pool, routingKey: 'key', caption: String, done });
        const outcome = run.then(() => null, error => error);
        await until(() => started.length === 3);
        for (const index of [0, 1, 2]) waiting.get(index).succeed();
        await until(() => started.length === 6);
        waiting.get(3).fail(new Error('chunk 3 was refused'));
        await sleep(10); // the failure is known before the others finish
        waiting.get(4).succeed();
        waiting.get(5).succeed();

        const error = await outcome;
        assert.match(error?.message ?? '', /chunk 3 was refused/);
        assert.deepEqual([...started].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5], 'chunks 6, 7 and 8 never started');
        assert.deepEqual([...sent].sort((a, b) => a - b), [0, 1, 2, 4, 5], 'the chunks on the way when it failed still arrived');
        assert.deepEqual(written.map(item => item.index).sort((a, b) => a - b), [0, 1, 2, 4, 5], 'and every one that arrived was written down');
    });

    it('stops at once when told to, without starting another chunk', async () => {
        const pool = new SlowPool({ limits: { a: 1 }, delay: 5 });
        const controller = new AbortController();
        await assert.rejects(
            sendChunks({ chunks: stage(5), pool, routingKey: 'key', caption: String, signal: controller.signal, done: () => controller.abort() }),
            error => error.name === 'AbortError' && /Sync stopped/.test(error.message)
        );
        assert.equal(pool.sent.length, 1);
    });
});

describe('Telegram sends', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-telegram-sends-'));
    const file = path.join(scratch, 'chunk.tas');
    fs.writeFileSync(file, 'chunk');
    after(() => fs.rmSync(scratch, { recursive: true, force: true }));

    function clientWith(send, options) {
        const client = new TelegramClient(scratch, { retryDelayMs: 1, ...options });
        client.chatId = 1;
        let counter = 0;
        client.bot = {
            async sendDocument(_chat, stream) {
                const startedAt = Date.now();
                const id = ++counter;
                try {
                    await send(id, startedAt);
                    for await (const _piece of stream) { /* read it like the real client does */ }
                } finally {
                    stream.destroy();
                }
                return { message_id: id, document: { file_id: `file-${id}` }, date: 0 };
            }
        };
        return client;
    }

    it('lets a few files be on the way at once, but starts them one after another', async () => {
        const starts = [];
        const onTheWay = gauge();
        const client = clientWith((_id, startedAt) => onTheWay.run(async () => { starts.push(startedAt); await sleep(300); }), { maxParallelSends: 3, sendSpacingMs: 25 });
        await Promise.all([1, 2, 3, 4, 5, 6].map(() => client.sendFile(file)));
        assert.equal(onTheWay.peak(), 3);
        for (let index = 1; index < starts.length; index++) {
            assert.ok(starts[index] - starts[index - 1] >= 20, `start ${index} came ${starts[index] - starts[index - 1]} ms after the one before`);
        }
    });

    it('one at a time when asked for, like before', async () => {
        const onTheWay = gauge();
        const client = clientWith(() => onTheWay.run(() => sleep(10)), { maxParallelSends: 1, sendSpacingMs: 1 });
        await Promise.all([1, 2, 3].map(() => client.sendFile(file)));
        assert.equal(onTheWay.peak(), 1);
    });

    it('slows down to one file at a time, and everybody waits, when Telegram says to', async () => {
        let refused = false;
        let watching = null;
        const afterFlood = [];
        // The gap between starts is long on purpose. The two files that wait for their turn must
        // still be waiting when the first one is refused, however slowly that answer is handled
        // (a busy CI machine took longer than a 1 ms gap). Without the pause they would start
        // 250 and 500 ms in, far before the 1.5 s Telegram asks for.
        const client = clientWith(async (_id, startedAt) => {
            if (!refused) {
                refused = true;
                throw Object.assign(new Error('ETELEGRAM: 429 Too Many Requests: retry after 1'), {
                    response: { status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 1 } } }
                });
            }
            afterFlood.push(startedAt);
            await watching.run(() => sleep(15));
        }, { maxParallelSends: 3, sendSpacingMs: 250 });

        watching = gauge();
        const startedAt = Date.now();
        await Promise.all([1, 2, 3].map(() => client.sendFile(file)));
        assert.equal(client._sends.limit, 1, 'from here on, one at a time');
        assert.equal(afterFlood.length, 3, 'all three were sent in the end');
        assert.ok(afterFlood.every(time => time - startedAt >= 1400), 'nothing started before the second and a half Telegram asked for');

        // What is sent after that goes one file at a time.
        client.sendSpacingMs = 1;
        watching = gauge();
        await Promise.all([1, 2, 3].map(() => client.sendFile(file)));
        assert.equal(watching.peak(), 1);
    });
});

describe('Drives with several chunks at once', () => {
    it('one sign-in refresh serves every request that asks while it is under way', async () => {
        const drives = await startFakeDrives();
        try {
            const source = new TokenSource({ tokenUrl: `${drives.url}/token`, clientId: 'id', clientSecret: 'secret', refreshToken: 'rt-ok' });
            const tokens = await Promise.all([1, 2, 3, 4, 5].map(() => source.token()));
            assert.equal(new Set(tokens).size, 1);
            assert.equal(drives.log.filter(line => line === 'POST /token').length, 1);
            assert.equal(await source.token(), tokens[0], 'and it is kept for the next ones');
        } finally {
            await drives.close();
        }
    });

    it('sends several chunks to Google Drive together on one access token, and keeps within its limit', async () => {
        const drives = await startFakeDrives();
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-drive-parallel-'));
        try {
            const storage = { apiBase: `${drives.url}/gdrive`, tokenUrl: `${drives.url}/token` };
            const client = new StorageClient(
                { type: 'gdrive', storage, botToken: JSON.stringify({ clientId: 'id', clientSecret: 's', refreshToken: 'rt-ok' }) },
                { maxParallelSends: 2 }
            );
            const files = Array.from({ length: 6 }, (_, index) => {
                const file = path.join(scratch, `chunk-${index}.bin`);
                fs.writeFileSync(file, crypto.randomBytes(1000 + index));
                return file;
            });
            const sent = await Promise.all(files.map(file => client.sendFile(file)));
            assert.equal(new Set(sent.map(item => item.fileId)).size, 6);
            assert.equal(drives.files.gdrive.size, 6);
            assert.equal(drives.tokens.size, 1, 'one access token, although six requests asked for one');
            for (const [index, item] of sent.entries()) {
                assert.ok((await client.downloadFile(item.fileId)).equals(fs.readFileSync(files[index])));
            }
        } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
            await drives.close();
        }
    });
});

describe('A push and a pull over a slow link', { timeout: 120_000 }, () => {
    const TOKEN = '123:abc';
    let api;
    let root;
    let source;
    const config = () => ({ bots: [{ id: 'primary', botToken: TOKEN, chatId: String(api.user.id), customApiUrl: api.url, enabled: true }] });

    before(async () => {
        // Every connection gets its own slice of bandwidth, like a server that hands one out per request.
        api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' }, latencyMs: 20, uploadBytesPerSecond: 8 * MIB, downloadBytesPerSecond: 16 * MIB });
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-slow-link-'));
        source = path.join(root, 'movie.bin');
        fs.writeFileSync(source, crypto.randomBytes(41 * MIB));
    });
    after(async () => {
        await api.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('sends and fetches chunks at the same time, within the limits, and the file comes back whole', async () => {
        const dataDir = path.join(root, 'home');
        fs.mkdirSync(dataDir);
        const pool = new TelegramPool(dataDir, config().bots);
        const pushed = await processFile(source, { password: PASSWORD, dataDir, config: config(), telegramPool: pool, updateManifest: false });
        assert.equal(pushed.chunks, 3);
        assert.ok(api.peak('sendDocument') >= 2, `only ${api.peak('sendDocument')} upload was on the way at a time`);
        assert.ok(api.peak('sendDocument') <= 3);
        assert.ok(pushed.parallel >= api.peak('sendDocument') && pushed.parallel <= 3, 'the result says how many were sent together');

        const db = new FileIndex(path.join(dataDir, 'index.db'));
        db.init();
        const record = db.findByExactName('movie.bin');
        db.close();

        const out = path.join(root, 'back.bin');
        const seen = [];
        const pulled = await retrieveFile(record, {
            password: PASSWORD, dataDir, outputPath: out, config: config(), telegramPool: pool,
            onByteProgress: ({ downloaded, chunk }) => seen.push({ downloaded, chunk })
        });
        assert.ok(fs.readFileSync(out).equals(fs.readFileSync(source)));
        assert.equal(pulled.chunks, 3);
        assert.equal(api.peak('file'), 3, 'all three chunks were on the way together');
        assert.equal(pulled.parallel, 3);
        assert.deepEqual(seen.map(item => item.chunk), [1, 2, 3], 'progress still counts chunks in order');
        assert.ok(seen.every((item, index) => index === 0 || item.downloaded > seen[index - 1].downloaded));
    });

    it('--parallel 1 is the old way: one chunk on the wire at a time, each way', async () => {
        const dataDir = path.join(root, 'home-single');
        fs.mkdirSync(dataDir);
        api.resetPeaks();
        const pool = new TelegramPool(dataDir, config().bots, { parallel: 1 });
        const small = path.join(root, 'small.bin');
        fs.writeFileSync(small, crypto.randomBytes(20 * MIB)); // two chunks
        await processFile(small, { password: PASSWORD, dataDir, config: config(), telegramPool: pool, updateManifest: false });
        assert.equal(api.peak('sendDocument'), 1);

        const db = new FileIndex(path.join(dataDir, 'index.db'));
        db.init();
        const record = db.findByExactName('small.bin');
        db.close();
        const out = path.join(root, 'small-back.bin');
        await retrieveFile(record, { password: PASSWORD, dataDir, outputPath: out, config: config(), telegramPool: pool });
        assert.ok(fs.readFileSync(out).equals(fs.readFileSync(small)));
        assert.equal(api.peak('file'), 1);
    });
});

describe('Downloading chunks ahead, with failures', { timeout: 120_000 }, () => {
    let root;
    let dataDir;
    let source;
    let memory;
    let record;
    let indexOf;
    const config = { bots: [{ id: 'primary', enabled: true }] };

    /** Reads through the memory pool, with a delay (or a failure) for each chunk. */
    function reader({ delays, failing = [] }) {
        const state = { peak: 0, now: 0, asked: 0 };
        return {
            state,
            downloadParallel: () => 4,
            usesCustomApi: () => false,
            async downloadFile(fileId, botId) {
                const index = indexOf.get(fileId);
                state.asked++;
                state.now++;
                state.peak = Math.max(state.peak, state.now);
                try {
                    await sleep(delays[index]);
                    if (failing.includes(index)) throw new Error(`chunk ${index + 1} could not be fetched`);
                    return await memory.downloadFile(fileId, botId);
                } finally {
                    state.now--;
                }
            }
        };
    }

    before(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-ahead-'));
        dataDir = path.join(root, 'home');
        fs.mkdirSync(dataDir);
        source = path.join(root, 'film.bin');
        fs.writeFileSync(source, crypto.randomBytes(41 * MIB));
        memory = new MemoryPool();
        await processFile(source, { password: PASSWORD, dataDir, config, telegramPool: memory, updateManifest: false });
        const db = new FileIndex(path.join(dataDir, 'index.db'));
        db.init();
        record = db.findByExactName('film.bin');
        indexOf = new Map(db.getRecordChunks(record).map(chunk => [chunk.file_telegram_id, chunk.chunk_index]));
        db.close();
    });
    after(() => fs.rmSync(root, { recursive: true, force: true }));

    it('delivers in order when the first chunk is the slowest, and the result is whole', async () => {
        const client = reader({ delays: [150, 10, 10] });
        const out = path.join(root, 'ordered.bin');
        const events = [];
        const result = await retrieveFile(record, {
            password: PASSWORD, dataDir, outputPath: out, config, telegramPool: client,
            onByteProgress: ({ chunk }) => events.push(chunk)
        });
        assert.ok(fs.readFileSync(out).equals(fs.readFileSync(source)));
        assert.deepEqual(events, [1, 2, 3]);
        assert.equal(client.state.peak, 3);
        assert.equal(result.parallel, 3);
    });

    it('a chunk that fails stops the download, leaves no partial file, and crashes nothing', async () => {
        const client = reader({ delays: [60, 5, 20], failing: [1, 2] });
        const out = path.join(root, 'broken.bin');
        const unhandled = await unhandledDuring(async () => {
            await assert.rejects(
                retrieveFile(record, { password: PASSWORD, dataDir, outputPath: out, config, telegramPool: client }),
                /chunk 2 could not be fetched/
            );
        });
        assert.deepEqual(unhandled, []);
        assert.ok(!fs.existsSync(out));
        assert.deepEqual(fs.readdirSync(root).filter(name => name.includes('.tas-part')), []);
    });

    it('a first chunk that cannot be fetched is reported and nothing more is started', async () => {
        const client = reader({ delays: [5, 5, 5], failing: [0] });
        await assert.rejects(
            retrieveFile(record, { password: PASSWORD, dataDir, outputPath: path.join(root, 'never.bin'), config, telegramPool: client }),
            /chunk 1 could not be fetched/
        );
        assert.ok(client.state.asked <= 3);
        assert.ok(!fs.existsSync(path.join(root, 'never.bin')));
    });
});

describe('Continuing an interrupted upload, several chunks at once', () => {
    it('sends the chunks that are left together, and the file ends up complete and in order', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-resume-parallel-'));
        const dataDir = path.join(root, 'home');
        const staging = path.join(dataDir, 'tmp', 'abcdefabcdef-film');
        fs.mkdirSync(staging, { recursive: true });
        const db = new FileIndex(path.join(dataDir, 'index.db'));
        db.init();
        try {
            const hash = 'b'.repeat(64);
            const pendingId = db.addPendingUpload({
                filename: 'film.bin', filePath: path.join(root, 'film.bin'), hash, originalSize: 500, storedSize: 500,
                compressed: false, totalChunks: 6, uploadedChunks: 0, tempDir: staging
            });
            for (let index = 0; index < 6; index++) {
                const staged = path.join(staging, `chunk-${index}.tas`);
                fs.writeFileSync(staged, Buffer.alloc(100, index));
                db.addPendingChunk(pendingId, index, staged, 100);
            }
            // Chunk 0 went before the interruption.
            db.markChunkUploaded(pendingId, 0, '900', 'file-900', 'primary', 'a'.repeat(64));
            fs.unlinkSync(path.join(staging, 'chunk-0.tas'));

            const onTheWay = gauge();
            const sent = [];
            const pool = {
                selectBotId: () => 'primary',
                uploadParallel: () => 3,
                sendFile: (filePath, _caption, options) => onTheWay.run(async () => {
                    await sleep(80);
                    sent.push(options.chunkIndex);
                    return { messageId: 100 + options.chunkIndex, fileId: `file-${100 + options.chunkIndex}`, botId: 'primary' };
                })
            };
            const started = [];
            const result = await resumePendingUploads({
                dataDir, password: PASSWORD, config: { bots: [{ id: 'primary', enabled: true }] }, db, telegramPool: pool,
                updateManifest: false, onChunkStart: (_upload, chunk) => started.push(chunk.chunk_index)
            });

            assert.equal(result.completed, 1);
            assert.equal(result.remaining, 0);
            assert.equal(onTheWay.peak(), 3);
            assert.deepEqual([...sent].sort((a, b) => a - b), [1, 2, 3, 4, 5], 'only what was left was sent');
            assert.deepEqual([...started].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
            const file = db.findByExactName('film.bin');
            const stored = db.getChunks(file.id);
            assert.deepEqual(stored.map(chunk => chunk.chunk_index), [0, 1, 2, 3, 4, 5]);
            assert.deepEqual(stored.map(chunk => chunk.message_id), ['900', '101', '102', '103', '104', '105']);
            assert.ok(!fs.existsSync(staging), 'the staged copies are gone');
        } finally {
            db.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
