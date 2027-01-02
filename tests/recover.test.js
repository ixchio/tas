import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FileIndex } from '../src/db/index.js';
import { backupRemoteManifest, decodeManifest, downloadRemoteManifest, MANIFEST_CAPTION } from '../src/manifest.js';
import { encryptBotToken, loadConfig, resolveConfig, saveConfig, verifyPassword } from '../src/utils/cli-helpers.js';
import { Encryptor } from '../src/crypto/encryption.js';
import { TelegramPool } from '../src/telegram/pool.js';
import {
    buildVaultConfig, connectBot, findPinnedRecoveryPoint, findRecoveryPointAmong, openRecoveryPoint, RecoveryError
} from '../src/recover.js';
import { newCrestId } from '../src/utils/ui.js';
import { startFakeBotApi } from './helpers/fake-bot-api.js';
import { MemoryPool, seedVault } from './helpers/memory-pool.js';

const PASSWORD = 'recovery test password';
const TOKEN = '123:abc';
const SECOND_TOKEN = '456:def';

describe('The recovery point in the chat', () => {
    let dir;
    let pool;
    let config;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-pin-'));
        config = {
            configVersion: 3,
            passwordHash: 'test-only',
            crest: newCrestId(),
            username: 'ixchio',
            bots: [{ id: 'primary', encryptedBotToken: encryptBotToken(TOKEN, PASSWORD), chatId: 42, username: 'tas_bot', enabled: true }],
            createdAt: '2027-01-01T00:00:00.000Z'
        };
        saveConfig(dir, config);
        pool = new MemoryPool();
        const db = new FileIndex(path.join(dir, 'index.db'));
        db.init();
        seedVault(db, pool, 3);
        db.close();
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const publish = options => backupRemoteManifest({ dataDir: dir, password: PASSWORD, config, telegramPool: pool, ...options });

    it('pins the newest copy and lets go of the one before it', async () => {
        const first = await publish();
        assert.equal(first.pinned, true);
        assert.equal(loadConfig(dir).remoteManifest.pinned, true);
        assert.deepEqual([...pool.pinned], [Number(first.messageId)]);
        assert.equal(pool.messages.get(Number(first.messageId)).caption, MANIFEST_CAPTION);

        const second = await publish();
        assert.notEqual(second.messageId, first.messageId);
        assert.deepEqual([...pool.pinned], [Number(second.messageId)], 'only the newest stays pinned');
        assert.ok(!pool.messages.has(Number(first.messageId)), 'the old one is deleted');
    });

    it('still unpins an old copy that Telegram will not delete any more', async () => {
        const first = await publish();
        pool.undeletable.add(Number(first.messageId));
        const second = await publish();
        assert.ok(pool.messages.has(Number(first.messageId)));
        assert.deepEqual([...pool.pinned], [Number(second.messageId)]);
    });

    it('keeps a working recovery point when the chat refuses pins, and says so', async () => {
        pool.failPins = true;
        const result = await publish();
        assert.equal(result.pinned, false);
        assert.equal(loadConfig(dir).remoteManifest.pinned, false);
        assert.equal(loadConfig(dir).remoteManifest.pinnedAt, undefined);
        const manifest = await downloadRemoteManifest({ dataDir: dir, password: PASSWORD, config, telegramPool: pool });
        assert.equal(manifest.files.length, 3);
    });

    it('keeps the recovery point with one bot, whatever the pool would pick', async () => {
        const two = {
            ...config,
            bots: [
                { id: 'primary', encryptedBotToken: encryptBotToken(TOKEN, PASSWORD), chatId: 42, username: 'first_bot', enabled: true },
                { id: 'second', encryptedBotToken: encryptBotToken(SECOND_TOKEN, PASSWORD), chatId: 42, username: 'second_bot', enabled: true }
            ]
        };
        saveConfig(dir, two);
        let turn = 0;
        pool.selectBotId = () => (turn++ % 2 === 0 ? 'second' : 'primary');
        const homes = [];
        for (let save = 0; save < 4; save++) homes.push((await publish({ config: two })).botId);
        assert.deepEqual(homes, ['primary', 'primary', 'primary', 'primary']);

        // It stays where the last one was, while that bot is enabled, and moves when it is not.
        const moved = loadConfig(dir);
        moved.remoteManifest.botId = 'second';
        saveConfig(dir, moved);
        assert.equal((await publish({ config: two })).botId, 'second');
        const disabled = loadConfig(dir);
        disabled.bots[1].enabled = false;
        saveConfig(dir, disabled);
        assert.equal((await publish({ config: two })).botId, 'primary');
    });

    it('describes the vault without a token', async () => {
        const { messageId } = await publish();
        const manifest = decodeManifest(pool.messages.get(Number(messageId)).data, PASSWORD);
        assert.equal(manifest.vault.crest, config.crest);
        assert.equal(manifest.vault.username, 'ixchio');
        assert.deepEqual(manifest.vault.bots, [{ id: 'primary', username: 'tas_bot', chatId: 42, customApiUrl: null, enabled: true }]);
        assert.ok(!JSON.stringify(manifest).includes(TOKEN));
        assert.equal(manifest.fingerprints.length, 3);
    });

    it('leaves the fingerprints out when they would not fit, and keeps every file', async () => {
        const db = new FileIndex(path.join(dir, 'index.db'));
        db.init();
        seedVault(db, pool, 300, { prefix: 'more' });
        db.close();
        const whole = await publish();
        assert.equal(whole.fingerprints, 303);
        const size = pool.messages.get(Number(whole.messageId)).data.length;

        // The manifest carries its own timestamp, and gzip gives a slightly different
        // length for each one, so a limit of size - 1 would pass or fail by luck. The
        // fingerprints are about 40% of this manifest, so 80% is well clear of the noise
        // and still too small for the whole thing.
        const trimmed = await publish({ maxBytes: Math.floor(size * 0.8) });
        assert.equal(trimmed.fingerprints, 0);
        assert.equal(trimmed.files, 303);
        const manifest = decodeManifest(pool.messages.get(Number(trimmed.messageId)).data, PASSWORD);
        assert.equal(manifest.fingerprintsLeftOut, 303);
        assert.equal(manifest.files.length, 303);
    });
});

