/**
 * Main processing module
 * Orchestrates the upload/download pipeline
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { Encryptor, hashFile } from './crypto/encryption.js';
import { Compressor, looksIncompressible } from './utils/compression.js';
import { createHeader, HEADER_SIZE, MAX_CHUNK_SIZE, effectiveChunkSize } from './utils/chunker.js';
import { TelegramPool } from './telegram/pool.js';
import { FileIndex } from './db/index.js';
import { normalizeLogicalPath } from './utils/logical-path.js';
import { backupRemoteManifest } from './manifest.js';
import { getChunkReadabilityError } from './utils/chunk-readability.js';
import { keepsHistory } from './utils/history.js';
import { sendChunks } from './uploads/send-chunks.js';

// The hosted Bot API can upload 50 MB but getFile downloads only up to 20 MB.
// A 19 MiB encrypted payload plus the 64-byte TAS header is round-trip safe.
export const TELEGRAM_CHUNK_SIZE = MAX_CHUNK_SIZE;

export function createPublicChunkHeader(chunkIndex, totalChunks, flags) {
    return createHeader('', 0, chunkIndex, totalChunks, flags);
}

export function createChunkCaption(uploadId, chunkIndex, totalChunks) {
    return `tas:c1:${uploadId}:${chunkIndex + 1}/${totalChunks}`;
}

/**
 * Process and upload a file to Telegram
 */
