import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FileIndex } from '../src/db/index.js';
import { runCensus } from '../src/proof/census.js';
import { chooseReads, proofStrip, proofSummary, runDrill } from '../src/proof/drill.js';
import { upperBound } from '../src/proof/bound.js';
import { MemoryPool, seedVault, seededRandom } from './helpers/memory-pool.js';

const DAY = 86_400_000;
const START = new Date('2027-02-01T12:00:00.000Z');
const later = days => new Date(START.getTime() + days * DAY);

describe('Vault drill', () => {
    let dir;
    let db;
    let pool;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-drill-'));
        db = new FileIndex(path.join(dir, 'index.db'));
        db.init();
        pool = new MemoryPool();
    });
    afterEach(() => {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const drill = (options = {}) => runDrill({ db, pool, now: START, random: seededRandom(7), ...options });

    it('reads a small vault back whole and proves it exactly', async () => {
        seedVault(db, pool, 10);
        const result = await drill();
        assert.equal(result.biopsy.asked, 10);
        assert.equal(result.biopsy.verified, 10);
        assert.equal(result.problems, 0);
        assert.deepEqual(result.proof.bound, { damaged: 0, fraction: 0, exact: true });
        assert.equal(result.proof.population, 10);
        assert.equal(db.listAudits().length, 1);
        assert.equal(db.listAudits()[0].problems, 0);
    });

    it('starts a new window when a small vault has been read through, so later damage is found', async () => {
        const seeded = seedVault(db, pool, 10);
        await drill();
        pool.corrupt(seeded[3].messageId);
        const second = await drill({ now: later(1) });
        assert.equal(second.biopsy.asked, 10, 'everything is read again');
        assert.equal(second.biopsy.failed, 1);
        assert.equal(second.problems, 1);
        assert.deepEqual(second.problemChunks, [{ bot: 'primary', message_id: String(seeded[3].messageId), problem: 'changed' }]);
        assert.deepEqual(second.files, ['file-3.bin']);
    });

    it('draws a sample without replacement across days, and the bound follows the draws', async () => {
        seedVault(db, pool, 100);
        const first = await drill({ chunks: 30 });
        assert.equal(first.proof.probed, 30);
        const second = await drill({ chunks: 30, now: later(1) });
        assert.equal(second.proof.probed, 60, 'nothing was drawn twice');
        const drawn = new Set(pool.downloads);
        assert.equal(drawn.size, 60);
        assert.deepEqual(second.proof.bound, upperBound({ population: 100, probed: 60, failed: 0 }));
        assert.ok(second.proof.bound.fraction < first.proof.bound.fraction);
    });

    it('reports a changed chunk, names its file, and keeps failing until it is repaired', async () => {
        const seeded = seedVault(db, pool, 20);
        const original = Buffer.from(pool.messages.get(seeded[5].messageId).data);
        pool.corrupt(seeded[5].messageId);
        const first = await drill({ chunks: 20 });
        assert.equal(first.biopsy.failed, 1);
        assert.equal(first.proof.failed, 1);
        assert.equal(first.problems, 1);
        assert.ok(first.proof.bound.damaged >= 1);
        assert.match(db.getChunkCheck('primary', seeded[5].messageId).last_problem, /do not match/);

        // A drill that draws nothing else still looks at what was wrong.
        const still = await drill({ chunks: 0, now: later(1) });
        assert.equal(still.problems, 1, 'a problem does not vanish because it was not drawn again');

        const recheck = await drill({ chunks: 20, now: later(2) });
        assert.equal(recheck.problems, 1);
        pool.messages.get(seeded[5].messageId).data = original;
        const repaired = await drill({ chunks: 20, now: later(3) });
        assert.equal(repaired.problems, 0);
        assert.equal(db.listProblemChunks().length, 0);
    });

    it('reads a chunk a second time before calling it changed', async () => {
        const seeded = seedVault(db, pool, 3);
        const real = pool.downloadFile.bind(pool);
        let first = true;
        pool.downloadFile = async fileId => {
            const data = await real(fileId);
            if (fileId === seeded[0].fileId && first) {
                first = false;
                data[100] ^= 1;
            }
            return data;
        };
        const result = await drill();
        assert.equal(result.biopsy.failed, 0);
        assert.equal(result.biopsy.verified, 3);
    });

    it('counts a chunk Telegram has lost, and leaves it out of the population', async () => {
        const seeded = seedVault(db, pool, 10);
        pool.forget(seeded[2].messageId);
        const result = await drill();
        assert.equal(result.biopsy.gone, 1);
        assert.equal(result.problems, 1);
        assert.equal(result.problemChunks[0].problem, 'gone');
        assert.equal(result.proof.population, 9);
        assert.equal(result.goneChunks, 1);
    });

    it('leaves two chunks alone that share a message number from different chats, and checks the good one again once the dead entry is gone', async () => {
        const seeded = seedVault(db, pool, 3);
        // A vault set up again with a new chat keeps its old rows: same bot, same message number, a file id nobody can open.
        const dead = db.addFile({ filename: 'old.jpg', hash: 'f'.repeat(64), originalSize: 10, storedSize: 10, chunks: 1, compressed: false });
        db.addChunk(dead, 0, String(seeded[1].messageId), 10, 'dead-file-id', null);
        db.markChunkSeen('primary', seeded[1].messageId, '2027-01-01T00:00:00.000Z', false); // an earlier drill called it gone

        const first = await drill();
        assert.equal(first.ambiguousChunks, 2);
        assert.equal(first.biopsy.asked, 2, 'only the unambiguous chunks are read');
        assert.equal(first.biopsy.gone, 0, 'the dead file id is not mistaken for a lost chunk');
        assert.ok(!pool.downloads.includes('dead-file-id'));

        db.db.prepare('DELETE FROM chunks WHERE file_id = ?').run(dead);
        const second = await drill({ now: later(1) });
        assert.equal(second.ambiguousChunks, 0);
        assert.equal(second.problems, 0, 'the chunk that was wrongly called gone is read and cleared');
        assert.equal(db.getChunkCheck('primary', seeded[1].messageId).gone_at, null);
    });

    it('does not blame the vault when Telegram cannot be reached', async () => {
        seedVault(db, pool, 5);
        pool.offline = true;
        const result = await drill();
        assert.equal(result.biopsy.unreadable, 5);
        assert.equal(result.biopsy.verified, 0);
        assert.equal(result.problems, 0);
        assert.equal(result.proof.probed, 0);
        assert.equal(result.proof.bound, null);
    });

    it('learns chunks stored before fingerprints, and only vouches for them a day later', async () => {
        seedVault(db, pool, 8, { fingerprinted: false });
        const first = await drill();
        assert.equal(first.biopsy.learned, 8);
        assert.equal(first.biopsy.verified, 0);
        assert.equal(first.proof.bound, null, 'a fingerprint from a first read is not a proof');
        assert.equal(first.coverage.fingerprinted, 8);

        const sameDay = await drill({ now: new Date(START.getTime() + 3600_000) });
        assert.equal(sameDay.biopsy.verified, 0, 'an hour later is still the same look');

        const nextDay = await drill({ now: later(2) });
        assert.equal(nextDay.biopsy.verified, 8);
        assert.ok(nextDay.proof.bound.exact);
    });

    it('refuses to learn a chunk that is not a TAS chunk or has the wrong size', async () => {
        const seeded = seedVault(db, pool, 3, { fingerprinted: false });
        pool.messages.get(seeded[0].messageId).data = Buffer.alloc(300, 1);
        pool.messages.get(seeded[1].messageId).data = Buffer.concat([pool.messages.get(seeded[1].messageId).data, Buffer.from('x')]);
        const result = await drill();
        assert.equal(result.biopsy.learned, 1);
        assert.equal(result.biopsy.failed, 2);
        assert.equal(db.getChunkCheck('primary', seeded[0].messageId).sha256, null);
    });

    it('opens a new window after thirty days', async () => {
        seedVault(db, pool, 50);
        const first = await drill({ chunks: 10 });
        assert.equal(first.proof.probed, 10);
        const within = await drill({ chunks: 10, now: later(29) });
        assert.equal(within.windowStart, first.windowStart);
        assert.equal(within.proof.probed, 20);
        const after = await drill({ chunks: 10, now: later(31) });
        assert.notEqual(after.windowStart, first.windowStart);
        assert.equal(after.proof.probed, 10, 'the old draws no longer count');
    });

    it('does not count chunks uploaded after the window opened', async () => {
        seedVault(db, pool, 20);
        await drill({ chunks: 5 });
        seedVault(db, pool, 5, { prefix: 'new', at: later(0.5).toISOString() });
        const result = await drill({ chunks: 5, now: later(1) });
        assert.equal(result.proof.population, 20);
        assert.equal(db.proofCounts(result.windowStart).total, 25);
    });

    it('asks Telegram about every chunk in a census and re-asks before calling one missing', async () => {
        const seeded = seedVault(db, pool, 12);
        pool.forget(seeded[4].messageId);
        const real = pool.getFile.bind(pool);
        let hiccup = true;
        pool.getFile = async fileId => {
            if (fileId === seeded[7].fileId && hiccup) {
                hiccup = false;
                throw Object.assign(new Error('ETELEGRAM: 400 temporarily unavailable'), { response: { status: 400 } });
            }
            return real(fileId);
        };
        const result = await drill({ chunks: 0, census: true });
        assert.deepEqual(result.census, { checked: 12, alive: 11, missing: 1, unreachable: 0 });
        assert.equal(result.problems, 1);
        assert.ok(db.getChunkCheck('primary', seeded[4].messageId).gone_at);
        assert.equal(db.getChunkCheck('primary', seeded[7].messageId).gone_at, null);
        assert.ok(db.getChunkCheck('primary', seeded[7].messageId).last_seen_at);
    });

    it('keeps a census honest when the connection drops', async () => {
        seedVault(db, pool, 4);
        pool.offline = true;
        const found = await runCensus({ pool, chunks: db.listProofChunks() });
        assert.deepEqual([found.alive, found.missing, found.unreachable], [0, 0, 4]);
    });

    it('records a failed rebuild from nothing as a problem, and a good one as proof', async () => {
        seedVault(db, pool, 2);
        const broken = await drill({ chunks: 0, fromZero: async () => { throw Object.assign(new Error('Nothing is pinned'), { code: 'no-pin' }); } });
        assert.equal(broken.zero.error, 'Nothing is pinned');
        assert.equal(broken.problems, 1);
        const fine = await drill({
            chunks: 0,
            now: later(1),
            fromZero: async () => ({ files: 2, chunks: 2, createdAt: START.toISOString(), notInRecovery: [], opened: { filename: 'a', size: 1 } })
        });
        assert.equal(fine.problems, 0);
        assert.equal(db.listAudits()[0].detail.zero.opened, true);
    });

    it('stops reading at a byte budget but always reads at least one chunk', async () => {
        seedVault(db, pool, 30);
        const result = await drill({ chunks: 30, bytes: 1000 });
        assert.ok(result.biopsy.asked >= 1 && result.biopsy.asked <= 4, String(result.biopsy.asked));
        const tiny = await drill({ chunks: 30, bytes: 1, now: later(1) });
        assert.equal(tiny.biopsy.asked, 1);
    });

    it('keeps a ledger and draws the last thirty days as a strip', async () => {
        seedVault(db, pool, 10);
        await drill({ now: later(0) });
        const broken = seedVault(db, pool, 1, { prefix: 'late', at: later(1).toISOString() });
        pool.forget(broken[0].messageId);
        await drill({ chunks: 0, census: true, now: later(5) });
        const audits = db.listAudits();
        assert.equal(audits.length, 2);
        const strip = proofStrip(audits, { days: 7, now: later(6) });
        assert.deepEqual(strip, ['clean', 'none', 'none', 'none', 'none', 'problem', 'none']);
        const summary = proofSummary(db, { now: later(6) });
        assert.equal(summary.drilled, true);
        assert.equal(summary.standing, 1);
        const blank = new FileIndex(':memory:');
        blank.init();
        assert.deepEqual(proofSummary(blank), { drilled: false, standing: 0 });
        blank.close();
    });
});

