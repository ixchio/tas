/**
 * Everything TAS draws in the terminal.
 *
 * The idea: the only colour on screen is the user's own data. Every file has a
 * seal, a small mark drawn from its SHA-256. The same bytes always give the
 * same seal and one changed byte gives another, so a changed file is visible
 * at a glance. A vault has a larger seal of its own. Everything else stays in
 * the terminal's own colours, except yellow and red for problems.
 *
 * While a file is uploaded its name turns into noise, because that is what
 * Telegram gets to see. On the way back the noise turns into the name.
 */

import { createHash, randomBytes } from 'crypto';
import chalk from 'chalk';

// https://no-color.org, which chalk does not read by itself.
if (process.env.NO_COLOR && !process.env.FORCE_COLOR) chalk.level = 0;

const NOISE = '░▒▓█▚▞▙▟▛▜';
const PIXELS = [' ', '▀', '▄', '█'];
const LEVELS = [' ', '▂', '▄', '▆'];
const MARGIN = '  ';

// ---------- text ----------

/** File names come from disk or from other people: never let one move the cursor. */
export function clean(text) {
    return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '�');
}

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u;

/** Terminal columns a plain string takes. */
export function width(text) {
    let columns = 0;
    for (const char of text) {
        if (/\p{Mark}|\u200d|\ufe0f/u.test(char)) continue;
        columns += WIDE.test(char) ? 2 : 1;
    }
    return columns;
}

/** Shorten in the middle, because the end of a path says the most. */
export function fit(text, columns) {
    if (width(text) <= columns) return text;
    const chars = [...text];
    const tailColumns = Math.ceil((columns - 1) * 0.6);
    let tail = '';
    while (chars.length && width(chars[chars.length - 1] + tail) <= tailColumns) tail = chars.pop() + tail;
    let head = '';
    while (chars.length && width(head + chars[0] + tail) < columns) head += chars.shift();
    return `${head}…${tail}`;
}

const pad = (text, columns) => text + ' '.repeat(Math.max(0, columns - width(text)));
const columns = () => process.stdout.columns || 80;

export function bytes(value) {
    if (!Number.isFinite(value) || value <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const unit = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
    const amount = value / 1024 ** unit;
    return `${unit === 0 || amount >= 100 ? Math.round(amount) : amount.toFixed(1)} ${units[unit]}`;
}

export function count(amount, singular, plural = `${singular}s`) {
    return `${amount.toLocaleString('en-US')} ${amount === 1 ? singular : plural}`;
}

function duration(seconds) {
    if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, '0')}s`;
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** "14:02" today, "Tue 14:02" this week, "24 Dec 14:02" this year, then with the year. */
export function when(date, now = new Date()) {
    const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    if (date.toDateString() === now.toDateString()) return time;
    const days = (now - date) / 86_400_000;
    if (days >= 0 && days < 6) return `${date.toLocaleDateString('en-US', { weekday: 'short' })} ${time}`;
    const day = `${date.getDate()} ${date.toLocaleDateString('en-US', { month: 'short' })}`;
    return date.getFullYear() === now.getFullYear() ? `${day} ${time}` : `${day} ${date.getFullYear()}`;
}

/** "just now", "3 hours ago", "yesterday", "5 weeks ago". */
export function ago(date, now = new Date()) {
    const minutes = Math.max(0, Math.round((now - date) / 60_000));
    if (minutes < 2) return 'just now';
    if (minutes < 60) return `${minutes} minutes ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return hours === 1 ? 'an hour ago' : `${hours} hours ago`;
    const days = Math.round(hours / 24);
    if (days === 1) return 'yesterday';
    if (days < 14) return `${days} days ago`;
    if (days < 60) return `${Math.round(days / 7)} weeks ago`;
    return `${Math.round(days / 30)} months ago`;
}

/** One cell per day: a block for a clean drill, a red one for a problem, a dot for no drill. */
export const strip = states => states
    .map(state => state === 'clean' ? '█' : state === 'problem' ? chalk.red('█') : chalk.dim('·'))
    .join('');

// ---------- seals ----------

const digest = value => createHash('sha256').update(String(value)).digest();

/** OKLCH to RGB: every hue comes out equally bright, which HSL does not do. */
function colour(hue) {
    const [lightness, chroma] = [0.69, 0.17];
    const a = chroma * Math.cos(hue * Math.PI / 180);
    const b = chroma * Math.sin(hue * Math.PI / 180);
    const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
    return [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
    ].map(linear => {
        const value = Math.min(1, Math.max(0, linear));
        return Math.round(255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055));
    });
}

