/**
 * Shared download pipeline — Telegram → Decrypt → Decompress
 *
 * Eliminates the triplicated download-stream pattern across
 * index.js, share/server.js, and fuse/mount.js.
 */

import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { parseHeader, HEADER_SIZE } from './chunker.js';
import { createChunkReader } from './prefetch.js';

/**
 * Create the download pipeline streams for a file stored in Telegram.
 *
 * Chunks are fetched a few at a time, ahead of the decryption, and handed over in order. How
 * many at once depends on the storage (see utils/parallel.js); a client that cannot say gets one.
 *
 * @param {object} options
 * @param {object} options.client     – TelegramPool (or compatible single client)
 * @param {Array}  options.chunks     – Chunk records with { chunk_index, file_telegram_id, bot_id, size }
 * @param {object} options.encryptor  – Encryptor instance
 * @param {object} options.compressor – Compressor instance
 * @param {function} [options.onChunkDownloaded] – Optional callback({ chunkIndex, totalChunks, bytesDownloaded, totalBytes })
 * @param {function} [options.onChunkData] – Optional callback({ chunk, data }) with each chunk's exact downloaded bytes
 * @returns {Promise<{ readable: Readable, header: object, peak: function }>}
 *   readable: a stream of decrypted (and decompressed) file content
 *   header: parsed WAS1 header from the first chunk
 *   peak: () => the most chunks that were on the way at the same moment
 */
export async function createDownloadPipeline({ client, chunks, encryptor, compressor, onChunkDownloaded, onChunkData }) {
    if (chunks.length === 0) throw new Error('No chunks found');

    // Sort by chunk_index
    const sortedChunks = [...chunks].sort((a, b) => a.chunk_index - b.chunk_index);

    const limitFor = chunk => (typeof client.downloadParallel === 'function' ? client.downloadParallel(chunk.bot_id || null) : 1);
    const storages = new Map(sortedChunks.map(chunk => [chunk.bot_id || '', limitFor(chunk)]));
    const reader = createChunkReader({
        chunks: sortedChunks,
        fetch: chunk => client.downloadFile(chunk.file_telegram_id, chunk.bot_id || null),
        limitFor,
        // Everything that can be on the way, and as much again waiting for the reader.
        maxHeld: 2 * [...storages.values()].reduce((sum, limit) => sum + limit, 0)
    });

    // The first chunk tells how the rest is packed; the next ones are already coming.
    let firstChunkData;
    let header;
    try {
        firstChunkData = await reader.next();
        header = parseHeader(firstChunkData);
    } catch (error) {
        reader.stop();
        throw error;
    }

    const decryptStream = encryptor.getDecryptStream();
    const decompressStream = compressor.getDecompressStream(header.compressed);

    const totalBytes = sortedChunks.reduce((acc, c) => acc + (c.size || 0), 0);
    let bytesDownloaded = 0;
    let currentIndex = 0;
    let preloadedFirst = firstChunkData;

    const telegramStream = new Readable({
        async read() {
            try {
                if (currentIndex >= sortedChunks.length) {
                    this.push(null);
                    return;
                }

                let data;
                if (currentIndex === 0 && preloadedFirst) {
                    data = preloadedFirst;
                    preloadedFirst = null;
                } else {
                    data = await reader.next();
                }

                bytesDownloaded += data.length;
                onChunkData?.({ chunk: sortedChunks[currentIndex], data });
                onChunkDownloaded?.({
                    chunkIndex: currentIndex,
                    totalChunks: sortedChunks.length,
                    bytesDownloaded,
                    totalBytes
                });

                // Strip the WAS1 header before pushing into the decrypt pipeline
                this.push(data.subarray(HEADER_SIZE));
                currentIndex++;
            } catch (err) {
                this.destroy(err);
            }
        },
        destroy(error, callback) {
            // Stopped early or failed: no more chunks should start.
            reader.stop();
            callback(error);
        }
    });

    // Wire the internal pipeline: telegram → decrypt → decompress
    // We use a PassThrough as the readable end so callers can pipe/pipeline it freely.
    const { PassThrough } = await import('stream');
    const output = new PassThrough();

    // Run the internal pipeline in the background; errors propagate through the output stream.
    pipeline(telegramStream, decryptStream, decompressStream, output).catch((err) => {
        if (!output.destroyed) output.destroy(err);
    });

    return { readable: output, header, peak: () => reader.peak() };
}
