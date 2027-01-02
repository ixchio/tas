/**
 * The website (docs/) shows the marks tas draws, computed in the visitor's
 * browser. These tests keep that copy equal to the program.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import chalk from 'chalk';
import { crest, seal } from '../src/utils/ui.js';

const site = name => new URL(`../docs/${name}`, import.meta.url);

globalThis.crypto ??= webcrypto; // Node 18 has no global one
new Function(readFileSync(site('js/seal.js'), 'utf8'))();
const port = globalThis.tasSeal;

const LEVELS = [' ', '▂', '▄', '▆'];
const PIXELS = [' ', '▀', '▄', '█'];
/** One entry for each coloured cell the terminal would get. */
const cells = text => [...text.matchAll(/\u001b\[38;2;(\d+);(\d+);(\d+)m([^\u001b]*)/g)]
    .flatMap(([, r, g, b, run]) => [...run].map(char => ({ char, colour: `rgb(${r}, ${g}, ${b})` })));

describe('website marks', () => {
    it('draws the same file seals as the program', async () => {
        chalk.level = 3;
        for (let index = 0; index < 200; index++) {
            const hash = createHash('sha256').update(randomBytes(16)).digest('hex');
            const terminal = cells(seal(hash));
            const browser = await port.seal(hash);
            assert.equal(terminal.length, 8, hash);
            browser.forEach((column, x) => {
                assert.equal(terminal[x].char, LEVELS[column.level], hash);
                if (column.level) assert.equal(terminal[x].colour, column.colour, hash);
            });
        }
    });

    it('draws the same vault crests as the program', async () => {
        chalk.level = 3;
        for (const id of ['tas', ...Array.from({ length: 60 }, () => randomBytes(8).toString('hex'))]) {
            const rows = crest(id).map(cells);
            const pixels = await port.crest(id);
            for (let row = 0; row < 4; row++) {
                for (let x = 0; x < 16; x++) {
                    const top = pixels[row * 2][x];
                    const bottom = pixels[row * 2 + 1][x];
                    assert.equal(rows[row][x].char, PIXELS[(top ? 1 : 0) + (bottom ? 2 : 0)], id);
                    if (top || bottom) assert.equal(rows[row][x].colour, top || bottom, id);
                }
            }
        }
    });
});

describe('website page', () => {
    const page = readFileSync(site('index.html'), 'utf8');

    it('keeps the warning that tas is not a backup', () => {
        assert.match(page, /not a backup/);
        assert.match(page, /end your access/);
        assert.match(page, /telegram\.org\/tos\/bot-developers/);
    });

    it('has every file it loads, and loads nothing from elsewhere', () => {
        const loaded = [...page.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="([^"]+)"/g)].map(match => match[1]);
        const styled = [...readFileSync(site('css/style.css'), 'utf8').matchAll(/url\(([^)]+)\)/g)]
            .map(match => `css/${match[1]}`);
        for (const path of [...loaded, ...styled]) {
            assert.ok(!/^(https?:)?\/\//.test(path), `${path} comes from another site`);
            assert.ok(existsSync(site(path)), `${path} is missing`);
        }
    });
});