/** Two related colours that stay readable on dark and light terminals. */
function palette(seed) {
    const hue = ((seed[0] << 8) | seed[1]) % 360;
    return [hue, hue + 45 + (seed[2] % 60)].map(degrees => chalk.rgb(...colour(degrees)));
}

/**
 * One-line seal of a file, eight columns wide. Its top edge stays empty, so
 * seals in a list do not run into each other.
 */
export function seal(hash) {
    const seed = digest(hash);
    const [main, accent] = palette(seed);
    // The two middle columns are never empty, so every seal reads as one mark.
    const levels = [seed[3] % 4, seed[4] % 4, seed[5] % 4, 1 + (seed[6] % 3)];
    if (levels.every(level => level === levels[3])) levels[1] = (levels[1] + 1) % 4;
    const half = levels.map((level, index) => (seed[10 + index] % 3 === 0 ? accent : main)(LEVELS[level]));
    return [...half, ...half.slice().reverse()].join('');
}

/** Four-line seal of a whole vault, sixteen columns wide. */
export function crest(id) {
    const seed = digest(id);
    const more = digest(`${id}:pixels`);
    const [main, accent] = palette(seed);
    const filled = (x, y) => {
        // Round outline: pixels far from the centre stay empty.
        const distance = Math.hypot((7.5 - x) / 7.6, (3.5 - y) / 4);
        if (distance > 1.02) return false;
        const bit = (more[(y * 8 + x) % 32] >> (y >> 2)) & 7;
        return distance > 0.8 ? bit > 1 : bit > 3 - (x > 5 ? 1 : 0);
    };
    return [0, 1, 2, 3].map(row => {
        const half = Array.from({ length: 8 }, (_, x) => {
            const pixel = (filled(x, row * 2) ? 1 : 0) + (filled(x, row * 2 + 1) ? 2 : 0);
            return (more[(row * 8 + x + 5) % 32] % 4 === 0 ? accent : main)(PIXELS[pixel]);
        });
        return [...half, ...half.slice().reverse()].join('');
    });
}

/** What identifies a vault's crest. Vaults made before crests use their creation time. */
export function crestId(config) {
    return config?.crest || config?.createdAt || 'tas';
}

export function newCrestId() {
    return randomBytes(8).toString('hex');
}

/** The crest with up to four lines of text beside it. */
export function header(id, lines = []) {
    const art = crest(id);
    const beside = !process.stdout.isTTY || columns() >= 72;
    print();
    art.forEach((row, index) => print(`${MARGIN}${row}${beside && lines[index] ? MARGIN + lines[index] : ''}`));
    if (!beside) lines.filter(Boolean).forEach((line, index) => print(`${index ? '' : '\n'}${MARGIN}${line}`));
    print();
}

// ---------- lines ----------

let live = null;

/** Take a live line off the screen, if there is one. */
export const stopLive = () => live?.stop();

/** Print a line. A live line on screen is moved out of the way first. */
export function print(text = '') {
    live?.clear();
    console.log(text);
    live?.draw();
}

function printError(text) {
    live?.clear();
    console.error(text);
    live?.draw();
}

export const title = (text, detail = '') =>
    print(`\n${MARGIN}${chalk.bold(clean(text))}${detail ? `${MARGIN}${chalk.dim(detail)}` : ''}\n`);
export const say = text => wrap(text, MARGIN.length).forEach(line => print(line));
export const note = text => wrap(text, MARGIN.length).forEach(line => print(chalk.dim(line)));
export const done = (text, detail = '') =>
    print(`${MARGIN}${clean(text)}${detail ? `${MARGIN}${chalk.dim(detail)}` : ''}`);
/** A problem: the word in colour, the sentence beside it, wrapped under itself. */
function problem(word, paint, text, detail) {
    const indent = MARGIN.length * 2 + word.length;
    const [first, ...rest] = wrap(text, indent);
    return [
        `${MARGIN}${paint(word)}${MARGIN}${first.trimStart()}`,
        ...rest,
        ...(detail ? wrap(detail, indent).map(line => chalk.dim(line)) : [])
    ].join('\n');
}

export const warn = (text, detail = '') => print(problem('warning', chalk.yellow, text, detail));
export const fail = (text, detail = '') => printError(problem('error', chalk.red, text, detail));
/** A passing problem that should not end up in piped output. */
export const notice = text => printError(wrap(text, MARGIN.length).map(line => chalk.dim(line)).join('\n'));
export const strong = text => chalk.bold(text);
export const faint = text => chalk.dim(text);

