import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { processFile, retrieveFile } from '../src/index.js';
import { FileIndex } from '../src/db/index.js';
import { backupRemoteManifest, downloadRemoteManifest } from '../src/manifest.js';
import { saveConfig } from '../src/utils/cli-helpers.js';
import { fromIndexTime, keepsHistory, parseMoment, recordsUnder, toIndexTime } from '../src/utils/history.js';

const PASSWORD = 'history-test-password';
const at = time => `2026-12-${time}`;

class FakePool {
    constructor() {
        this.messages = new Map();
        this.deleted = [];
        this.nextId = 1;
    }
    selectBotId() { return 'primary'; }
    usesCustomApi() { return false; }
    async sendFile(filePath) {
        const messageId = this.nextId++;
        this.messages.set(`file-${messageId}`, fs.readFileSync(filePath));
        return { messageId, fileId: `file-${messageId}`, botId: 'primary' };
    }
    async downloadFile(fileId) {
        if (!this.messages.has(fileId)) throw new Error(`no such file ${fileId}`);
        return this.messages.get(fileId);
    }
    async deleteMessage(messageId) {
        this.deleted.push(String(messageId));
        return this.messages.delete(`file-${messageId}`);
    }
}

describe('File history', () => {
    let dir;
    let db;
    let pool;
    let config;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-history-'));
        config = {
            configVersion: 3,
            passwordHash: 'test-only',
            bots: [{ id: 'primary', botToken: '1:test', chatId: 1, enabled: true }],
            createdAt: new Date().toISOString()
        };
        saveConfig(dir, config);
        pool = new FakePool();
        db = new FileIndex(path.join(dir, 'index.db'));
        db.init();
    });

    afterEach(() => {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const clock = time => { db.now = () => at(time); };
    /** Upload for real, then pretend it happened at the given time. */
    async function put(name, content, time, options = {}) {
        const source = path.join(dir, 'source.txt');
        fs.writeFileSync(source, content);
        const result = await processFile(source, {
            password: PASSWORD, dataDir: dir, config: { ...config, ...options }, telegramPool: pool,
            customName: name, replaceExisting: true
        });
        const id = db.findByExactName(name).id;
        const previous = db.listVersions(name)[0];
        db.db.prepare('UPDATE files SET created_at = ? WHERE id = ?').run(at(time), id);
        if (previous?.reason === 'replaced' && previous.removed_at > at('32')) {
            db.db.prepare('UPDATE file_versions SET removed_at = ? WHERE id = ?').run(at(time), previous.id);
        }
        return result;
    }
    async function read(record) {
        const outputPath = path.join(dir, 'out.txt');
        await retrieveFile(record, { password: PASSWORD, dataDir: dir, outputPath, config, telegramPool: pool });
        return fs.readFileSync(outputPath, 'utf8');
    }
    const namesAt = time => db.listFilesAt(at(time)).map(file => file.filename);

    it('keeps the replaced version readable and does not delete its messages', async () => {
        await put('docs/note.txt', 'first', '01 10:00:00');
        await put('docs/note.txt', 'second', '05 10:00:00');

        assert.equal(await read(db.listFilesAt(at('03 00:00:00'))[0]), 'first');
        assert.equal(await read(db.listFilesAt(at('06 00:00:00'))[0]), 'second');
        // Exactly one version at the moment of the change, and none before the start.
        assert.equal(await read(db.listFilesAt(at('05 10:00:00'))[0]), 'second');
        assert.equal(db.listFilesAt(at('05 10:00:00')).length, 1);
        assert.deepEqual(namesAt('01 09:59:59'), []);
        assert.equal(db.listAll().length, 1);
        assert.ok(pool.messages.has('file-1'));
    });

    it('deletes the replaced messages when history is off', async () => {
        await put('note.txt', 'first', '01 10:00:00');
        await put('note.txt', 'second', '05 10:00:00', { history: false });
        assert.equal(db.listVersions().length, 0);
        assert.ok(pool.deleted.includes('1'));
        assert.equal(keepsHistory({}), true);
        assert.equal(keepsHistory({ history: false }), false);
    });

    it('brings a deleted folder back without uploading', async () => {
        await put('photos/a.txt', 'A', '01 10:00:00');
        await put('photos/trip/b.txt', 'B', '01 10:00:00');
        await put('photos-old/c.txt', 'C', '01 10:00:00');
        clock('10 10:00:00');
        for (const file of db.listAll()) db.retireFile(file.id, { reason: 'deleted' });
        assert.equal(db.listAll().length, 0);
        const uploads = pool.nextId;

        clock('12 10:00:00');
        const { restored } = db.restoreRecords(recordsUnder(db.listDeleted(), 'photos'));
        assert.deepEqual(restored.sort(), ['photos/a.txt', 'photos/trip/b.txt']);
        assert.equal(pool.nextId, uploads);
        assert.equal(await read(db.findByExactName('photos/trip/b.txt')), 'B');
        // The gap between deletion and restore stays a gap.
        assert.deepEqual(namesAt('11 00:00:00'), []);
        assert.deepEqual(namesAt('13 00:00:00'), ['photos/a.txt', 'photos/trip/b.txt']);
        assert.deepEqual(db.listDeleted().map(file => file.filename), ['photos-old/c.txt']);
    });

    it('restores an older version, keeps the newer one, and can go forward again', async () => {
        await put('note.txt', 'first', '01 10:00:00');
        await put('note.txt', 'second', '05 10:00:00');
        clock('10 10:00:00');
        db.addTag(db.findByExactName('note.txt').id, 'work');
        assert.deepEqual(db.restoreRecords(db.listFilesAt(at('02 00:00:00'))).restored, ['note.txt']);
        assert.equal(await read(db.findByExactName('note.txt')), 'first');
        assert.deepEqual(db.getFileTags(db.findByExactName('note.txt').id), ['work']);
        assert.deepEqual(db.restoreRecords(db.listFilesAt(at('02 00:00:00'))).unchanged, ['note.txt']);

        clock('11 10:00:00');
        db.restoreRecords(db.listFilesAt(at('06 00:00:00')));
        assert.equal(await read(db.findByExactName('note.txt')), 'second');
    });

    it('shows the old name before a rename and never deletes shared messages', async () => {
        await put('draft.txt', 'text', '01 10:00:00');
        clock('05 10:00:00');
        db.renameFile(db.findByExactName('draft.txt').id, 'final.txt');
        assert.deepEqual(namesAt('03 00:00:00'), ['draft.txt']);
        assert.deepEqual(namesAt('06 00:00:00'), ['final.txt']);

        const { versions, chunks } = db.clearVersions();
        assert.equal(versions, 1);
        assert.deepEqual(chunks, []);
        assert.equal(await read(db.findByExactName('final.txt')), 'text');
    });

    it('purges a file with all of its versions, including older names', async () => {
        await put('draft.txt', 'one', '01 10:00:00');
        await put('draft.txt', 'two', '03 10:00:00');
        await put('other.txt', 'other', '03 10:00:00');
        clock('05 10:00:00');
        db.renameFile(db.findByExactName('draft.txt').id, 'final.txt');
        await put('final.txt', 'three', '07 10:00:00');
        const ids = db.purgeFile(db.findByExactName('final.txt').id).map(chunk => chunk.message_id);
        // "two" goes under both names. "one" never had the new name, so it stays.
        assert.deepEqual(db.listVersions().map(version => version.filename), ['draft.txt']);
        assert.equal(ids.length, 2);
        assert.equal(await read(db.listFilesAt(at('02 00:00:00'))[0]), 'one');
        assert.equal(await read(db.findByExactName('other.txt')), 'other');
    });

    it('clears by age and by folder', async () => {
        await put('a/x.txt', '1', '01 10:00:00');
        await put('a/x.txt', '2', '05 10:00:00');
        await put('a/x.txt', '3', '09 10:00:00');
        await put('b.txt', '1', '01 10:00:00');
        await put('b.txt', '2', '09 10:00:00');
        db.setHistoryCompleteSince(at('01 00:00:00'));

        const byAge = db.clearVersions({ before: at('06 00:00:00') });
        assert.equal(byAge.versions, 1);
        assert.equal(byAge.chunks.length, 1);
        assert.equal(db.getHistoryCompleteSince(), at('06 00:00:00'));
        assert.equal(db.clearVersions({ pathPrefix: 'a' }).versions, 1);
        assert.deepEqual(db.listVersions().map(version => version.filename), ['b.txt']);
        assert.equal(db.getHistoryStats().versions, 1);
    });

    it('counts old versions as depending on their bot', () => {
        const id = db.addFile({ filename: 'x', hash: 'a'.repeat(64), originalSize: 1, storedSize: 1, chunks: 1 });
        db.addChunk(id, 0, '50', 1, 'f', 'second');
        db.db.prepare('UPDATE files SET created_at = ?').run(at('01 00:00:00'));
        db.recordVersion(id, { reason: 'renamed' });
        assert.equal(db.countChunksByBot('second'), 1);
        db.retireFile(id, { reason: 'deleted', keepHistory: false });
        assert.equal(db.countChunksByBot('second'), 1);
        assert.equal(db.countChunksByBot('primary'), 0);
    });

    it('survives the loss of the local index', async () => {
        await put('note.txt', 'first', '01 10:00:00');
        await put('note.txt', 'second', '05 10:00:00');
        const options = { dataDir: dir, password: PASSWORD, config, telegramPool: pool };
        const pointer = await backupRemoteManifest(options);
        assert.equal(pointer.versions, 1);
        assert.equal(pointer.versionsLeftOut, 0);

        const manifest = await downloadRemoteManifest(options);
        db.importManifest({ ...db.exportManifest(), files: [], chunks: [], tags: [], versions: [], versionChunks: [] });
        assert.deepEqual(namesAt('03 00:00:00'), []);
        db.importManifest(manifest);
        assert.equal(await read(db.listFilesAt(at('03 00:00:00'))[0]), 'first');

        // A manifest from TAS 3.2 has no history and must not wipe the local one.
        const { versions, versionChunks, historyCompleteSince, ...older } = manifest;
        db.importManifest(older);
        assert.equal(db.listVersions().length, 1);
    });

    it('drops the oldest history from the manifest before it drops a file', async () => {
        db.db.transaction(() => {
            const insert = db.db.prepare(`
                INSERT INTO files (filename, hash, original_size, stored_size, chunks, compressed, created_at)
                VALUES (?, ?, 1, 1, 1, 0, ?)
            `);
            for (let index = 0; index < 400; index++) {
                const hash = Array.from({ length: 4 }, () => Math.random().toString(16).slice(2, 12).padEnd(10, '0')).join('');
                const day = String(1 + (index % 20)).padStart(2, '0');
                const id = insert.run(`file-${index}`, hash, at('01 00:00:00')).lastInsertRowid;
                db.addChunk(id, 0, String(1000 + index), 1, hash);
                if (index > 0) db.retireFile(id, { reason: 'deleted', removedAt: at(`${day} 12:00:00`) });
            }
        })();
        db.setHistoryCompleteSince(at('01 00:00:00'));
        const options = { dataDir: dir, password: PASSWORD, config, telegramPool: pool };
        const pointer = await backupRemoteManifest({ ...options, maxBytes: 12_000 });
        assert.equal(pointer.files, 1);
        assert.ok(pointer.versions > 0 && pointer.versionsLeftOut > 0);

        const manifest = await downloadRemoteManifest(options);
        assert.equal(manifest.versions.length, pointer.versions);
        assert.equal(manifest.versionChunks.length, pointer.versions);
        assert.ok(manifest.versions.every(version => version.removed_at >= manifest.historyCompleteSince));
        assert.equal(db.listVersions().length, 399);
        await assert.rejects(backupRemoteManifest({ ...options, maxBytes: 50 }), /recovery limit/);
    });
});

