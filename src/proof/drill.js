/**
 * The vault drill: proof that the files can come back, gathered a little at a
 * time.
 *
 * Telegram holds the chunks and gives no promise about them. The drill is the
 * only way to know, and it has three parts that answer different questions:
 *
 *   biopsy   read a random sample of chunks back and compare each with the
 *            fingerprint taken when it was uploaded. Says how sure we can be
 *            that the bytes are unchanged, and for how much of the vault.
 *   census   ask Telegram whether it still knows every chunk. No bytes move.
 *            Finds lost chunks, which a sample rarely hits.
 *   zero     rebuild the vault from a bot token and the password alone, in a
 *            scratch folder, and open a file. Proves the recovery point.
 *
 * Every run lands in a ledger. Draws are made without replacement inside a
 * window of 30 days, so all draws of the window together are one random sample
 * and the bound in bound.js holds for them.
 */

import crypto from 'crypto';
import { performance } from 'perf_hooks';
import { upperBound } from './bound.js';
import { classifyCensusError, runCensus } from './census.js';
import { MAX_CHUNK_SIZE } from '../utils/chunker.js';

export const WINDOW_DAYS = 30;
export const DEFAULT_CHUNKS = 20;
const DAY = 86_400_000;
const MAX_RECHECKS = 10;

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

/** Take `count` items at random, without replacement. */
export function draw(list, count, random = limit => crypto.randomInt(limit)) {
    const rest = list.slice();
    const picked = [];
    while (picked.length < count && rest.length > 0) {
        const index = random(rest.length);
        picked.push(rest[index]);
        rest[index] = rest[rest.length - 1];
        rest.pop();
    }
    return picked;
}

