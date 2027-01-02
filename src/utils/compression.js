/**
 * Compression utilities - gzip with smart bypass for already-compressed formats
 */

import fs from 'fs';
import zlib from 'zlib';
import { promisify } from 'util';
import path from 'path';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
import { PassThrough } from 'stream';

// File extensions that are already compressed (skip compression for these)
const SKIP_COMPRESSION = new Set([
    // Images
    '.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.heic', '.heif',
    // Video
    '.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v',
    // Audio
    '.mp3', '.aac', '.m4a', '.ogg', '.opus', '.flac', '.wma',
    // Archives
    '.zip', '.rar', '.7z', '.gz', '.bz2', '.xz', '.tar.gz', '.tgz',
    // Documents (already compressed internally)
    '.pdf', '.docx', '.xlsx', '.pptx', '.epub',
    // Other
    '.dmg', '.iso', '.apk', '.ipa'
]);

// A file this small is just compressed: there is little to gain and nothing to wait for.
const SNIFF_MIN_SIZE = 256 * 1024;
const SNIFF_WINDOW = 64 * 1024;

/**
 * Would gzip be wasted on this file? The extension list catches the formats
 * everybody knows; this catches the rest (disk images of compressed data,
 * encrypted blobs, anything with an extension nobody listed). It compresses a
 * few slices spread over the file at the fastest level. Gzip at the normal
 * level runs at about 40 MB/s on data that does not shrink, which is minutes
 * of waiting for a big file before its first byte is sent; the sniff takes
 * milliseconds. One slice that shrinks is enough to keep compressing.
 */
export async function looksIncompressible(filePath, size) {
    if (size < SNIFF_MIN_SIZE) return false;
    const windows = size >= 4 * 1024 * 1024 ? 8 : 3;
    const handle = await fs.promises.open(filePath, 'r');
    try {
        const buffer = Buffer.alloc(SNIFF_WINDOW);
        for (let index = 0; index < windows; index++) {
            const offset = Math.floor((size - SNIFF_WINDOW) * index / (windows - 1));
            const { bytesRead } = await handle.read(buffer, 0, SNIFF_WINDOW, offset);
            if (bytesRead === 0) continue;
            const sample = buffer.subarray(0, bytesRead);
            if (zlib.deflateRawSync(sample, { level: 1 }).length < sample.length * 0.97) return false;
        }
        return true;
    } finally {
        await handle.close();
    }
}

export class Compressor {
    /**
     * Check if a file should skip compression
     */
    shouldSkip(filename) {
        const ext = path.extname(filename).toLowerCase();
        return SKIP_COMPRESSION.has(ext);
    }

    /**
     * Compress data using gzip
     * Returns: { data: Buffer, compressed: boolean }
     */
    async compress(data, filename = '') {
        // Skip if already compressed format
        if (this.shouldSkip(filename)) {
            return {
                data: data,
                compressed: false
            };
        }

        try {
            const compressed = await gzip(data, { level: 6 });

            // Only use compression if it actually reduces size
            if (compressed.length < data.length) {
                return {
                    data: compressed,
                    compressed: true
                };
            }

            return {
                data: data,
                compressed: false
            };
        } catch (err) {
            // If compression fails, return original
            return {
                data: data,
                compressed: false
            };
        }
    }

    /**
     * Get a compression transform stream
     * Returns: { stream: Transform, compressed: boolean }
     */
    getCompressStream(filename = '', { incompressible = false } = {}) {
        if (incompressible || this.shouldSkip(filename)) {
            return {
                stream: new PassThrough(),
                compressed: false
            };
        }

        return {
            stream: zlib.createGzip({ level: 6 }),
            compressed: true
        };
    }

    /**
     * Decompress gzip data
     */
    async decompress(data, wasCompressed) {
        if (!wasCompressed) {
            return data;
        }

        return await gunzip(data);
    }

    /**
     * Get a decompression transform stream
     */
    getDecompressStream(wasCompressed) {
        if (!wasCompressed) {
            return new PassThrough();
        }

        return zlib.createGunzip();
    }
}
