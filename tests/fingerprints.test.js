import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { processFile, retrieveFile } from '../src/index.js';
import { FileIndex } from '../src/db/index.js';
import { resumePendingUploads } from '../src/uploads/resume.js';
import { MemoryPool } from './helpers/memory-pool.js';

const PASSWORD = 'fingerprint-test-password';
const sha = data => crypto.createHash('sha256').update(data).digest('hex');

describe('Chunk fingerprints', () => {
    let root;
    let dataDir;
    let source;
    let pool;
    const options = () => ({
        password: PASSWORD,
        dataDir,
        config: { bots: [{ id: 'primary', enabled: true }] },
        telegramPool: pool,
        updateManifest: false
    });
    const open = () => {
        const db = new FileIndex(path.join(dataDir, 'index.db'));
        db.init();
        return db;
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-fingerprints-'));
        dataDir = path.join(root, 'data');
        fs.mkdirSync(dataDir);
        source = path.join(root, 'notes.txt');
        fs.writeFileSync(source, 'the quick brown fox '.repeat(200));
        pool = new MemoryPool();
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('takes a fingerprint of the exact bytes that go to Telegram, header included', async () => {
        await processFile(source, options());
        const db = open();
        const chunk = db.getChunks(db.findByExactName('notes.txt').id)[0];
        const check = db.getChunkCheck('primary', chunk.message_id);
        const uploaded = pool.messages.get(Number(chunk.message_id)).data;
        assert.equal(check.sha256, sha(uploaded));
        assert.equal(check.size, uploaded.length);
        assert.equal(check.size, chunk.size);
        assert.equal(check.origin, 'upload');
        db.close();
    });

    it('keeps the fingerprint when an interrupted upload is resumed', async () => {
        pool.sendFile = new Proxy(pool.sendFile, {
            apply: (target, self, args) => { throw new Error('simulated network failure'); }
        });
        await assert.rejects(processFile(source, options()), /upload paused/);
        pool = new MemoryPool();
        const db = open();
        await resumePendingUploads({ ...options(), db });
        const chunk = db.getChunks(db.findByExactName('notes.txt').id)[0];
        const check = db.getChunkCheck('primary', chunk.message_id);
        assert.equal(check.sha256, sha(pool.messages.get(Number(chunk.message_id)).data));
        assert.equal(check.origin, 'upload');
        db.close();
    });

    it('learns every chunk of a file that came back whole', async () => {
        await processFile(source, options());
        let db = open();
        const record = db.findByExactName('notes.txt');
        const chunk = db.getChunks(record.id)[0];
        // A vault written before fingerprints existed knows nothing.
        db.db.prepare('DELETE FROM chunk_checks').run();
        db.close();

        await retrieveFile(record, { ...options(), outputPath: path.join(root, 'out.txt') });
        db = open();
        const check = db.getChunkCheck('primary', chunk.message_id);
        assert.equal(check.sha256, sha(pool.messages.get(Number(chunk.message_id)).data));
        assert.equal(check.origin, 'file');
        assert.ok(check.last_read_at, 'a whole file that matched counts as a verified read');
        db.close();
    });

    it('learns nothing from a download that failed its hash', async () => {
        await processFile(source, options());
        let db = open();
        const record = db.findByExactName('notes.txt');
        db.db.prepare('DELETE FROM chunk_checks').run();
        db.close();

        await assert.rejects(
            retrieveFile({ ...record, hash: 'f'.repeat(64) }, { ...options(), outputPath: path.join(root, 'out.txt') }),
            /Integrity check failed/
        );
        db = open();
        assert.equal(db.exportFingerprints().length, 0);
        db.close();
    });

    it('lets a more certain fingerprint replace a weaker one, never the other way round', () => {
        const db = open();
        const file = db.addFile({ filename: 'a', hash: 'a'.repeat(64), originalSize: 1, storedSize: 1, chunks: 1, compressed: false });
        db.addChunk(file, 0, '7', 10, 'f7', null);
        const key = { bot: 'primary', messageId: 7, size: 10 };
        assert.equal(db.recordFingerprint({ ...key, sha256: 'a'.repeat(64), origin: 'read' }), 'new');
        assert.equal(db.recordFingerprint({ ...key, sha256: 'a'.repeat(64), origin: 'read' }), 'same');
        assert.equal(db.recordFingerprint({ ...key, sha256: 'b'.repeat(64), origin: 'read' }), 'differs');
        assert.equal(db.recordFingerprint({ ...key, sha256: 'b'.repeat(64), origin: 'file' }), 'replaced');
        assert.equal(db.getChunkCheck('primary', 7).sha256, 'b'.repeat(64));
        assert.equal(db.recordFingerprint({ ...key, sha256: 'c'.repeat(64), origin: 'read' }), 'differs');
        assert.equal(db.getChunkCheck('primary', 7).sha256, 'b'.repeat(64));
        assert.equal(db.getChunkCheck('primary', 7).origin, 'file');
        db.close();
    });

    it('travels in the recovery manifest, for chunks that are still used only', () => {
        const db = open();
        const file = db.addFile({ filename: 'a', hash: 'a'.repeat(64), originalSize: 1, storedSize: 1, chunks: 1, compressed: false });
        db.addChunk(file, 0, '7', 10, 'f7', 'primary');
        db.recordFingerprint({ bot: 'primary', messageId: 7, sha256: 'a'.repeat(64), size: 10, origin: 'upload' });
        db.recordFingerprint({ bot: 'primary', messageId: 8, sha256: 'b'.repeat(64), size: 10, origin: 'upload' });
        const manifest = db.exportManifest();
        assert.deepEqual(manifest.fingerprints.map(item => item.message_id), ['7'], 'message 8 belongs to no file');

        const other = new FileIndex(path.join(root, 'other.db'));
        other.init();
        other.recordFingerprint({ bot: 'primary', messageId: 7, sha256: 'd'.repeat(64), size: 10, origin: 'read' });
        other.importManifest({
            ...manifest,
            fingerprints: [...manifest.fingerprints, { bot: 'primary', message_id: '9', sha256: 'not a hash', size: 1 }]
        });
        assert.equal(other.getChunkCheck('primary', 7).sha256, 'd'.repeat(64), 'what this index already knows wins');
        assert.equal(other.getChunkCheck('primary', 9), undefined, 'a malformed fingerprint is ignored');
        other.close();
        db.close();
    });

    it('forgets chunks that no file uses any more', () => {
        const db = open();
        const file = db.addFile({ filename: 'a', hash: 'a'.repeat(64), originalSize: 1, storedSize: 1, chunks: 1, compressed: false });
        db.addChunk(file, 0, '7', 10, 'f7', null);
        db.registerChunks();
        db.recordFingerprint({ bot: 'primary', messageId: 99, sha256: 'b'.repeat(64), size: 10, origin: 'upload' });
        assert.equal(db.pruneProofRows(), 1);
        assert.ok(db.getChunkCheck('primary', 7));
        db.close();
    });
});
