/**
 * Doing several things at once without overdoing it.
 *
 * One connection to Telegram or a drive is often slow on its own (far away, or the server gives
 * each request only a slice of the bandwidth), while the line as a whole has room. So chunks
 * travel a few at a time. How many is a matter of what each kind of storage tolerates: Telegram
 * also wants sends to START at least a second apart, which the client keeps on its own.
 */

/** Chunks on the way at the same moment, for each kind of storage. */
const UPLOADS_AT_ONCE = { telegram: 3, gdrive: 3, onedrive: 2, dropbox: 2, s3: 4, folder: 1 };
const DOWNLOADS_AT_ONCE = { telegram: 4, gdrive: 4, onedrive: 3, dropbox: 3, s3: 6, folder: 2 };

export const MAX_PARALLEL = 16;

/**
 * `--parallel 4` or TAS_PARALLEL=4: a whole number from 1 to 16, or null when nothing was asked.
 * 1 is the old way, one chunk at a time.
 */
export function parseParallel(value, name = '--parallel') {
    if (value === undefined || value === null || value === '') return null;
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1 || number > MAX_PARALLEL) {
        throw new Error(`${name} takes a whole number from 1 to ${MAX_PARALLEL}, not "${value}"`);
    }
    return number;
}

/** How many chunks one storage may have on the way. `asked` (from --parallel) overrides the default. */
export function parallelFor(direction, bot, asked = null) {
    if (asked) return asked;
    const type = !bot?.type || bot.type === 'telegram' ? 'telegram' : bot.type;
    return (direction === 'upload' ? UPLOADS_AT_ONCE : DOWNLOADS_AT_ONCE)[type] || 1;
}

/** At most `limit` tasks at a time, first come first served. The limit can be lowered while it runs. */
export class Semaphore {
    constructor(limit = 1) {
        this.limit = Math.max(1, limit);
        this.active = 0;
        this.waiting = [];
    }

    async run(task) {
        await this.acquire();
        try {
            return await task();
        } finally {
            this.release();
        }
    }

    acquire() {
        if (this.active < this.limit) {
            this.active++;
            return Promise.resolve();
        }
        return new Promise(resolve => this.waiting.push(resolve));
    }

    release() {
        this.active--;
        this.wake();
    }

    setLimit(limit) {
        this.limit = Math.max(1, limit);
        this.wake();
    }

    wake() {
        while (this.active < this.limit && this.waiting.length > 0) {
            this.active++;
            this.waiting.shift()();
        }
    }
}