/** Run `work` over `items`, a few at a time. */
async function eachLimited(items, limit, work) {
    let cursor = 0;
    const worker = async () => {
        while (cursor < items.length) await work(items[cursor++]);
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

/** The window that draws are counted in. A new one opens when the last has run out. */
export function openWindow(db, now, windowDays = WINDOW_DAYS) {
    const current = db.getProofState('window_start');
    if (current && now.getTime() - Date.parse(current) < windowDays * DAY) return current;
    return startWindow(db, now);
}

function startWindow(db, now) {
    const start = now.toISOString();
    db.setProofState('window_start', start);
    return start;
}

/**
 * Does this chunk belong to the population of the window that began at
 * `windowStart`? It needs a fingerprint, and Telegram must still know it. A
 * fingerprint learned from a first read only counts a day later (see proofCounts).
 */
export function isCounted(row, windowStart) {
    if (!row.file_telegram_id || row.gone_at || !row.sha256) return false;
    const limit = row.origin === 'read' ? new Date(Date.parse(windowStart) - 86_400_000).toISOString() : windowStart;
    return row.fingerprinted_at <= limit;
}

/** The chunks a window can vouch for, and how many of them nobody has drawn yet. */
function windowPool(rows, windowStart) {
    const population = rows.filter(row => isCounted(row, windowStart));
    return { population: population.length, undrawn: population.filter(row => !(row.sampled_at >= windowStart)).length };
}

/** Read a chunk and say what came of it. A first mismatch is read once more, in case the download was what broke. */
async function readAndCompare(pool, chunk) {
    let last = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        let data;
        try {
            data = await pool.downloadFile(chunk.file_telegram_id, chunk.bot_id || null);
        } catch (error) {
            return { outcome: classifyCensusError(error), detail: error.message };
        }
        if (chunk.sha256) {
            if (sha256(data) === chunk.sha256) return { outcome: 'ok', bytes: data.length };
            last = { outcome: 'bad', bytes: data.length, detail: `${data.length} bytes that do not match the fingerprint` };
            continue;
        }
        // Stored before fingerprints existed: all that can be checked is the
        // size and the header, and the bytes are remembered for next time.
        if (chunk.size && data.length !== chunk.size) {
            return { outcome: 'bad', bytes: data.length, detail: `${data.length} bytes, the index says ${chunk.size}` };
        }
        if (data.length < 64 || data.subarray(0, 4).toString('latin1') !== 'WAS1') {
            return { outcome: 'bad', bytes: data.length, detail: 'does not start like a TAS chunk' };
        }
        return { outcome: 'learned', bytes: data.length, sha256: sha256(data), size: data.length };
    }
    return last;
}

/**
 * Pick what to read. A quarter of the reads (and whatever the fingerprinted
 * chunks cannot use) goes to chunks stored before fingerprints, so that the part
 * of the vault the drill can vouch for grows. The rest is drawn at random from
 * the fingerprinted chunks nobody has drawn in this window.
 */
export function chooseReads({ rows, windowStart, count, byteBudget = null, random }) {
    const alive = rows.filter(row => row.file_telegram_id && !row.gone_at && !row.ambiguous);
    const undrawn = alive.filter(row => isCounted(row, windowStart) && !(row.sampled_at >= windowStart));
    const unknown = alive.filter(row => !row.sha256);
    const reserve = unknown.length > 0 ? Math.ceil(count / 4) : 0;
    const verify = draw(undrawn, Math.max(0, count - reserve), random);
    const learn = draw(unknown, Math.min(unknown.length, count - verify.length), random);
    let reads = [
        ...verify.map(row => ({ ...row, mode: 'sample' })),
        ...learn.map(row => ({ ...row, mode: 'learn' }))
    ];
    if (byteBudget) {
        let total = 0;
        reads = reads.filter((row, index) => {
            total += row.size || MAX_CHUNK_SIZE;
            return index === 0 || total <= byteBudget;
        });
    }
    return { reads, undrawn: undrawn.length, unknown: unknown.length };
}

/**
 * @param {object} options
 * @param {import('../db/index.js').FileIndex} options.db
 * @param {{ downloadFile: Function, getFile: Function }} options.pool
 * @param {number} [options.chunks]       chunks to read back; 0 skips the biopsy
 * @param {number|null} [options.bytes]   stop reading at about this many bytes
 * @param {boolean} [options.census]      ask Telegram about every chunk too
 * @param {(() => Promise<object>)|null} [options.fromZero] rebuilds the vault from nothing, see recover.js
 * @param {(progress: object) => void} [options.onProgress]
 */
export async function runDrill({
    db,
    pool,
    chunks: count = DEFAULT_CHUNKS,
    bytes: byteBudget = null,
    census: withCensus = false,
    fromZero = null,
    windowDays = WINDOW_DAYS,
    readers = 3,
    now = new Date(),
    random = undefined,
    signal,
    onProgress
}) {
    const startedAt = now.toISOString();
    const clock = performance.now();
    // Every time written to the ledger follows the clock `now` starts, so a run made "on a later day"
    // (or tested that way) stays consistent with the window it opened.
    const stamp = () => new Date(now.getTime() + (performance.now() - clock)).toISOString();
    db.pruneProofRows();
    db.registerChunks(startedAt);
    let windowStart = openWindow(db, now, windowDays);
    const result = {
        startedAt,
        windowStart,
        windowDays,
        biopsy: null,
        census: null,
        zero: null,
        problemChunks: []
    };

    // ---- biopsy ----
    let bytesRead = 0;
    const allRows = db.listProofChunks();
    result.ambiguousChunks = allRows.filter(row => row.ambiguous).length;
    if (count > 0) {
        const rows = allRows.filter(row => !row.ambiguous);
        // Small vaults run out of chunks to draw long before the window ends: every chunk has been read
        // back once. The next drill then starts over, with whatever has a fingerprint by now, instead of
        // waiting for a month to pass.
        if (windowPool(rows, windowStart).undrawn === 0 && windowPool(rows, startedAt).population > 0) {
            windowStart = startWindow(db, now);
            result.windowStart = windowStart;
        }
        const { reads, undrawn, unknown } = chooseReads({ rows, windowStart, count, byteBudget, random });
        // Chunks that failed before are read again every time, so a repair shows.
        const again = rows.filter(row => (row.last_problem_at || row.gone_at) && !row.ambiguous && row.file_telegram_id
            && !reads.some(read => read.bot === row.bot && read.message_id === row.message_id))
            .slice(0, MAX_RECHECKS)
            .map(row => ({ ...row, mode: 'recheck' }));
        const biopsy = { asked: reads.length, verified: 0, learned: 0, failed: 0, gone: 0, unreadable: 0, rechecked: again.length, repaired: 0, undrawn, unknown };
        const at = stamp();
        let done = 0;
        await eachLimited([...reads, ...again], readers, async chunk => {
            if (signal?.aborted) return;
            const { outcome, detail, bytes: size, sha256: learned } = await readAndCompare(pool, chunk);
            const sampled = chunk.mode === 'sample';
            bytesRead += size || 0;
            if (outcome === 'ok') {
                db.markChunkVerified(chunk.bot, chunk.message_id, at, { sampled });
                if (chunk.mode === 'recheck') biopsy.repaired++;
                else biopsy.verified++;
            } else if (outcome === 'learned') {
                db.recordFingerprint({ bot: chunk.bot, messageId: chunk.message_id, sha256: learned, size, origin: 'read' }, at);
                biopsy.learned++;
            } else if (outcome === 'unreachable') {
                biopsy.unreadable++;
            } else {
                if (outcome === 'missing') {
                    db.markChunkSeen(chunk.bot, chunk.message_id, at, false);
                    biopsy.gone++;
                } else {
                    biopsy.failed++;
                }
                db.markChunkProblem(chunk.bot, chunk.message_id,
                    outcome === 'missing' ? 'Telegram no longer has it' : detail, at, { sampled });
            }
            onProgress?.({ phase: 'biopsy', done: ++done, total: reads.length + again.length, bytes: bytesRead });
        });
        result.biopsy = { ...biopsy, bytes: bytesRead };
    }

    // ---- census ----
    if (withCensus) {
        const rows = db.listProofChunks().filter(row => !row.ambiguous);
        const found = await runCensus({
            pool,
            chunks: rows,
            signal,
            onProgress: progress => onProgress?.({ phase: 'census', ...progress })
        });
        const at = stamp();
        db.db.transaction(() => {
            rows.forEach((row, index) => {
                if (found.states[index] === 'alive') db.markChunkSeen(row.bot, row.message_id, at, true);
                else if (found.states[index] === 'missing') db.markChunkSeen(row.bot, row.message_id, at, false);
            });
        })();
        result.census = { checked: rows.length, alive: found.alive, missing: found.missing, unreachable: found.unreachable };
    }

    // ---- from zero ----
    if (fromZero) {
        onProgress?.({ phase: 'zero' });
        try {
            result.zero = await fromZero();
        } catch (error) {
            result.zero = { error: error.message, code: error.code || null };
        }
    }

    // ---- what it adds up to ----
    const counts = db.proofCounts(windowStart);
    result.coverage = { fingerprinted: counts.fingerprinted, total: counts.total };
    result.proof = {
        population: counts.population,
        probed: counts.probed,
        failed: counts.failed,
        bound: upperBound({ population: counts.population, probed: counts.probed, failed: counts.failed })
    };
    result.goneChunks = counts.gone;

    // Every chunk still known to be in trouble, whether this run found it or an earlier one did:
    // the drill keeps failing until it is repaired. Names of their files are for this screen only
    // and never go to Telegram.
    result.problemChunks = db.listProblemChunks().map(chunk => ({
        bot: chunk.bot, message_id: chunk.message_id, problem: chunk.gone_at ? 'gone' : 'changed'
    }));
    const names = new Set();
    for (const chunk of result.problemChunks.slice(0, 50)) {
        for (const file of db.filesUsingChunk(chunk.bot, chunk.message_id)) names.add(file.filename);
    }
    result.files = [...names].sort().slice(0, 20);
    result.problems = result.problemChunks.length + (result.zero?.error ? 1 : 0);
    result.seconds = (performance.now() - clock) / 1000;
    result.bytes = bytesRead;

    db.addAudit({
        startedAt,
        kind: 'drill',
        population: counts.population,
        probes: result.biopsy?.asked || 0,
        checked: (result.biopsy?.verified || 0) + (result.biopsy?.learned || 0),
        problems: result.problems,
        bytes: bytesRead,
        seconds: result.seconds,
        detail: {
            parts: ['biopsy', ...(withCensus ? ['census'] : []), ...(fromZero ? ['zero'] : [])].filter(part => part !== 'biopsy' || count > 0),
            windowStart,
            probed: counts.probed,
            failed: counts.failed,
            bound: result.proof.bound,
            coverage: result.coverage,
            census: result.census,
            zero: result.zero && (result.zero.error ? { error: result.zero.error } : {
                files: result.zero.files, stale: result.zero.notInRecovery.length, opened: Boolean(result.zero.opened)
            })
        }
    });
    return result;
}

/** Calendar days, oldest first, each clean, with a problem, or without a drill. */
export function proofStrip(audits, { days = 30, now = new Date() } = {}) {
    const key = date => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    const byDay = new Map();
    for (const audit of audits) {
        const day = key(new Date(audit.started_at));
        byDay.set(day, (byDay.get(day) === 'problem' || audit.problems > 0) ? 'problem' : 'clean');
    }
    return Array.from({ length: days }, (_, index) => {
        const date = new Date(now.getTime() - (days - 1 - index) * DAY);
        return byDay.get(key(date)) || 'none';
    });
}

/** What the home screen and `tas doctor` say about the proof so far. */
export function proofSummary(db, { now = new Date(), windowDays = WINDOW_DAYS } = {}) {
    const windowStart = db.getProofState('window_start');
    const latest = db.listAudits({ limit: 1 })[0] || null;
    if (!windowStart || !latest) return { drilled: false, standing: 0 };
    const counts = db.proofCounts(windowStart);
    const expired = now.getTime() - Date.parse(windowStart) >= windowDays * DAY;
    return {
        drilled: true,
        latest,
        counts,
        standing: db.listProblemChunks().length,
        windowStart,
        expired,
        bound: expired ? null : upperBound({ population: counts.population, probed: counts.probed, failed: counts.failed })
    };
}
