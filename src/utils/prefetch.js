/**
 * Fetch a file's chunks ahead of whoever reads them.
 *
 * The reader asks for chunks one after another, in order. Meanwhile the next ones are already on
 * the way, a few at once, so that waiting for the network no longer happens chunk by chunk.
 *
 * - Chunks are BEGUN in order. Each storage has its own limit of fetches on the way (`limitFor`),
 *   so one storage that is slow does not stop a quick one, and nobody opens more connections to
 *   a service than it likes.
 * - What has been begun but not yet taken by the reader is held in memory. It is capped by
 *   `maxHeld` chunks and by `budgetBytes`, so a big file never means a big memory bill. One
 *   chunk is always allowed, however large.
 * - A chunk that fails is reported to the reader when it gets to that chunk, not before, so the
 *   chunks in front of it still arrive. Fetches that are already running are left to finish and
 *   their result is dropped; `stop()` keeps new ones from starting.
 */

const MIB = 1024 * 1024;

export function createChunkReader({ chunks, fetch, limitFor = () => 1, maxHeld = 8, budgetBytes = 128 * MIB, fallbackSize = 19 * MIB }) {
    const slots = new Map();   // chunk number -> promise of its bytes
    const active = new Map();  // storage -> fetches on the way
    let nextBegin = 0;         // the next chunk to begin
    let nextTake = 0;          // the next chunk the reader will be handed
    let heldBytes = 0;         // begun, not yet handed over, by the size the index has for them
    let peak = 0;              // the most fetches that were on the way together
    let stopped = false;

    const sizeOf = chunk => (chunk.size > 0 ? chunk.size : fallbackSize);
    const storageOf = chunk => chunk.bot_id || '';

    function begin(number) {
        const chunk = chunks[number];
        const storage = storageOf(chunk);
        active.set(storage, (active.get(storage) || 0) + 1);
        peak = Math.max(peak, [...active.values()].reduce((sum, amount) => sum + amount, 0));
        heldBytes += sizeOf(chunk);
        const promise = (async () => fetch(chunk))();
        slots.set(number, promise);
        // Whether it worked or not, this storage has room again. Handling the failure here keeps an
        // unclaimed rejection from being reported as a crash; the reader still sees the error.
        const finished = () => {
            active.set(storage, active.get(storage) - 1);
            pump();
        };
        promise.then(finished, finished);
    }

    function pump() {
        while (!stopped && nextBegin < chunks.length) {
            const chunk = chunks[nextBegin];
            if ((active.get(storageOf(chunk)) || 0) >= Math.max(1, limitFor(chunk))) return;
            const held = nextBegin - nextTake;
            if (held >= maxHeld) return;
            if (held > 0 && heldBytes + sizeOf(chunk) > budgetBytes) return;
            begin(nextBegin++);
        }
    }

    return {
        /** The next chunk's bytes, or null when they have all been handed over. Rejects when that chunk failed. */
        async next() {
            if (nextTake >= chunks.length) return null;
            pump();
            const number = nextTake;
            if (!slots.has(number)) throw new Error('The download was stopped');
            const data = await slots.get(number);
            slots.delete(number);
            heldBytes -= sizeOf(chunks[number]);
            nextTake++;
            pump();
            return data;
        },
        /** No new fetches start (the reader is done, or gave up). */
        stop() {
            stopped = true;
        },
        /** The most chunks that were being fetched at the same moment. */
        peak: () => peak
    };
}
