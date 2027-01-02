/**
 * Compression tests
 */

import { test, describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import { Compressor, looksIncompressible } from '../src/utils/compression.js';
import { processFile, retrieveFile } from '../src/index.js';
import { FileIndex } from '../src/db/index.js';
import { MemoryPool } from './helpers/memory-pool.js';

describe('Compressor', () => {
    test('compresses and decompresses text correctly', async () => {
        const compressor = new Compressor();

        const original = Buffer.from('Hello, World! This is some text that should compress well. '.repeat(100));
        const { data: compressed, compressed: wasCompressed } = await compressor.compress(original);

        assert.ok(wasCompressed, 'Text should be compressed');
        assert.ok(compressed.length < original.length, 'Compressed size should be smaller');

        const decompressed = await compressor.decompress(compressed, wasCompressed);
        assert.deepStrictEqual(decompressed, original);
    });

    test('skips compression for already compressed formats', async () => {
        const compressor = new Compressor();

        assert.ok(compressor.shouldSkip('image.jpg'));
        assert.ok(compressor.shouldSkip('video.mp4'));
        assert.ok(compressor.shouldSkip('archive.zip'));
        assert.ok(compressor.shouldSkip('audio.mp3'));

        assert.ok(!compressor.shouldSkip('document.txt'));
        assert.ok(!compressor.shouldSkip('code.js'));
        assert.ok(!compressor.shouldSkip('data.json'));
    });

    test('returns original data for non-compressible random data', async () => {
        const compressor = new Compressor();

        // Random data doesn't compress well
        const original = Buffer.alloc(1000);
        for (let i = 0; i < original.length; i++) {
            original[i] = Math.floor(Math.random() * 256);
        }

        const { data, compressed } = await compressor.compress(original, 'random.bin');

        // If compression made it bigger, should return original
        if (!compressed) {
            assert.deepStrictEqual(data, original);
        }
    });

    test('handles empty data', async () => {
        const compressor = new Compressor();

        const original = Buffer.from('');
        const { data, compressed } = await compressor.compress(original);
        const decompressed = await compressor.decompress(data, compressed);

        assert.deepStrictEqual(decompressed, original);
    });
});

describe('Telling data that will not shrink from data that will', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-sniff-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const write = (name, data) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, data);
        return { file, size: data.length };
    };
    const KB = 1024;
    const words = size => Buffer.from('the quick brown fox jumps over the lazy dog. '.repeat(Math.ceil(size / 40))).subarray(0, size);

    it('says yes to random bytes', async () => {
        const { file, size } = write('noise.dat', crypto.randomBytes(300 * KB));
        assert.equal(await looksIncompressible(file, size), true);
        const big = write('noise-big.dat', crypto.randomBytes(5 * 1024 * KB));
        assert.equal(await looksIncompressible(big.file, big.size), true);
    });

    it('says no to text, and no to anything small enough that compressing costs nothing', async () => {
        const text = write('words.dat', words(300 * KB));
        assert.equal(await looksIncompressible(text.file, text.size), false);
        const small = write('small.dat', crypto.randomBytes(100 * KB));
        assert.equal(await looksIncompressible(small.file, small.size), false);
        const empty = write('empty.dat', Buffer.alloc(0));
        assert.equal(await looksIncompressible(empty.file, empty.size), false);
    });

    it('says no as soon as one of the places it looks would shrink', async () => {
        const size = 2 * 1024 * KB;
        const head = write('head.dat', Buffer.concat([words(64 * KB), crypto.randomBytes(size - 64 * KB)]));
        assert.equal(await looksIncompressible(head.file, head.size), false, 'text at the start');
        const tail = write('tail.dat', Buffer.concat([crypto.randomBytes(size - 64 * KB), words(64 * KB)]));
        assert.equal(await looksIncompressible(tail.file, tail.size), false, 'text at the end');
        const middle = crypto.randomBytes(size);
        words(128 * KB).copy(middle, Math.floor((size - 64 * KB) / 2) - 32 * KB);
        const file = write('middle.dat', middle);
        assert.equal(await looksIncompressible(file.file, file.size), false, 'text in the middle');
    });

    it('lets the stream pass bytes through untouched when told the data will not shrink', async () => {
        const compressor = new Compressor();
        const data = crypto.randomBytes(5000);
        const passed = await collect(compressor.getCompressStream('noise.dat', { incompressible: true }), data);
        assert.equal(passed.compressed, false);
        assert.ok(passed.bytes.equals(data));
        const gzipped = await collect(compressor.getCompressStream('notes.txt'), words(5000));
        assert.equal(gzipped.compressed, true);
        assert.equal(gzipped.bytes[0], 0x1f);
        assert.equal(compressor.getCompressStream('photo.jpg').compressed, false);
    });

    it('stores such a file as it is and brings it back identical, next to one that did shrink', async () => {
        const dataDir = path.join(dir, 'data');
        fs.mkdirSync(dataDir);
        const pool = new MemoryPool();
        const options = { password: 'sniff-test-password', dataDir, config: { bots: [{ id: 'primary', enabled: true }] }, telegramPool: pool, updateManifest: false };
        const noise = write('blob.dat', crypto.randomBytes(400 * KB));
        const text = write('doc.dat', words(400 * KB));
        await processFile(noise.file, { ...options, customName: 'blob.dat' });
        await processFile(text.file, { ...options, customName: 'doc.dat' });

        const db = new FileIndex(path.join(dataDir, 'index.db'));
        db.init();
        const stored = { blob: db.findByExactName('blob.dat'), doc: db.findByExactName('doc.dat') };
        assert.equal(stored.blob.compressed, 0);
        assert.equal(stored.doc.compressed, 1);
        assert.ok(stored.doc.stored_size < text.size / 10);
        assert.ok(stored.blob.stored_size < noise.size + 100, 'no growth from gzip framing');
        for (const [name, source] of [['blob.dat', noise.file], ['doc.dat', text.file]]) {
            const output = path.join(dir, `out-${name}`);
            await retrieveFile(db.findByExactName(name), { password: options.password, dataDir, outputPath: output, config: options.config, telegramPool: pool });
            assert.ok(fs.readFileSync(output).equals(fs.readFileSync(source)), name);
        }
        db.close();
    });
});

async function collect({ stream, compressed }, data) {
    const parts = [];
    await pipeline(Readable.from([data]), stream, async function* (source) {
        for await (const part of source) parts.push(part);
    });
    return { compressed, bytes: Buffer.concat(parts) };
}