describe('Reading moments', () => {
    const now = new Date(2027, 0, 1, 14, 30, 0); // Friday
    const local = (...parts) => new Date(...parts).getTime();
    const parse = text => parseMoment(text, now).getTime();

    it('understands everyday words', () => {
        assert.equal(parse('now'), now.getTime());
        assert.equal(parse('yesterday'), local(2026, 11, 31, 23, 59, 59));
        assert.equal(parse('last Tuesday'), local(2026, 11, 29, 23, 59, 59));
        assert.equal(parse('friday'), local(2026, 11, 25, 23, 59, 59));
        assert.equal(parse('2 hours ago'), local(2027, 0, 1, 12, 30, 0));
        assert.equal(parse('90m'), local(2027, 0, 1, 13, 0, 0));
        assert.equal(parse('a month ago'), local(2026, 11, 1, 14, 30, 0));
        assert.equal(parse('last year'), local(2026, 0, 1, 14, 30, 0));
        assert.equal(parseMoment('1 month ago', new Date(2026, 2, 31, 9)).getTime(), local(2026, 1, 28, 9));
    });

    it('understands dates', () => {
        assert.equal(parse('2026-12-24'), local(2026, 11, 24, 23, 59, 59));
        assert.equal(parse('2027-01-01'), now.getTime());
        assert.equal(parse('2026-12-24 18:30'), local(2026, 11, 24, 18, 30));
        assert.equal(parse('2026-12-24T18:30:05Z'), Date.UTC(2026, 11, 24, 18, 30, 5));
    });

    it('refuses nonsense and the future', () => {
        for (const text of ['', 'soon', 'mo', '2026-02-30', '2026-12-24 25:00', '5 parsecs ago']) {
            assert.throws(() => parse(text), /Could not read the time/, text);
        }
        assert.throws(() => parse('2027-01-02'), /future/);
        assert.throws(() => parse('2027-01-01 15:00'), /future/);
    });

    it('round-trips index times as UTC', () => {
        assert.equal(toIndexTime(new Date(Date.UTC(2026, 11, 24, 18, 30, 5))), '2026-12-24 18:30:05');
        assert.equal(fromIndexTime('2026-12-24 18:30:05').getTime(), Date.UTC(2026, 11, 24, 18, 30, 5));
    });
});
