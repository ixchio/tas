/**
 * Big chunks: a bot on a local Bot API server (`telegram-bot-api --local`) may store
 * chunks bigger than the hosted API can give back. Everything runs against a fake
 * server that behaves like the hosted one or like the local one.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeBotApi } from './helpers/fake-bot-api.js';
import { MAX_CHUNK_SIZE, MAX_LOCAL_CHUNK_SIZE, effectiveChunkSize } from '../src/utils/chunker.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const PASSWORD = 'correct horse battery';
const TOKEN = '123:abc';
const MIB = 1024 * 1024;

describe('Choosing the chunk size', () => {
    const local = extra => ({ id: 'a', customApiUrl: 'http://127.0.0.1:8081', ...extra });

    it('keeps 19 MiB unless a bot on a local server asks for more', () => {
        assert.equal(effectiveChunkSize([]), MAX_CHUNK_SIZE);
        assert.equal(effectiveChunkSize([{ id: 'a' }]), MAX_CHUNK_SIZE);
        assert.equal(effectiveChunkSize([{ id: 'a', chunkSize: 100 * MIB }]), MAX_CHUNK_SIZE, 'no endpoint, no big chunks');
        assert.equal(effectiveChunkSize([local({ chunkSize: 100 * MIB })]), 100 * MIB);
    });

    it('never goes past the cap, and a pool uses its smallest bot', () => {
        assert.equal(effectiveChunkSize([local({ chunkSize: 5000 * MIB })]), MAX_LOCAL_CHUNK_SIZE);
        assert.equal(effectiveChunkSize([local({ chunkSize: 200 * MIB }), local({ id: 'b', chunkSize: 64 * MIB })]), 64 * MIB);
        assert.equal(effectiveChunkSize([local({ chunkSize: 200 * MIB }), { id: 'b' }]), MAX_CHUNK_SIZE);
        assert.equal(
            effectiveChunkSize([local({ chunkSize: 200 * MIB }), local({ id: 'b', chunkSize: 64 * MIB, enabled: false })]),
            200 * MIB,
            'a disabled bot gets no new chunks'
        );
    });
});

describe('Storing big chunks through the command line', { timeout: 180_000 }, () => {
    const cleanups = [];
    after(async () => { for (const cleanup of cleanups) await cleanup(); });

    const tas = (dir, ...args) => new Promise(resolve => {
        execFile(process.execPath, [CLI, ...args], {
            env: { ...process.env, TAS_DATA_DIR: dir, TAS_PASSWORD: PASSWORD, NO_COLOR: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
            maxBuffer: 50 * 1024 * 1024
        }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr, stdout }));
    });

    async function vault({ local }) {
        const api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' }, local });
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-big-'));
        cleanups.push(async () => { await api.close(); fs.rmSync(root, { recursive: true, force: true }); });
        const home = path.join(root, 'home');
        const init = await tas(home, 'init', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url);
        assert.equal(init.code, 0, init.output);
        return { api, root, home };
    }
    const chunkSizes = api => api.documents().filter(message => message.caption?.startsWith('tas:c1')).map(message => message.document.file_size);

    it('refuses a server that would not give a big file back', async () => {
        const { api, home } = await vault({ local: false });
        const result = await tas(home, 'bot', 'endpoint', api.url, '--chunk-size', '64M');
        assert.notEqual(result.code, 0);
        assert.match(result.output, /did not take and return a 21 MiB file/);
        assert.equal(api.documents().length, 0, 'the probe file is removed again');
        const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
        assert.ok(config.bots.every(bot => !('chunkSize' in bot)), 'nothing was saved');
    });

    it('rejects sizes the hosted size or the cap rule out', async () => {
        const { api, home } = await vault({ local: true });
        for (const size of ['10M', '19M', '600M']) {
            const result = await tas(home, 'bot', 'endpoint', api.url, '--chunk-size', size);
            assert.notEqual(result.code, 0, size);
            assert.match(result.output, /Chunks can be from 20M to 512M/);
        }
    });

    it('stores a file in big chunks, reads it back whole and proves it', async () => {
        const { api, root, home } = await vault({ local: true });
        const set = await tas(home, 'bot', 'endpoint', api.url, '--chunk-size', '20M');
        assert.equal(set.code, 0, set.output);
        assert.match(set.output, /up to 20 MiB/);
        assert.equal(api.documents().length, 0, 'the probe file is removed again');

        const source = path.join(root, 'movie.bin');
        fs.writeFileSync(source, crypto.randomBytes(45 * MIB));
        const pushed = await tas(home, 'push', source);
        assert.equal(pushed.code, 0, pushed.output);

        const sizes = chunkSizes(api);
        assert.equal(sizes.length, 3, 'about 45 MiB in chunks of 20 MiB');
        assert.equal(sizes.filter(size => size > MAX_CHUNK_SIZE + 64).length, 2, 'two full chunks bigger than the hosted size');

        const out = path.join(root, 'movie-back.bin');
        const pulled = await tas(home, 'pull', 'movie.bin', '-o', out);
        assert.equal(pulled.code, 0, pulled.output);
        assert.ok(fs.readFileSync(out).equals(fs.readFileSync(source)));

        const drill = await tas(home, 'drill', '--json', '--census');
        assert.equal(drill.code, 0, drill.output);
        const verify = await tas(home, 'verify', '--deep');
        assert.equal(verify.code, 0, verify.output);

        const cleared = await tas(home, 'bot', 'endpoint', '--clear');
        assert.equal(cleared.code, 0, cleared.output);
        assert.match(cleared.output, /2 big chunks can only be read through a local Bot API server/);
    });

    it('keeps small files in 19 MiB chunks when no size is set', async () => {
        const { api, root, home } = await vault({ local: true });
        const source = path.join(root, 'plain.bin');
        fs.writeFileSync(source, crypto.randomBytes(25 * MIB));
        assert.equal((await tas(home, 'push', source)).code, 0);
        assert.ok(chunkSizes(api).every(size => size <= MAX_CHUNK_SIZE + 64));
    });
});