describe('Choosing what to read', () => {
    const row = (index, extra = {}) => ({
        bot: 'primary', message_id: String(index), file_telegram_id: `f${index}`, size: 100, sha256: 'a'.repeat(64),
        origin: 'upload', fingerprinted_at: '2027-01-01T00:00:00.000Z', sampled_at: null, gone_at: null, ...extra
    });
    const WINDOW = '2027-01-15T00:00:00.000Z';

    it('never draws a chunk twice, or one the window cannot vouch for', () => {
        const rows = [
            ...Array.from({ length: 40 }, (_, index) => row(index)),
            row(100, { sampled_at: '2027-01-16T00:00:00.000Z' }),
            row(101, { fingerprinted_at: '2027-01-20T00:00:00.000Z' }),
            row(102, { gone_at: '2027-01-10T00:00:00.000Z' }),
            row(103, { file_telegram_id: null })
        ];
        const { reads } = chooseReads({ rows, windowStart: WINDOW, count: 40, random: seededRandom(3) });
        const ids = reads.map(read => read.message_id);
        assert.equal(new Set(ids).size, ids.length);
        assert.equal(reads.length, 40);
        for (const excluded of ['100', '101', '102', '103']) assert.ok(!ids.includes(excluded), excluded);
    });

    it('gives a quarter of the reads to chunks without a fingerprint, more when nothing else is left', () => {
        const fingerprinted = Array.from({ length: 30 }, (_, index) => row(index));
        const unknown = Array.from({ length: 30 }, (_, index) => row(200 + index, { sha256: null, origin: null, fingerprinted_at: null }));
        const mixed = chooseReads({ rows: [...fingerprinted, ...unknown], windowStart: WINDOW, count: 20, random: seededRandom(5) });
        assert.equal(mixed.reads.filter(read => read.mode === 'learn').length, 5);
        assert.equal(mixed.reads.filter(read => read.mode === 'sample').length, 15);
        const onlyUnknown = chooseReads({ rows: unknown, windowStart: WINDOW, count: 20, random: seededRandom(5) });
        assert.equal(onlyUnknown.reads.filter(read => read.mode === 'learn').length, 20);
    });

    it('picks every chunk about equally often', () => {
        const rows = Array.from({ length: 10 }, (_, index) => row(index));
        const seen = new Array(10).fill(0);
        const random = seededRandom(11);
        for (let round = 0; round < 2000; round++) {
            for (const read of chooseReads({ rows, windowStart: WINDOW, count: 3, random }).reads) seen[Number(read.message_id)]++;
        }
        const mean = 2000 * 3 / 10;
        for (const count of seen) assert.ok(Math.abs(count - mean) < mean * 0.12, `${count} against ${mean}`);
    });
});
