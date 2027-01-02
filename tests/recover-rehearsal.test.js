/**
 * Rebuilding a vault from a bot token and the password alone, against a local
 * fake Bot API (see tests/helpers/fake-bot-api.js).
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FileIndex } from '../src/db/index.js';
import { downloadRemoteManifest, MANIFEST_CAPTION } from '../src/manifest.js';
import { encryptBotToken, loadConfig, resolveConfig, saveConfig } from '../src/utils/cli-helpers.js';
import { Encryptor } from '../src/crypto/encryption.js';
import { processFile, retrieveFile } from '../src/index.js';
import { TelegramPool } from '../src/telegram/pool.js';
import {
    buildVaultConfig, connectBot, findPinnedRecoveryPoint, openRecoveryPoint, rehearseRecovery, writeRecoveredVault
} from '../src/recover.js';
import { newCrestId } from '../src/utils/ui.js';
import { startFakeBotApi } from './helpers/fake-bot-api.js';

const PASSWORD = 'recovery test password';
const TOKEN = '123:abc';
// Key stretching is slow on purpose, so what only depends on the password is made once.
const SEALED_TOKEN = encryptBotToken(TOKEN, PASSWORD);
const PASSWORD_HASH = new Encryptor(PASSWORD).getPasswordHash();

describe('Rebuilding a vault from a token and the password', () => {
    let api;
    let dir;
    let scratch;
    let config;
    let pool;
    const saved = {};

    const push = async (name, data, options = {}) => {
        const source = path.join(dir, `source-${name.replace(/\W/g, '_')}`);
        fs.writeFileSync(source, data);
        await processFile(source, { password: PASSWORD, dataDir: dir, config, telegramPool: pool, customName: name, ...options });
        return source;
    };
    const leftovers = () => (fs.existsSync(scratch) ? fs.readdirSync(scratch) : []);
    const localFiles = () => {
        const db = new FileIndex(path.join(dir, 'index.db'));
        db.init();
        const files = db.listReadableFiles();
        db.close();
        return files;
    };

    beforeEach(async () => {
        api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' } });
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-rebuild-'));
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-scratch-'));
        saved.tmp = process.env.TAS_TMP_DIR;
        process.env.TAS_TMP_DIR = scratch;
        saveConfig(dir, {
            configVersion: 3, passwordHash: PASSWORD_HASH, createdAt: '2027-01-01T00:00:00.000Z', crest: newCrestId(),
            bots: [{ id: 'primary', encryptedBotToken: SEALED_TOKEN, chatId: api.user.id, username: 'tas_bot', customApiUrl: api.url, enabled: true }]
        });
        const written = loadConfig(dir);
        config = { ...written, bots: written.bots.map(bot => ({ ...bot, botToken: TOKEN })) };
        pool = new TelegramPool(dir, config.bots);
        await pool.initialize();
    });
    afterEach(async () => {
        if (saved.tmp === undefined) delete process.env.TAS_TMP_DIR; else process.env.TAS_TMP_DIR = saved.tmp;
        await api.close();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(scratch, { recursive: true, force: true });
    });

    it('brings a whole vault back on an empty machine, and the files come out identical', async () => {
        const notes = await push('notes/today.txt', 'the plan is simple\n'.repeat(400));
        const photo = await push('photo.bin', crypto.randomBytes(150_000));

        const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-fresh-'));
        try {
            const { client, info } = await connectBot({ token: TOKEN, apiUrl: api.url, chatId: api.user.id, dataDir: freshDir });
            const point = await findPinnedRecoveryPoint(client);
            const manifest = await openRecoveryPoint({ client, point, password: PASSWORD });
            const { config: rebuilt } = buildVaultConfig({
                manifest, password: PASSWORD, point, primary: { token: TOKEN, info, chatId: api.user.id, apiUrl: api.url }
            });
            writeRecoveredVault({ dataDir: freshDir, config: rebuilt, manifest });

            assert.equal(fs.statSync(path.join(freshDir, 'config.json')).mode & 0o777, 0o600);
            assert.ok(!fs.readFileSync(path.join(freshDir, 'config.json'), 'utf8').includes(TOKEN));
            const db = new FileIndex(path.join(freshDir, 'index.db'));
            db.init();
            assert.deepEqual(db.listReadableFiles().map(file => file.filename).sort(), ['notes/today.txt', 'photo.bin']);
            assert.equal(db.exportFingerprints().length, db.listProofChunks().length, 'fingerprints came along');
            assert.equal(db.proofCounts('9999').fingerprinted, db.listProofChunks().length);

            const resolved = resolveConfig(loadConfig(freshDir), PASSWORD);
            const freshPool = new TelegramPool(freshDir, resolved.bots);
            for (const [name, source] of [['notes/today.txt', notes], ['photo.bin', photo]]) {
                const output = path.join(freshDir, `restored-${path.basename(name)}`);
                await retrieveFile(db.findByExactName(name), { password: PASSWORD, dataDir: freshDir, outputPath: output, config: resolved, telegramPool: freshPool });
                assert.ok(fs.readFileSync(output).equals(fs.readFileSync(source)), name);
            }
            db.close();
        } finally {
            fs.rmSync(freshDir, { recursive: true, force: true });
        }
    });

    it('rehearses the same thing in a scratch folder, opens a file, and cleans up', async () => {
        await push('big.bin', crypto.randomBytes(120_000));
        await push('small.txt', 'small and sweet');
        const steps = [];
        const result = await rehearseRecovery({ config, password: PASSWORD, localFiles: localFiles(), onStep: step => steps.push(step) });
        assert.equal(result.files, 2);
        assert.equal(result.opened.filename, 'small.txt', 'the smallest file is the one opened');
        assert.deepEqual(result.notInRecovery, []);
        assert.ok(result.fingerprints >= 2);
        assert.ok(Date.now() - Date.parse(result.pinnedAt) < 120_000);
        assert.equal(steps.length, 4);
        assert.deepEqual(leftovers(), [], 'nothing is left behind');
        assert.ok(fs.existsSync(path.join(dir, 'index.db')), 'the real vault was not touched');
    });

    it('reads only the first chunk when even the smallest file is too big to open whole', async () => {
        await push('big.bin', crypto.randomBytes(120_000));
        await push('bigger.bin', crypto.randomBytes(200_000));
        const result = await rehearseRecovery({ config, password: PASSWORD, openLimit: 1000 });
        assert.equal(result.opened.filename, 'big.bin');
        assert.equal(result.opened.partial, true);
        assert.equal(result.opened.fingerprinted, true);
        assert.ok(result.opened.bytes > 100_000 && result.opened.bytes < 130_000);

        // It still notices a chunk that Telegram changed.
        const chunk = api.documents().find(document => document.caption?.startsWith('tas:c1') && document.document.file_size > 100_000 && document.document.file_size < 130_000);
        api.corrupt(chunk.message_id);
        await assert.rejects(rehearseRecovery({ config, password: PASSWORD, openLimit: 1000 }), { code: 'bad-chunk' });
    });

    it('notices files the recovery point does not know yet', async () => {
        await push('saved.txt', 'this one is in the recovery point');
        await push('late.txt', 'this one is not', { updateManifest: false });
        const result = await rehearseRecovery({ config, password: PASSWORD, localFiles: localFiles() });
        assert.equal(result.files, 1);
        assert.deepEqual(result.notInRecovery.map(file => file.filename), ['late.txt']);
    });

    it('carries on without a pin when the chat refuses it, and the rehearsal says why it cannot recover', async () => {
        api.state.refusePins = true;
        const started = Date.now();
        await push('a.txt', 'aaaa');
        assert.ok(Date.now() - started < 5000, 'a refused pin is not retried with delays');
        const pointer = loadConfig(dir).remoteManifest;
        assert.equal(pointer.pinned, false);
        assert.equal(api.pinCount(), 0);
        assert.equal(api.documents().filter(document => document.caption === MANIFEST_CAPTION).length, 1);
        await assert.rejects(rehearseRecovery({ config, password: PASSWORD }), { code: 'no-pin' });
        // The same recovery point still rebuilds the index the old way, from config.json.
        const manifest = await downloadRemoteManifest({ dataDir: dir, password: PASSWORD, config, telegramPool: pool });
        assert.equal(manifest.files.length, 1);
    });

    it('fails clearly with the wrong password or without a pin, and cleans up either way', async () => {
        await push('a.txt', 'aaaa');
        await assert.rejects(rehearseRecovery({ config, password: 'wrong password' }), { code: 'bad-password' });
        assert.deepEqual(leftovers(), []);

        api.state.pinned.clear();
        await assert.rejects(rehearseRecovery({ config, password: PASSWORD }), { code: 'no-pin' });
        assert.deepEqual(leftovers(), []);
    });
});