export async function processFile(filePath, options) {
    const {
        password,
        dataDir,
        customName,
        config,
        onProgress,
        onByteProgress,
        limitRate,
        telegramPool,
        replaceExisting = false,
        updateManifest = true,
        parallel = null,
        signal
    } = options;

    onProgress?.('Reading file...');

    // Read file initially just to get size
    const filename = normalizeLogicalPath(customName || path.basename(filePath));
    const stats = fs.statSync(filePath);
    const originalSize = stats.size;

    // Calculate hash
    onProgress?.('Calculating hash...');
    const hash = await hashFile(filePath, { signal });

    // Logical paths are exact. Identical bytes may legitimately exist under
    // different paths, so content hash is indexed but no longer globally unique.
    const db = new FileIndex(path.join(dataDir, 'index.db'));
    db.init();

    const existingFile = db.findByExactName(filename);
    if (existingFile && existingFile.hash === hash) {
        db.close();
        throw new Error('This logical path already contains the same file. If `tas drill` says it cannot be read, remove the entry with `tas rm --hard <file>` and push it again');
    }
    if (existingFile && !replaceExisting) {
        db.close();
        throw new Error(`A different file already exists at "${filename}"`);
    }
    const pendingUpload = db.getPendingByExactName(filename);
    if (pendingUpload) {
        db.close();
        throw new Error(
            `An interrupted upload already owns "${filename}"; run \`tas resume\` or restart \`tas sync start\``
        );
    }
    const existingChunks = existingFile ? db.getChunks(existingFile.id) : [];

    // Prepare processing components
    const compressor = new Compressor();
    // Formats nobody listed can still be data that does not shrink.
    const incompressible = !compressor.shouldSkip(filename) && await looksIncompressible(filePath, originalSize);
    const { stream: compressStream, compressed } = compressor.getCompressStream(filename, { incompressible });
    const flags = compressed ? 1 : 0;

    const encryptor = new Encryptor(password);
    const encryptStream = encryptor.getEncryptStream();

    const tempRoot = process.env.TAS_TMP_DIR || path.join(dataDir, 'tmp');
    fs.mkdirSync(tempRoot, { recursive: true });
    const uploadDir = fs.mkdtempSync(path.join(tempRoot, `${hash.substring(0, 12)}-`));

    // First stream the exact encrypted chunks to disk. This makes upload
    // resumption real: once network transfer starts, every remaining chunk is
    // already durable locally and every completed Telegram ID is in SQLite.
    const { Writable } = await import('stream');
    const chunkSize = effectiveChunkSize(config?.bots);
    let pending = [];
    let pendingLength = 0;
    let totalStoredSize = 0;
    const stagedChunks = [];

    const stageChunk = (payload) => {
        const index = stagedChunks.length;
        const chunkPath = path.join(uploadDir, `chunk-${String(index).padStart(6, '0')}.tas`);
        const header = createPublicChunkHeader(index, 0, flags);
        fs.writeFileSync(chunkPath, Buffer.concat([header, payload]), { mode: 0o600 });
        totalStoredSize += payload.length;
        stagedChunks.push({ index, path: chunkPath, size: header.length + payload.length });
    };

    const chunkingStream = new Writable({
        write(chunk, encoding, callback) {
            try {
                // Collect pieces and join once per chunk: joining on every write is
                // quadratic, which a 512 MiB chunk would make very slow.
                pending.push(chunk);
                pendingLength += chunk.length;
                while (pendingLength >= chunkSize) {
                    const joined = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLength);
                    stageChunk(joined.subarray(0, chunkSize));
                    const rest = joined.subarray(chunkSize);
                    pending = rest.length ? [rest] : [];
                    pendingLength = rest.length;
                }
                callback();
            } catch (error) {
                callback(error);
            }
        },
        final(callback) {
            try {
                if (pendingLength > 0 || stagedChunks.length === 0) stageChunk(Buffer.concat(pending, pendingLength));
                callback();
            } catch (error) {
                callback(error);
            }
        }
    });

    onProgress?.('Compressing and encrypting to resumable chunks...');
    try {
        await pipeline(
            fs.createReadStream(filePath),
            compressStream,
            encryptStream,
            chunkingStream,
            ...(signal ? [{ signal }] : [])
        );
    } catch (error) {
        try { fs.rmSync(uploadDir, { recursive: true, force: true }); } catch { }
        db.close();
        throw new Error(`Local processing failed before upload: ${error.message}`);
    }

    const totalChunks = stagedChunks.length;
    if (totalChunks > 0xffff) {
        try { fs.rmSync(uploadDir, { recursive: true, force: true }); } catch { }
        db.close();
        throw new Error(`File requires ${totalChunks} chunks, above the WAS1 limit of 65,535`);
    }
    for (const staged of stagedChunks) {
        const fd = fs.openSync(staged.path, 'r+');
        try {
            fs.writeSync(fd, createPublicChunkHeader(staged.index, totalChunks, flags), 0, HEADER_SIZE, 0);
        } finally {
            fs.closeSync(fd);
        }
    }

    let pendingId;
    try {
        pendingId = db.addPendingUpload({
            filename,
            filePath,
            hash,
            originalSize,
            storedSize: totalStoredSize,
            compressed,
            totalChunks,
            uploadedChunks: 0,
            tempDir: uploadDir
        });
        for (const staged of stagedChunks) db.addPendingChunk(pendingId, staged.index, staged.path, staged.size);
    } catch (error) {
        try { fs.rmSync(uploadDir, { recursive: true, force: true }); } catch { }
        db.close();
        throw new Error(`Could not persist resumable upload state: ${error.message}`);
    }

    onProgress?.('Connecting to Telegram...');
    let client = telegramPool;
    let uploadedBytes = 0;
    let sentChunks = 0;
    let peakAtOnce = 1;
    const totalBytes = stagedChunks.reduce((sum, chunk) => sum + chunk.size, 0);
    try {
        if (!client) {
            client = new TelegramPool(dataDir, config.bots, { parallel });
            await client.initialize({ includeDisabled: false });
        }
        // Several chunks travel at once (a single connection is often slower than the line).
        // Each one is written down as soon as it arrives, so a stop at any moment can be resumed.
        ({ peak: peakAtOnce } = await sendChunks({
            chunks: stagedChunks,
            pool: client,
            routingKey: hash,
            caption: index => createChunkCaption(pendingId, index, totalChunks),
            limitRate,
            signal,
            started: staged => onProgress?.(`Uploading chunk ${staged.index + 1}/${totalChunks}...`),
            done({ chunk: staged, result, fingerprint }) {
                db.markChunkUploaded(
                    pendingId,
                    staged.index,
                    String(result.messageId),
                    result.fileId,
                    result.botId,
                    fingerprint
                );
                uploadedBytes += staged.size;
                sentChunks++;
                onByteProgress?.({ uploaded: uploadedBytes, total: totalBytes, chunk: sentChunks, totalChunks });
                fs.unlinkSync(staged.path);
            }
        }));
    } catch (error) {
        db.close();
        throw new Error(`${error.message} (upload paused — run \`tas resume\` to continue)`);
    }

    const uploadedChunks = db.getPendingChunks(pendingId);
    let fileId;
    try {
        db.db.transaction(() => {
            fileId = db.addFile({ filename, hash, originalSize, storedSize: totalStoredSize, chunks: totalChunks, compressed });
            for (const chunk of uploadedChunks) {
                db.addChunk(
                    fileId,
                    chunk.chunk_index,
                    chunk.message_id,
                    chunk.size,
                    chunk.file_telegram_id,
                    chunk.bot_id || null
                );
                if (chunk.sha256) {
                    db.recordFingerprint({
                        bot: chunk.bot_id || 'primary',
                        messageId: chunk.message_id,
                        sha256: chunk.sha256,
                        size: chunk.size,
                        origin: 'upload'
                    });
                }
            }
            if (existingFile) db.supersedeFile(existingFile.id, fileId, { keepHistory: keepsHistory(config) });
            db.deletePendingUpload(pendingId);
        })();
    } catch (error) {
        db.close();
        throw new Error(`Upload reached Telegram but local finalization failed: ${error.message} (run \`tas resume\`)`);
    }

    // Empty while history is on, because the old version still uses its chunks.
    const supersededChunks = db.unreferencedChunks(existingChunks);
    db.close();

    let manifestWarning = null;
    if (updateManifest) {
        onProgress?.('Publishing encrypted recovery manifest...');
        try {
            await backupRemoteManifest({ dataDir, password, config, telegramPool: client });
            for (const chunk of supersededChunks) {
                try { await client.deleteMessage(chunk.message_id, chunk.bot_id || null); } catch { }
            }
        } catch (error) {
            manifestWarning = error.message;
        }
    }

    // Clean up this upload's private staging directory.
    try {
        fs.rmdirSync(uploadDir);
        if (fs.readdirSync(tempRoot).length === 0) fs.rmdirSync(tempRoot);
    } catch { }

    return {
        filename,
        hash,
        originalSize,
        storedSize: totalStoredSize,
        chunks: totalChunks,
        compressed,
        manifestWarning,
        supersededChunks,
        parallel: peakAtOnce
    };
}

