/**
 * Send staged chunks to their storage, several at a time.
 *
 * `tas push` and `tas resume` share this, so a fresh upload and a continued one go equally fast.
 *
 * Every storage gets its own crew of workers (as many as it is good for, see utils/parallel.js)
 * and each crew takes its chunks in order. So a slow storage never holds back a quick one, and a
 * chunk is never sent twice. A chunk counts once `done` has written it down, which is why an
 * interrupted upload can continue from any set of finished chunks.
 *
 * The first failure stops new chunks from starting. Chunks already on the way finish and are
 * written down, so nothing that reached the storage is lost track of.
 */

import { hashFile } from '../crypto/encryption.js';

function stopped() {
    const error = new Error('Sync stopped');
    error.name = 'AbortError';
    return error;
}

/**
 * @param {Array<{index:number, path:string, size:number}>} options.chunks  what is still to send
 * @param {object}   options.pool        TelegramPool (or anything with selectBotId and sendFile)
 * @param {string}   options.routingKey  the file's hash, which picks the storage for each chunk
 * @param {function} options.caption     (index) => the caption Telegram shows
 * @param {number}   [options.limitRate] a speed limit, which is meant for the whole upload: one chunk at a time
 * @param {object}   [options.signal]    AbortSignal
 * @param {function} [options.started]   (chunk) => void, when a chunk begins
 * @param {function} options.done        ({ chunk, result, fingerprint }) => void, writes it down
 * @returns {Promise<{peak: number}>}    the most chunks that were on the way at the same moment
 */
export async function sendChunks({ chunks, pool, routingKey, caption, limitRate = null, signal, started, done }) {
    // A pool that cannot say how much it tolerates (or a speed limit) gets the old way: in order, one by one.
    const limits = typeof pool.uploadParallel === 'function' && !limitRate ? botId => pool.uploadParallel(botId) : null;

    const crews = new Map();
    for (const chunk of [...chunks].sort((a, b) => a.index - b.index)) {
        const botId = pool.selectBotId(routingKey, chunk.index);
        const crew = limits ? botId : 'all';
        if (!crews.has(crew)) crews.set(crew, { botId, queue: [] });
        crews.get(crew).queue.push({ ...chunk, botId });
    }

    let failure = null;
    let running = 0;
    let peak = 0;
    const work = async queue => {
        while (!failure) {
            const chunk = queue.shift();
            if (!chunk) return;
            running++;
            peak = Math.max(peak, running);
            try {
                if (signal?.aborted) throw stopped();
                started?.(chunk);
                // What these exact bytes hash to. `tas drill` compares the stored copy with it later.
                const fingerprint = await hashFile(chunk.path, { signal });
                const result = await pool.sendFile(chunk.path, caption(chunk.index), {
                    ...(limitRate ? { limitRate } : {}),
                    botId: chunk.botId,
                    routingKey,
                    chunkIndex: chunk.index
                });
                done({ chunk, result, fingerprint });
            } catch (error) {
                failure ??= error;
                return;
            } finally {
                running--;
            }
        }
    };

    await Promise.all([...crews.values()].flatMap(({ botId, queue }) => {
        const crewSize = limits ? Math.min(limits(botId), queue.length) : 1;
        return Array.from({ length: crewSize }, () => work(queue));
    }));
    if (failure) throw failure;
    return { peak };
}