describe('Finding and opening a recovery point', () => {
    let api;
    let dir;

    beforeEach(async () => {
        api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' } });
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-find-'));
    });
    afterEach(async () => {
        await api.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const connect = (chatId = api.user.id) => connectBot({ token: TOKEN, apiUrl: api.url, chatId, dataDir: dir });
    const upload = async (name, caption) => {
        const { client } = await connect();
        const file = path.join(dir, name);
        fs.writeFileSync(file, 'x'.repeat(200));
        return client.sendFile(file, caption);
    };

    it('says there is nothing pinned, and what to do about it', async () => {
        const { client } = await connect();
        await assert.rejects(findPinnedRecoveryPoint(client), error => {
            assert.ok(error instanceof RecoveryError);
            assert.equal(error.code, 'no-pin');
            assert.match(error.message, /older TAS needs its old config\.json/);
            return true;
        });
    });

    it('does not take something else that is pinned for a recovery point', async () => {
        const sent = await upload('chunk-000001.tas', 'tas:c1:1:1/1');
        const { client } = await connect();
        await client.pinMessage(sent.messageId);
        await assert.rejects(findPinnedRecoveryPoint(client), { code: 'not-manifest' });
    });

    it('explains a chat the bot does not know', async () => {
        const { client } = await connect(999);
        await assert.rejects(findPinnedRecoveryPoint(client), { code: 'no-chat' });
    });

    it('finds the pinned copy by its caption or by its name', async () => {
        const sent = await upload('tas-index.m1', MANIFEST_CAPTION);
        const { client } = await connect();
        await client.pinMessage(sent.messageId);
        const point = await findPinnedRecoveryPoint(client);
        assert.equal(point.messageId, String(sent.messageId));
        assert.equal(point.fileId, sent.fileId);
        assert.equal(point.size, 200);
        assert.ok(Date.now() - Date.parse(point.sentAt) < 60_000);
    });

    it('takes the newest when several are pinned', async () => {
        const older = await upload('tas-index.m1', MANIFEST_CAPTION);
        const newer = await upload('tas-index.m1', MANIFEST_CAPTION);
        const { client } = await connect();
        await client.pinMessage(older.messageId);
        await client.pinMessage(newer.messageId);
        assert.equal((await findPinnedRecoveryPoint(client)).messageId, String(newer.messageId));
    });

    it('stops at a wrong password and shows the vault with the right one', async () => {
        const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-vault-'));
        try {
            saveConfig(vaultDir, {
                configVersion: 3, passwordHash: new Encryptor(PASSWORD).getPasswordHash(), createdAt: '2027-01-01T00:00:00.000Z', crest: newCrestId(),
                bots: [{ id: 'primary', encryptedBotToken: encryptBotToken(TOKEN, PASSWORD), chatId: api.user.id, username: 'tas_bot', customApiUrl: api.url, enabled: true }]
            });
            const resolved = resolveConfig(loadConfig(vaultDir), PASSWORD);
            const vaultPool = new TelegramPool(vaultDir, resolved.bots);
            await vaultPool.initialize();
            const db = new FileIndex(path.join(vaultDir, 'index.db'));
            db.init();
            db.close();
            await backupRemoteManifest({ dataDir: vaultDir, password: PASSWORD, config: resolved, telegramPool: vaultPool });

            const { client } = await connect();
            const point = await findPinnedRecoveryPoint(client);
            await assert.rejects(openRecoveryPoint({ client, point, password: 'not it' }), { code: 'bad-password' });
            const manifest = await openRecoveryPoint({ client, point, password: PASSWORD });
            assert.equal(manifest.vault.bots[0].username, 'tas_bot');
        } finally {
            fs.rmSync(vaultDir, { recursive: true, force: true });
        }
    });
});

describe('Looking in every bot of a pool', () => {
    const manifestMessage = { message_id: 9, date: 1_800_000_000, caption: MANIFEST_CAPTION, document: { file_id: 'f9', file_name: 'tas-index.m1', file_size: 10 } };
    const bot = pinned => ({ client: { chatId: 42, getPinnedMessage: async () => { if (pinned instanceof Error) throw pinned; return pinned; } } });

    it('takes the first bot that has one, and remembers which', async () => {
        const found = await findRecoveryPointAmong([{ ...bot(null), name: 'first' }, { ...bot(manifestMessage), name: 'second' }, { ...bot(manifestMessage), name: 'third' }]);
        assert.equal(found.name, 'second');
        assert.equal(found.point.messageId, '9');
    });

    it('explains with the first bot when none has one, and does not hide a connection problem', async () => {
        await assert.rejects(findRecoveryPointAmong([bot(null), bot({ message_id: 1, document: { file_id: 'x', file_name: 'chunk.tas' } })]), { code: 'no-pin' });
        const offline = Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
        await assert.rejects(findRecoveryPointAmong([bot(null), bot(offline), bot(manifestMessage)]), error => error === offline);
        await assert.rejects(findRecoveryPointAmong([]), { code: 'no-bot' });
    });
});

describe('Building a config from a recovery point', () => {
    const manifest = {
        createdAt: '2027-01-05T10:00:00.000Z',
        files: [{}, {}], chunks: [{}, {}, {}], versions: [], fingerprints: [{}],
        vault: {
            crest: 'crest-1', username: 'ixchio', createdAt: '2026-12-01T00:00:00.000Z', history: false,
            bots: [
                { id: 'primary', username: 'first_bot', chatId: 42, customApiUrl: null, enabled: true },
                { id: 'archive', username: 'second_bot', chatId: 43, customApiUrl: 'http://127.0.0.1:8081', enabled: true },
                { id: 'spare', username: 'third_bot', chatId: 44, customApiUrl: null, enabled: true }
            ]
        }
    };
    const point = { messageId: '77', fileId: 'file-77' };

    it('gives every bot its old id, keeps its look and name, and stores only encrypted tokens', () => {
        const { config, missingBots } = buildVaultConfig({
            manifest, password: PASSWORD, point,
            primary: { token: TOKEN, info: { username: 'first_bot' }, chatId: 42 },
            extraBots: [{ token: SECOND_TOKEN, info: { username: 'second_bot' } }]
        });
        assert.deepEqual(config.bots.map(bot => [bot.id, bot.username, bot.chatId, bot.customApiUrl ?? null]), [
            ['primary', 'first_bot', 42, null],
            ['archive', 'second_bot', 43, 'http://127.0.0.1:8081']
        ]);
        assert.deepEqual(missingBots.map(bot => bot.id), ['spare']);
        assert.equal(config.crest, 'crest-1');
        assert.equal(config.username, 'ixchio');
        assert.equal(config.history, false);
        assert.equal(config.createdAt, '2026-12-01T00:00:00.000Z');
        assert.equal(config.configVersion, 3);
        assert.equal(verifyPassword(PASSWORD, config), true);
        assert.equal(verifyPassword('another password', config), false);
        assert.ok(!JSON.stringify(config).includes(TOKEN) && !JSON.stringify(config).includes(SECOND_TOKEN));
        const resolved = resolveConfig(config, PASSWORD);
        assert.deepEqual(resolved.bots.map(bot => bot.botToken), [TOKEN, SECOND_TOKEN]);
        assert.deepEqual(
            { messageId: config.remoteManifest.messageId, files: config.remoteManifest.files, chunks: config.remoteManifest.chunks, fingerprints: config.remoteManifest.fingerprints, pinned: config.remoteManifest.pinned },
            { messageId: '77', files: 2, chunks: 3, fingerprints: 1, pinned: true }
        );
    });

    it('follows the bot that holds the chat, whatever its old id was', () => {
        const { config } = buildVaultConfig({
            manifest, password: PASSWORD, point,
            primary: { token: SECOND_TOKEN, info: { username: 'second_bot' }, chatId: 43 }
        });
        assert.equal(config.bots[0].id, 'archive');
        assert.equal(config.remoteManifest.botId, 'archive');
    });

    it('copes with a recovery point from before vaults described themselves', () => {
        const { config, missingBots } = buildVaultConfig({
            manifest: { createdAt: manifest.createdAt, files: [], chunks: [], versions: [] },
            password: PASSWORD, point,
            primary: { token: TOKEN, info: { username: 'any_bot' }, chatId: 42 }
        });
        assert.equal(config.bots[0].id, 'primary');
        assert.equal(config.createdAt, manifest.createdAt);
        assert.ok(config.crest);
        assert.deepEqual(missingBots, []);
    });
});

