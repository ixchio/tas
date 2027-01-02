/**
 * A vault that used two bots: where the recovery point lives, and recovering it
 * with one token or both, through the real command line.
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FileIndex } from '../src/db/index.js';
import { MANIFEST_CAPTION } from '../src/manifest.js';
import { encryptBotToken, loadConfig, resolveConfig, saveConfig } from '../src/utils/cli-helpers.js';
import { Encryptor } from '../src/crypto/encryption.js';
import { processFile, retrieveFile } from '../src/index.js';
import { TelegramPool } from '../src/telegram/pool.js';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rehearseRecovery } from '../src/recover.js';
import { newCrestId } from '../src/utils/ui.js';
import { startFakeBotApi } from './helpers/fake-bot-api.js';

const PASSWORD = 'recovery test password';
const TOKEN = '123:abc';
const SECOND_TOKEN = '456:def';
const FILES = 6;
// Key stretching is slow on purpose, so what only depends on the password is made once.
const SEALED = { first: encryptBotToken(TOKEN, PASSWORD), second: encryptBotToken(SECOND_TOKEN, PASSWORD) };
const PASSWORD_HASH = new Encryptor(PASSWORD).getPasswordHash();

describe('Recovering a vault that used two bots', { timeout: 120_000 }, () => {
    const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
    let api;
    let dir;
    let fresh;
    let originals;

    const tas = (dataDir, ...args) => new Promise(resolve => {
        execFile(process.execPath, [CLI, ...args], {
            env: { ...process.env, TAS_DATA_DIR: dataDir, TAS_PASSWORD: PASSWORD, NO_COLOR: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }
        }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
    });
    const chunkOwners = directory => {
        const db = new FileIndex(path.join(directory, 'index.db'));
        db.init();
        const owners = db.getChunkOwners().map(owner => owner.bot_id).sort();
        db.close();
        return owners;
    };

    // One vault for the whole group: filling it is the slow part, and the tests only read it.
    before(async () => {
        api = await startFakeBotApi({ bots: { [TOKEN]: 'first_bot', [SECOND_TOKEN]: 'second_bot' } });
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-two-'));
        saveConfig(dir, {
            configVersion: 3, passwordHash: PASSWORD_HASH, createdAt: '2027-01-01T00:00:00.000Z', crest: newCrestId(),
            bots: [
                { id: 'primary', encryptedBotToken: SEALED.first, chatId: api.user.id, username: 'first_bot', customApiUrl: api.url, enabled: true },
                { id: 'second', encryptedBotToken: SEALED.second, chatId: api.user.id, username: 'second_bot', customApiUrl: api.url, enabled: true }
            ]
        });
        const config = resolveConfig(loadConfig(dir), PASSWORD);
        const pool = new TelegramPool(dir, config.bots);
        await pool.initialize();
        originals = new Map();
        for (let index = 0; index < FILES; index++) {
            const name = `file-${index}.bin`;
            const source = path.join(dir, `source-${index}`);
            fs.writeFileSync(source, crypto.createHash('sha256').update(`content ${index}`).digest().toString('hex').repeat(40));
            originals.set(name, source);
            // Only the last upload saves the index, and the save before it is replaced by it.
            await processFile(source, { password: PASSWORD, dataDir: dir, config, telegramPool: pool, customName: name, updateManifest: index >= FILES - 2 });
        }
    });
    after(async () => {
        await api.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    beforeEach(() => { fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-two-fresh-')); });
    afterEach(() => fs.rmSync(fresh, { recursive: true, force: true }));

    const recoverArgs = (...tokens) => ['recover', ...tokens, '--chat', String(api.user.id), '--api-url', api.url];

    it('stored chunks with both bots and keeps the newest recovery point in the primary bot\'s chat', () => {
        assert.deepEqual([...new Set(chunkOwners(dir))], ['primary', 'second'], 'the test needs both bots to hold chunks');
        assert.equal(api.pinCount(api.user.id, TOKEN), 1);
        assert.equal(api.pinCount(api.user.id, SECOND_TOKEN), 0);
        assert.equal(api.documents().filter(document => document.caption === MANIFEST_CAPTION).length, 1);
    });

    it('needs the bot that holds the recovery point, and says so when given only the other one', async () => {
        const lonely = await tas(fresh, ...recoverArgs('--token', SECOND_TOKEN));
        assert.equal(lonely.code, 1);
        assert.match(lonely.output, /Nothing is pinned/);
        assert.match(lonely.output, /several bots/);
        assert.ok(!fs.existsSync(path.join(fresh, 'config.json')));
    });

    it('finds it through whichever token holds it, and brings back both bots and every file', async () => {
        const recovered = await tas(fresh, ...recoverArgs('--token', SECOND_TOKEN, '--more-token', TOKEN));
        assert.equal(recovered.code, 0, recovered.output);
        assert.match(recovered.output, /chat of @first_bot/);

        const config = resolveConfig(loadConfig(fresh), PASSWORD);
        assert.deepEqual(config.bots.map(bot => [bot.id, bot.username, bot.botToken]), [
            ['primary', 'first_bot', TOKEN],
            ['second', 'second_bot', SECOND_TOKEN]
        ]);
        assert.equal(config.remoteManifest.botId, 'primary');
        assert.deepEqual(chunkOwners(fresh), chunkOwners(dir));

        const pool = new TelegramPool(fresh, config.bots);
        const db = new FileIndex(path.join(fresh, 'index.db'));
        db.init();
        for (const [name, source] of originals) {
            const output = path.join(fresh, `restored-${name}`);
            await retrieveFile(db.findByExactName(name), { password: PASSWORD, dataDir: fresh, outputPath: output, config, telegramPool: pool });
            assert.ok(fs.readFileSync(output).equals(fs.readFileSync(source)), name);
        }
        db.close();
    });

    it('warns about a bot whose token was not given, and still recovers the rest', async () => {
        const recovered = await tas(fresh, ...recoverArgs('--token', TOKEN));
        assert.equal(recovered.code, 0, recovered.output);
        assert.match(recovered.output, /@second_bot\) also held chunks, and no token was given/);
        assert.deepEqual(loadConfig(fresh).bots.map(bot => bot.id), ['primary']);
    });

    it('rehearses the same recovery with every bot of the vault', async () => {
        const config = resolveConfig(loadConfig(dir), PASSWORD);
        const result = await rehearseRecovery({ config, password: PASSWORD });
        assert.equal(result.files, FILES);
    });
});
