/**
 * Storage beyond Telegram: S3-compatible buckets and plain folders take chunks
 * through the same routing as bots. The recovery point stays in Telegram.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeBotApi } from './helpers/fake-bot-api.js';
import { startFakeS3 } from './helpers/fake-s3.js';
import { EMPTY_PAYLOAD_HASH, S3Client, signRequest } from '../src/storage/s3.js';
import { FolderStore } from '../src/storage/folder.js';
import { StorageClient, describeStorage, isTelegramBot } from '../src/storage/client.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const PASSWORD = 'correct horse battery';
const TOKEN = '123:abc';
const MIB = 1024 * 1024;

describe('Signing requests', () => {
    it('matches the example in AWS\'s Signature Version 4 documentation', () => {
        const signed = signRequest({
            method: 'GET',
            url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
            headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
            payloadHash: EMPTY_PAYLOAD_HASH,
            accessKeyId: 'AKIDEXAMPLE',
            secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
            region: 'us-east-1',
            service: 'iam',
            now: new Date('2015-08-30T12:36:00Z')
        });
        assert.equal(
            signed.authorization,
            'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, ' +
            'SignedHeaders=content-type;host;x-amz-date, ' +
            'Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7'
        );
    });
});

describe('The storage clients', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-storage-unit-'));
    const file = path.join(scratch, 'chunk.bin');
    const bytes = crypto.randomBytes(3 * MIB + 17);
    fs.writeFileSync(file, bytes);
    after(() => fs.rmSync(scratch, { recursive: true, force: true }));

    it('stores, checks, reads and deletes in a bucket, and says when an object is gone', async () => {
        const s3 = await startFakeS3();
        try {
            const client = new StorageClient({
                type: 's3',
                storage: { endpoint: s3.url, bucket: s3.bucket, region: s3.region, prefix: 'tas' },
                botToken: JSON.stringify({ accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey })
            });
            const sent = await client.sendFile(file);
            assert.ok(s3.objects.has(`tas/chunks/${sent.fileId}`));
            assert.equal((await client.getFileInfo(sent.fileId)).file_size, bytes.length);
            assert.ok((await client.downloadFile(sent.fileId)).equals(bytes));

            assert.equal(await client.deleteMessage(sent.messageId), true);
            await assert.rejects(client.getFileInfo(sent.fileId), error => error.response.status === 404);
        } finally { await s3.close(); }
    });

    it('refuses wrong keys, and tries again when the service is busy', async () => {
        const s3 = await startFakeS3();
        try {
            const wrong = new S3Client({ endpoint: s3.url, bucket: s3.bucket, accessKeyId: 'nope', secretAccessKey: 'x', region: s3.region });
            await assert.rejects(wrong.put('a', file), error => error.response.status === 403);

            const client = new StorageClient({
                type: 's3',
                storage: { endpoint: s3.url, bucket: s3.bucket, region: s3.region },
                botToken: JSON.stringify({ accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey })
            });
            s3.failNext(2);
            const sent = await client.sendFile(file);
            assert.ok((await client.downloadFile(sent.fileId)).equals(bytes));
        } finally { await s3.close(); }
    });

    it('keeps chunks in a folder and never leaves it', async () => {
        const directory = path.join(scratch, 'store');
        const client = new StorageClient({ type: 'folder', storage: { directory } });
        const sent = await client.sendFile(file);
        assert.ok(fs.existsSync(path.join(directory, 'chunks', sent.fileId)));
        assert.ok(!fs.readdirSync(path.join(directory, 'chunks')).some(name => name.endsWith('.partial')));
        assert.ok((await client.downloadFile(sent.fileId)).equals(bytes));
        assert.throws(() => new FolderStore({ directory }).pathFor('../escape'), /Refusing to leave/);
        await client.deleteMessage(sent.messageId);
        await assert.rejects(client.getFileInfo(sent.fileId), error => error.response.status === 404);
    });

    it('tells Telegram bots from storage, and describes storage without a secret', () => {
        assert.equal(isTelegramBot({ id: 'primary' }), true);
        assert.equal(isTelegramBot({ id: 'x', type: 'folder' }), false);
        const text = describeStorage({ type: 's3', storage: { endpoint: 'https://s3.example', bucket: 'b', prefix: 'tas' }, botToken: '{"secretAccessKey":"shh"}' });
        assert.equal(text, 'S3 b/tas at https://s3.example');
    });
});

describe('A vault that routes chunks to Telegram, a bucket and a folder', { timeout: 240_000 }, () => {
    it('stores a file across all three, reads it back, proves it, and keeps the recovery point in Telegram', async () => {
        const api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' } });
        const s3 = await startFakeS3();
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-multi-'));
        try {
            const home = path.join(root, 'home');
            const tas = (...args) => new Promise(resolve => {
                execFile(process.execPath, [CLI, ...args], {
                    env: {
                        ...process.env, TAS_DATA_DIR: home, TAS_PASSWORD: PASSWORD, NO_COLOR: '1',
                        NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', TAS_S3_SECRET_KEY: s3.secretAccessKey
                    },
                    maxBuffer: 50 * MIB
                }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr, stdout }));
            });

            assert.equal((await tas('init', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url)).code, 0);

            const bad = await tas('bot', 'add-storage', 's3', '--endpoint', s3.url, '--bucket', 'wrong-bucket', '--access-key', s3.accessKeyId);
            assert.notEqual(bad.code, 0);
            assert.match(bad.output, /Could not store and read back a test file/);

            const addS3 = await tas('bot', 'add-storage', 's3', '--endpoint', s3.url, '--bucket', s3.bucket,
                '--region', s3.region, '--access-key', s3.accessKeyId, '--name', 'bucket');
            assert.equal(addS3.code, 0, addS3.output);
            const addFolder = await tas('bot', 'add-storage', 'folder', '--path', path.join(root, 'usb'), '--name', 'usb');
            assert.equal(addFolder.code, 0, addFolder.output);
            assert.equal(s3.objects.size, 0, 'the probe object is gone');

            const config = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
            assert.ok(!config.includes(s3.secretAccessKey), 'no secret key in config.json');

            const source = path.join(root, 'big.bin');
            fs.writeFileSync(source, crypto.randomBytes(45 * MIB));
            const pushed = await tas('push', source);
            assert.equal(pushed.code, 0, pushed.output);

            const inTelegram = api.documents().filter(message => message.caption?.startsWith('tas:c1')).length;
            const inFolder = fs.existsSync(path.join(root, 'usb', 'chunks')) ? fs.readdirSync(path.join(root, 'usb', 'chunks')).length : 0;
            assert.equal(inTelegram + s3.objects.size + inFolder, 3, 'every chunk is somewhere');
            assert.ok([inTelegram, s3.objects.size, inFolder].every(count => count === 1), 'one chunk in each');

            const out = path.join(root, 'back.bin');
            const pulled = await tas('pull', 'big.bin', '-o', out);
            assert.equal(pulled.code, 0, pulled.output);
            assert.ok(fs.readFileSync(out).equals(fs.readFileSync(source)));

            const drill = await tas('drill', '--json', '--census');
            assert.equal(drill.code, 0, drill.output);
            const verify = await tas('verify', '--deep');
            assert.equal(verify.code, 0, verify.output);

            const list = await tas('bot', 'list');
            assert.match(list.output, /S3 vault\/tas at /);
            assert.match(list.output, /folder .*usb/);

            const manifests = api.documents().filter(message => message.caption === 'tas:m1');
            assert.equal(manifests.length, 1, 'the recovery point is one message in Telegram');
            assert.equal(api.pinCount(), 1);

            // On a new computer the bot token finds the recovery point, and tas says which
            // storage must be added again because its keys were never in Telegram.
            const fresh = path.join(root, 'fresh');
            const recovered = await new Promise(resolve => {
                execFile(process.execPath, [CLI, 'recover', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url], {
                    env: { ...process.env, TAS_DATA_DIR: fresh, TAS_PASSWORD: PASSWORD, NO_COLOR: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }
                }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
            });
            assert.equal(recovered.code, 0, recovered.output);
            assert.match(recovered.output, /Storage "bucket" \(S3 vault\/tas at .*\) also held chunks/);
            assert.match(recovered.output, /Storage "usb" \(folder .*usb\) also held chunks/);
            assert.ok(!recovered.output.includes(s3.secretAccessKey));

            await fs.promises.rm(path.join(root, 'usb', 'chunks'), { recursive: true });
            const damaged = await tas('verify');
            assert.match(damaged.output, /1 of 1 file cannot be read back[\s\S]*a chunk is gone from where it was stored/i, 'a chunk lost from the folder is noticed');
        } finally {
            await api.close();
            await s3.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