/** A file that came back whole vouches for each of its chunks. Bookkeeping, so it never fails a download. */
function rememberFingerprints(dataDir, fingerprints) {
    if (fingerprints.length === 0) return;
    try {
        const db = new FileIndex(path.join(dataDir, 'index.db'));
        db.init();
        try { db.recordFingerprints(fingerprints); } finally { db.close(); }
    } catch { }
}

/**
 * Retrieve a file from Telegram
 */
export async function retrieveFile(fileRecord, options) {
    const { password, dataDir, outputPath, config, onProgress, onByteProgress, telegramPool, parallel = null } = options;

    onProgress?.('Connecting to Telegram...');

    // Get chunk info
    const db = new FileIndex(path.join(dataDir, 'index.db'));
    db.init();

    const chunks = db.getRecordChunks(fileRecord);
    db.close();

    // Connect to Telegram
    const client = telegramPool || new TelegramPool(dataDir, config.bots, { parallel });
    const readError = getChunkReadabilityError(
        fileRecord.filename,
        chunks,
        botId => typeof client.usesCustomApi === 'function' && client.usesCustomApi(botId),
        fileRecord.chunks
    );
    if (readError) throw new Error(readError);

    const encryptor = new Encryptor(password);
    const compressor = new Compressor();

    const { createDownloadPipeline } = await import('./utils/download-stream.js');

    // Every chunk that comes back is fingerprinted, but only remembered once
    // the whole file has matched its hash.
    const seen = [];
    const { readable, peak } = await createDownloadPipeline({
        client,
        chunks,
        encryptor,
        compressor,
        onChunkData({ chunk, data }) {
            seen.push({
                bot: chunk.bot_id || 'primary',
                messageId: chunk.message_id,
                sha256: crypto.createHash('sha256').update(data).digest('hex'),
                size: data.length,
                origin: 'file'
            });
        },
        onChunkDownloaded({ chunkIndex, totalChunks, bytesDownloaded, totalBytes }) {
            onProgress?.(`Downloading chunk ${chunkIndex + 1}/${totalChunks}...`);
            onByteProgress?.({ downloaded: bytesDownloaded, total: totalBytes, chunk: chunkIndex + 1, totalChunks });
        }
    });

    const outputDir = path.dirname(outputPath);
    fs.mkdirSync(outputDir, { recursive: true });
    const tempOutput = path.join(
        outputDir,
        `.${path.basename(outputPath)}.tas-part-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );
    // Open synchronously and pass the descriptor to avoid a create-after-cleanup
    // race when the readable fails before an async WriteStream open completes.
    const tempFd = fs.openSync(tempOutput, 'wx', 0o600);
    const writeStream = fs.createWriteStream(tempOutput, { fd: tempFd, autoClose: true });

    onProgress?.('Decrypting, decompressing, and writing file...');

    // The file is hashed as it is written, so a big file is not read a second time just to check it.
    const hasher = crypto.createHash('sha256');
    const hashing = new Transform({
        transform(data, _encoding, callback) {
            hasher.update(data);
            callback(null, data);
        }
    });

    let finalStats;
    try {
        await pipeline(readable, hashing, writeStream);

        finalStats = fs.statSync(tempOutput);

        // Verify before replacing an existing destination. Failed downloads
        // must never destroy a known-good local copy.
        onProgress?.('Verifying file integrity...');
        const downloadedHash = hasher.digest('hex');
        if (fileRecord.hash && downloadedHash !== fileRecord.hash) {
            throw new Error(`Integrity check failed: expected hash ${fileRecord.hash.substring(0, 12)}..., got ${downloadedHash.substring(0, 12)}...`);
        }
        if (fileRecord.hash) rememberFingerprints(dataDir, seen);

        try {
            fs.renameSync(tempOutput, outputPath);
        } catch (error) {
            if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
            fs.rmSync(outputPath, { force: true });
            fs.renameSync(tempOutput, outputPath);
        }
    } catch (error) {
        try { fs.rmSync(tempOutput, { force: true }); } catch { }
        throw error;
    }

    return {
        path: outputPath,
        size: finalStats.size,
        verified: true,
        chunks: chunks.length,
        parallel: peak()
    };
}