/** Plain columns, first one in the normal colour. */
export function table(rows) {
    const cells = rows.map(row => row.map(clean));
    const sizes = cells[0].map((_, index) => Math.max(...cells.map(row => width(row[index]))));
    for (const row of cells) {
        print(MARGIN + row.map((text, index) => (index === 0 ? pad(text, sizes[index]) : chalk.dim(pad(text, sizes[index])))).join(MARGIN).trimEnd());
    }
}

/** A numbered step of a longer conversation. */
export function step(number, text, detail) {
    print(`\n${MARGIN}${chalk.bold(`${number}${MARGIN}${clean(text)}`)}`);
    wrap(detail, MARGIN.length * 2 + 1).forEach(line => print(chalk.dim(line)));
    print();
}

/** Commands to try next, with what they do. */
export function commands(rows) {
    const size = Math.max(...rows.map(([name]) => width(name)));
    const room = process.stdout.isTTY ? columns() - size - MARGIN.length * 2 - 1 : Infinity;
    for (const [name, what] of rows) print(`${MARGIN}${pad(clean(name), size)}${room > 10 ? MARGIN + chalk.dim(fit(what, room)) : ''}`);
}

/** One line of a check-up. */
export function check(status, label, detail = '') {
    const paint = { ok: chalk.dim, warn: chalk.yellow, fail: chalk.red }[status];
    print(`${MARGIN}${paint(status.padEnd(4))}${MARGIN}${clean(label)}`);
    if (detail) wrap(detail, 8).forEach(line => print(chalk.dim(line)));
}

/** Break prose at the terminal's edge, keeping its indent. */
function wrap(text, indent) {
    const body = clean(text).trimStart();
    indent += clean(text).length - body.length;
    // Piped output and logs keep whole sentences on one line.
    const limit = process.stdout.isTTY ? Math.max(30, Math.min(columns(), 92) - indent - 1) : Infinity;
    const lines = [''];
    for (const word of body.split(' ')) {
        const line = lines[lines.length - 1];
        if (line && width(line) + 1 + width(word) > limit) lines.push(word);
        else lines[lines.length - 1] = line ? `${line} ${word}` : word;
    }
    return lines.map(line => ' '.repeat(indent) + line);
}

/** Aligned label and value rows. */
export function facts(rows) {
    const size = Math.max(...rows.map(([label]) => width(label)));
    for (const [label, value] of rows) print(`${MARGIN}${chalk.dim(pad(label, size))}${MARGIN}${value}`);
}

/** A file path with its folder dimmed. */
function paintPath(name) {
    const cut = name.lastIndexOf('/') + 1;
    return chalk.dim(name.slice(0, cut)) + name.slice(cut);
}

/**
 * File rows: seal, path, size, then extra columns. `lead` and `extra` return
 * arrays of plain strings; all columns line up. `names` is the least width of
 * the path column, so rows printed one at a time line up too. `alert` paints
 * the last column as a problem.
 */
export function files(records, extra = () => [], { lead = () => [], names: minimum = 0, alert = false } = {}) {
    const rows = records.map(record => ({
        seal: seal(record.hash),
        name: clean(record.filename),
        size: bytes(record.original_size),
        lead: lead(record).map(clean),
        extra: extra(record).map(clean)
    }));
    const widest = (key, index) => Math.max(0, ...rows.map(row => width(row[key][index] ?? '')));
    const leads = (rows[0]?.lead ?? []).map((_, index) => widest('lead', index));
    const extras = (rows[0]?.extra ?? []).map((_, index) => widest('extra', index));
    const sizes = Math.max(minimum > 0 ? 7 : 0, ...rows.map(row => row.size.length));
    const terminal = process.stdout.isTTY ? columns() - 1 : Infinity;
    const used = () => MARGIN.length * 2 + 8 + MARGIN.length + sizes +
        [...leads, ...extras].reduce((sum, size) => sum + size + MARGIN.length, 0);
    const widestName = Math.max(minimum, ...rows.map(row => width(row.name)));
    // A narrow terminal loses the last columns before names get unreadable.
    while (extras.length > 0 && !alert && terminal - used() < Math.min(widestName, 16)) {
        extras.pop();
        rows.forEach(row => row.extra.pop());
    }
    const names = Math.min(widestName, Math.max(8, terminal - used()));
    for (const row of rows) {
        print(MARGIN + [
            ...row.lead.map((text, index) => chalk.dim(pad(text, leads[index]))),
            row.seal,
            paintPath(pad(fit(row.name, names), names)),
            row.size.padStart(sizes),
            ...row.extra.map((text, index) => {
                const last = index === extras.length - 1;
                return (last && alert ? chalk.red : chalk.dim)(last ? text : pad(text, extras[index]));
            })
        ].join(MARGIN));
    }
}

