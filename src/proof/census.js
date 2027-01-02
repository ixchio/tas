/**
 * Ask Telegram whether it still knows every chunk. No bytes move: one small
 * getFile call per chunk, a few at a time. It cannot see a damaged chunk, but a
 * chunk Telegram has forgotten is the loss a sample is least likely to find.
 */

import { httpStatus } from '../telegram/network.js';

/** Telegram answering 400 or 404 means it does not have the file. Anything else is not an answer. */
export function classifyCensusError(error) {
    const status = httpStatus(error);
    return status === 400 || status === 404 ? 'missing' : 'unreachable';
}

/**
 * @param {object} options
 * @param {{ getFile(fileId: string, botId: string|null): Promise<unknown> }} options.pool
 * @param {Array<{ file_telegram_id: string|null, bot_id: string|null }>} options.chunks
 * @param {number} [options.concurrency]
 * @param {(progress: object) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ states: Array<'alive'|'missing'|'unreachable'|null>, alive: number, missing: number, unreachable: number }>}
 */
export async function runCensus({ pool, chunks, concurrency = 8, onProgress, signal }) {
    const states = new Array(chunks.length).fill(null);
    const counts = { alive: 0, missing: 0, unreachable: 0 };
    let cursor = 0;
    let finished = 0;

    const look = async chunk => {
        if (!chunk.file_telegram_id) return 'missing';
        try {
            await pool.getFile(chunk.file_telegram_id, chunk.bot_id || null);
            return 'alive';
        } catch (error) {
            return classifyCensusError(error);
        }
    };

    const worker = async () => {
        while (!signal?.aborted) {
            const index = cursor++;
            if (index >= chunks.length) return;
            const state = await look(chunks[index]);
            states[index] = state;
            counts[state]++;
            finished++;
            onProgress?.({ done: finished, total: chunks.length, ...counts });
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, chunks.length)) }, worker));

    // Telegram sometimes calls a file it has "temporarily unavailable". Ask
    // again, one at a time, before calling anything missing.
    for (let index = 0; index < chunks.length && !signal?.aborted; index++) {
        if (states[index] !== 'missing' || !chunks[index].file_telegram_id) continue;
        const again = await look(chunks[index]);
        if (again !== 'missing') {
            counts.missing--;
            counts[again]++;
            states[index] = again;
        }
    }
    return { states, ...counts };
}
