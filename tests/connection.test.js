import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Encryptor } from '../src/crypto/encryption.js';
import { FileIndex } from '../src/db/index.js';
import { SyncEngine } from '../src/sync/sync.js';
import { TelegramClient } from '../src/telegram/client.js';
import { CONNECT_ATTEMPT_TIMEOUT_MS, redactToken } from '../src/telegram/network.js';
import { TelegramPool } from '../src/telegram/pool.js';
import { encryptBotToken, loadConfig, resolveConfig, saveConfig } from '../src/utils/cli-helpers.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PASSWORD = 'correct horse';
const FAST = { retryDelayMs: 1 };

const ok = (res, result) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, result }));
};
const reject = (res, status, description) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error_code: status, description }));
};
const me = res => ok(res, { id: 123, is_bot: true, username: 'tas_bot' });

describe('Telegram connection failures', () => {
    let server;
    let url;
    let requests;
    let handler;
    let dir;

    beforeEach(async () => {
        // Retry notices written to stdout between test events can break the
        // Node test runner's own stream, so keep these tests quiet.
        mock.method(console, 'log', () => { });
        requests = [];
        handler = (req, res) => me(res);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-connection-'));
        server = http.createServer((req, res) => {
            requests.push(req.url);
            req.resume();
            req.on('end', () => handler(req, res, requests.length));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        url = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        mock.restoreAll();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('gives slow routes more than 250 ms per address', { skip: !net.getDefaultAutoSelectFamilyAttemptTimeout }, () => {
        assert.ok(net.getDefaultAutoSelectFamilyAttemptTimeout() >= CONNECT_ATTEMPT_TIMEOUT_MS);
    });

    it('reconnects after a dropped connection and a server error', async () => {
        handler = (req, res, count) => {
            if (count === 1) return req.socket.destroy();
            if (count === 2) return reject(res, 502, 'Bad Gateway');
            return me(res);
        };
        const info = await new TelegramClient(dir, FAST).initialize('123:test', url);
        assert.equal(info.username, 'tas_bot');
        assert.equal(requests.length, 3);
    });

    it('does not call an unreachable server an invalid token', async () => {
        handler = req => req.socket.destroy();
        await assert.rejects(new TelegramClient(dir, FAST).initialize('123:test', url), error => {
            assert.match(error.message, /^Could not reach the Bot API server/);
            assert.match(error.message, /bot token was not checked/);
            assert.doesNotMatch(error.message, /invalid/i);
            return true;
        });
        assert.equal(requests.length, 4);
    });

    it('reports a rejected token at once, without retrying', async () => {
        handler = (req, res) => reject(res, 401, 'Unauthorized');
        await assert.rejects(new TelegramClient(dir, FAST).initialize('123:test', url), /rejected this bot token \(HTTP 401\)/);
        assert.equal(requests.length, 1);
    });

    it('retries uploads and downloads after a dropped connection', async () => {
        const dropped = new Set();
        handler = (req, res) => {
            const method = req.url.split('/').pop();
            if (method === 'getMe') return me(res);
            if (!dropped.has(method)) {
                dropped.add(method);
                return req.socket.destroy();
            }
            if (method === 'sendDocument') return ok(res, { message_id: 7, date: 1, document: { file_id: 'f' } });
            if (method === 'getFile') return ok(res, { file_id: 'f', file_path: 'data.bin' });
            return res.end('payload');
        };
        const client = new TelegramClient(dir, FAST);
        await client.initialize('123:test', url);
        client.setChatId(1);
        const source = path.join(dir, 'chunk');
        fs.writeFileSync(source, 'payload');

        assert.equal((await client.sendFile(source)).messageId, 7);
        assert.equal((await client.downloadFile('f')).toString(), 'payload');
        dropped.clear();
        await client.downloadFileToPath('f', path.join(dir, 'out'));
        assert.equal(fs.readFileSync(path.join(dir, 'out'), 'utf8'), 'payload');
    });

    it('lets a pool connect again after an earlier failure', async () => {
        handler = (req, res) => reject(res, 401, 'Unauthorized');
        const pool = new TelegramPool(dir, [{ id: 'primary', botToken: '123:test', chatId: 1, customApiUrl: url }]);
        await assert.rejects(pool.initialize());
        handler = (req, res) => me(res);
        await pool.initialize();
    });

    it('never prints a bot token', () => {
        const token = `123456:${'A'.repeat(35)}`;
        assert.ok(!redactToken(`Failed to parse URL from https://host/bot${token}/getMe`).includes('AAAA'));
    });

    // The CLI runs as a child process so the fake server here can answer it.
    const tas = (...args) => new Promise(resolve => {
        execFile(process.execPath, [CLI, ...args], {
            env: { ...process.env, TAS_DATA_DIR: dir, TAS_PASSWORD: PASSWORD, NO_PROXY: '127.0.0.1' }
        }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
    });

    const writeConfig = () => saveConfig(dir, {
        bots: [{
            id: 'primary',
            encryptedBotToken: encryptBotToken('123:old', PASSWORD),
            chatId: 1,
            username: 'tas_bot',
            customApiUrl: url,
            enabled: true
        }],
        passwordHash: new Encryptor(PASSWORD).getPasswordHash(),
        createdAt: new Date().toISOString(),
        configVersion: 3
    });

    it('set-token saves a renewed token and refuses another bot', async () => {
        writeConfig();
        const other = await tas('bot', 'set-token', '--token', '999:other');
        assert.equal(other.code, 1);
        assert.match(other.output, /different Telegram bot/);
        assert.equal(requests.length, 0);

        const renewed = await tas('bot', 'set-token', '--token', '123:new');
        assert.equal(renewed.code, 0, renewed.output);
        assert.deepEqual(requests, ['/bot123:new/getMe']);
        assert.equal(resolveConfig(loadConfig(dir), PASSWORD).bots[0].botToken, '123:new');

        handler = (req, res) => reject(res, 401, 'Unauthorized');
        assert.equal((await tas('bot', 'set-token', '--token', '123:bad')).code, 1);
        assert.equal(resolveConfig(loadConfig(dir), PASSWORD).bots[0].botToken, '123:new');
    });

    it('init keeps a copy of the config it replaces', async () => {
        writeConfig();
        const before = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
        const result = await tas('init', '--token', '999:other', '--chat', '1', '--api-url', url);
        assert.equal(result.code, 0, result.output);
        const backup = fs.readdirSync(dir).find(name => name.startsWith('config.json.backup-'));
        assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), before);
    });

    it('doctor names chunks whose bot is no longer configured', async () => {
        writeConfig();
        const db = new FileIndex(path.join(dir, 'index.db'));
        db.init();
        const fileId = db.addFile({ filename: 'a', hash: 'h', originalSize: 1, storedSize: 1, chunks: 1, compressed: false });
        db.addChunk(fileId, 0, '1', 1, 'f', 'archive-2');
        db.close();
        const { output } = await tas('doctor');
        assert.match(output, /1 stored chunk\(s\) belong to bot "archive-2"/);
        assert.match(output, /tas bot add --name archive-2/);
        assert.match(output, /"primary" OK \(@tas_bot\)/);
    });

    it('shows tracked files without a stored copy and uploads them again on request', async () => {
        handler = (req, res, count) => req.url.endsWith('/sendDocument')
            ? ok(res, { message_id: count, date: 1, document: { file_id: `f${count}` } })
            : me(res);
        writeConfig();
        const folder = path.join(dir, 'folder');
        fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(folder, 'kept.txt'), 'kept');
        fs.writeFileSync(path.join(folder, 'sub', 'lost.txt'), 'lost');
        const config = resolveConfig(loadConfig(dir), PASSWORD);

        const sync = async (options = {}) => {
            const engine = new SyncEngine({ dataDir: dir, password: PASSWORD, config, ...options });
            await engine.initialize();
            engine.db.addSyncFolder(folder);
            const { uploaded } = await engine.syncFolder(folder);
            engine.stop();
            return uploaded;
        };
        assert.equal(await sync(), 2);

        const db = new FileIndex(path.join(dir, 'index.db'));
        db.init();
        db.deleteFileCascade(db.findByExactName('sub/lost.txt').id);
        db.close();

        const { output } = await tas('sync', 'status');
        assert.match(output, /Files tracked: 2 \| Stored: 1/);
        assert.match(output, /sub\/lost\.txt/);
        assert.equal(await sync(), 0);
        assert.equal(await sync({ reuploadMissing: true }), 1);
        assert.match((await tas('sync', 'status')).output, /Files tracked: 2 \| Stored: 2/);
    });
});