// ---------- live line ----------

/**
 * One line for work in progress. `direction` is 'seal' while plain data turns
 * into ciphertext and 'open' on the way back. Without a terminal nothing
 * moves, and only the final line is printed.
 */
export class Live {
    constructor(label, { direction = 'seal' } = {}) {
        this.label = clean(label);
        this.direction = direction;
        this.status = '';
        this.ratio = null;
        this.paint = palette(digest(label));
        this.startedAt = Date.now();
        this.samples = [];
        this.noise = [];
        this.stream = process.stderr;
        if (this.stream.isTTY) {
            live?.stop();
            live = this;
            this.timer = setInterval(() => this.draw(), 90);
            this.timer.unref();
            this.draw();
        }
    }

    /** Say what is happening when there is no amount to show yet. */
    update(status) {
        this.status = clean(status).replace(/\.{3}$/, '');
        return this;
    }

    progress(current, total) {
        const now = Date.now();
        this.current = current;
        this.total = total;
        this.ratio = total > 0 ? Math.min(1, current / total) : 1;
        this.samples.push({ now, current });
        this.samples = this.samples.filter(sample => now - sample.now < 15_000 || sample === this.samples.at(-1));
        if (now - this.drawnAt >= 90) this.draw();
    }

    details() {
        if (this.ratio === null) return this.status;
        const first = this.samples[0];
        const last = this.samples.at(-1);
        const speed = last.now > first.now ? (last.current - first.current) / ((last.now - first.now) / 1000) : 0;
        return [
            `${Math.floor(this.ratio * 100)}%`.padStart(4),
            `${bytes(this.current)} of ${bytes(this.total)}`,
            speed > 0 ? `${bytes(speed)}/s` : '',
            speed > 0 && this.ratio < 1 ? `${duration((this.total - this.current) / speed)} left` : ''
        ].filter(Boolean).join(MARGIN);
    }

    frame() {
        const available = (this.stream.columns || 80) - 1;
        const field = Math.min(Math.max(12, width(this.label)), 30, Math.floor(available * 0.4));
        const name = [...pad(fit(this.label, field), field)];
        const step = Math.floor((Date.now() - this.startedAt) / 90);
        const edge = this.ratio === null ? null : Math.round(this.ratio * name.length);
        const noisy = index => {
            // No amount known: a short patch of noise wanders over the name.
            if (edge === null) return (index - step + 10_000 * name.length) % name.length < 4;
            return this.direction === 'seal' ? index < edge : index >= edge;
        };
        const text = name.map((char, index) => {
            if (!noisy(index)) return char;
            // A few cells change per frame, so it shimmers instead of flickering.
            if (!this.noise[index] || Math.random() < 0.25) {
                const glyph = NOISE[Math.floor(Math.random() * NOISE.length)];
                this.noise[index] = this.paint[Math.random() < 0.3 ? 1 : 0](glyph);
            }
            return this.noise[index] + (width(char) === 2 ? ' ' : '');
        }).join('');
        const room = available - field - MARGIN.length * 2;
        return `${MARGIN}${text}${MARGIN}${chalk.dim(fit(this.details(), Math.max(0, room)))}`;
    }

    draw() {
        if (!this.timer) return;
        this.drawnAt = Date.now();
        this.stream.write(`\r\u001b[2K${this.frame()}`);
    }

    clear() {
        if (this.timer) this.stream.write('\r\u001b[2K');
    }

    /** Take the line away. Returns how long it was there, for the final line. */
    stop() {
        this.clear();
        clearInterval(this.timer);
        this.timer = null;
        if (live === this) live = null;
        return duration((Date.now() - this.startedAt) / 1000);
    }
}

/** Questions in the same voice as the rest of the screen. */
export const promptTheme = {
    prefix: { idle: ' ', done: ' ' },
    icon: { cursor: '▸' },
    style: {
        message: text => chalk.bold(text),
        answer: text => chalk.dim(text),
        highlight: text => chalk.bold(text),
        error: text => chalk.red(`  ${text}`)
    }
};
