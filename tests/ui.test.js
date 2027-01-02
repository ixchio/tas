import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ago, bytes, clean, crest, crestId, fit, seal, strip, when, width } from '../src/utils/ui.js';

const sha = text => createHash('sha256').update(text).digest('hex');
const plain = text => text.replace(/\u001b\[[\d;]*m/g, '');

describe('terminal output', () => {
    it('gives the same file the same seal and a changed file another one', () => {
        assert.equal(seal(sha('a')), seal(sha('a')));
        const seals = new Set(Array.from({ length: 50 }, (_, index) => seal(sha(`file ${index}`))));
        assert.ok(seals.size > 30, `only ${seals.size} different seals in 50 files`);
    });

    it('draws mirrored seals of a fixed width that are never empty', () => {
        for (let index = 0; index < 300; index++) {
            const mark = [...plain(seal(sha(String(index))))];
            assert.equal(mark.length, 8);
            assert.deepEqual(mark, mark.slice().reverse());
            assert.ok(mark.some(char => char !== ' '));
            for (const row of crest(String(index))) assert.equal(plain(row).length, 16);
        }
    });

    it('keeps the crest of a vault made before crests existed', () => {
        assert.equal(crestId({ createdAt: '2026-01-01' }), '2026-01-01');
        assert.equal(crestId({ createdAt: '2026-01-01', crest: 'abc' }), 'abc');
    });

    it('does not let a file name control the terminal', () => {
        assert.equal(clean('a\u001b[2Jb\nc\u202Ed'), 'a�[2Jb�c�d');
    });

    it('measures and shortens wide names', () => {
        assert.equal(width('アマン.txt'), 10);
        assert.equal(fit('short.txt', 20), 'short.txt');
        for (const name of ['a-very-long-name-for-one-file.tar.gz', 'アマンアマンアマンアマンアマン.txt']) {
            const short = fit(name, 16);
            assert.ok(width(short) <= 16, short);
            assert.match(short, /….*\.(gz|txt)$/);
        }
    });

    it('formats sizes and times', () => {
        assert.deepEqual([0, 10, 1536, 5 * 1024 ** 2, 700 * 1024 ** 3].map(bytes), ['0 B', '10 B', '1.5 KB', '5.0 MB', '700 GB']);
        const now = new Date(2027, 0, 20, 12, 0);
        assert.equal(when(new Date(2027, 0, 20, 9, 5), now), '09:05');
        assert.equal(when(new Date(2027, 0, 18, 9, 5), now), 'Mon 09:05');
        assert.equal(when(new Date(2027, 0, 2, 9, 5), now), '2 Jan 09:05');
        assert.equal(when(new Date(2026, 5, 2, 9, 5), now), '2 Jun 2026');
    });

    it('says how long ago in the words a person would use', () => {
        const now = new Date(2027, 2, 1, 12, 0);
        const before = minutes => new Date(now.getTime() - minutes * 60_000);
        assert.deepEqual(
            [0, 1, 5, 59, 60, 150, 1440, 2 * 1440, 13 * 1440, 30 * 1440, 100 * 1440].map(minutes => ago(before(minutes), now)),
            ['just now', 'just now', '5 minutes ago', '59 minutes ago', 'an hour ago', '3 hours ago', 'yesterday', '2 days ago', '13 days ago', '4 weeks ago', '3 months ago']
        );
        assert.equal(ago(new Date(now.getTime() + 60_000), now), 'just now', 'a clock that runs ahead does not say "-1 minutes"');
    });

    it('draws a month of drills as one cell per day', () => {
        assert.equal(plain(strip(['clean', 'none', 'problem', 'clean'])), '█·██');
        assert.equal(plain(strip([])), '');
    });
});
