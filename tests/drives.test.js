/**
 * Google Drive, Dropbox and OneDrive as storage, against one fake server that
 * checks what the real services check: a bearer token made from the refresh token,
 * files only where they were put, and the answers tas relies on.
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
import { startFakeDrives } from './helpers/fake-drives.js';
import { StorageClient, describeStorage } from '../src/storage/client.js';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { browserLogin, deviceLogin, pkceFinish, pkceStart } from '../src/storage/oauth.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const PASSWORD = 'correct horse battery';
const TOKEN = '123:abc';
const MIB = 1024 * 1024;
const credentials = { clientId: 'my-app', clientSecret: 'my-secret', refreshToken: 'rt-ok' };

function driveClient(type, drives, overrides = {}) {
    const storage = type === 'dropbox'
        ? { apiBase: `${drives.url}/dropbox`, contentBase: `${drives.url}/dropbox`, tokenUrl: `${drives.url}/token` }
        : { apiBase: `${drives.url}/${type === 'gdrive' ? 'gdrive' : 'onedrive'}`, tokenUrl: `${drives.url}/token` };
    return new StorageClient({ type, storage, botToken: JSON.stringify({ ...credentials, ...overrides }) });
}

describe('Cloud drives as storage', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-drives-unit-'));
    const file = path.join(scratch, 'chunk.bin');
    const bytes = crypto.randomBytes(2 * MIB + 5);
    fs.writeFileSync(file, bytes);
    after(() => fs.rmSync(scratch, { recursive: true, force: true }));

    for (const type of ['gdrive', 'dropbox', 'onedrive']) {
        it(`${type}: stores, checks, reads and deletes, and says when a file is gone`, async () => {
            const drives = await startFakeDrives();
            try {
                const client = driveClient(type, drives);
                const sent = await client.sendFile(file);
                assert.ok(sent.fileId && sent.messageId === sent.fileId);
                assert.equal(drives.files[type].size, 1);
                assert.equal((await client.getFileInfo(sent.fileId)).file_size, bytes.length);
                assert.ok((await client.downloadFile(sent.fileId)).equals(bytes));
                assert.equal(drives.tokens.size, 1, 'one access token was enough for every call');

                const quota = await client.quota();
                assert.ok(quota.total > quota.used && quota.used > 0);

                assert.equal(await client.deleteMessage(sent.messageId), true);
                await assert.rejects(() => client.getFileInfo(sent.fileId), error => error.response?.status === 404);
                assert.equal(await client.deleteMessage(sent.messageId), true, 'deleting twice is fine');
            } finally {
                await drives.close();
            }
        });
    }

    it('refuses a wrong refresh token without storing anything', async () => {
        const drives = await startFakeDrives();
        try {
            const client = driveClient('dropbox', drives, { refreshToken: 'rt-stolen' });
            await assert.rejects(() => client.sendFile(file), /Signing in to the drive failed/);
            assert.equal(drives.files.dropbox.size, 0);
        } finally {
            await drives.close();
        }
    });

    it('retries a busy service', async () => {
        const drives = await startFakeDrives();
        try {
            const client = driveClient('onedrive', drives);
            await client.sendFile(file); // gets the token first
            drives.failNext(2);
            const sent = await client.sendFile(file);
            assert.equal(drives.files.onedrive.size, 2);
            assert.ok(sent.fileId);
        } finally {
            await drives.close();
        }
    });

    it('describes a drive without any secret', () => {
        assert.equal(describeStorage({ type: 'gdrive', storage: {}, botToken: '{"refreshToken":"shh"}' }), 'Google Drive');
    });
});

describe('Signing in', () => {
    it('device flow waits until the code is approved and returns the refresh token', async () => {
        const drives = await startFakeDrives();
        try {
            const shown = [];
            const token = await deviceLogin({
                deviceUrl: `${drives.url}/device/code`, tokenUrl: `${drives.url}/token`,
                clientId: 'my-app', clientSecret: 'my-secret', scope: 'x',
                onCode: shown.push.bind(shown), sleep: async () => {}
            });
            assert.equal(token, 'rt-ok');
            assert.deepEqual(shown, [{ url: `${drives.url}/activate`, code: 'ABCD-1234' }]);
        } finally {
            await drives.close();
        }
    });

    it('code flow proves the pasted code with the verifier it made', async () => {
        const drives = await startFakeDrives();
        try {
            const { url, verifier } = pkceStart({ authorizeUrl: `${drives.url}/authorize`, clientId: 'my-app' });
            assert.match(url, /code_challenge_method=S256/);
            assert.match(url, /token_access_type=offline/);
            await fetch(url);
            assert.equal(await pkceFinish({ tokenUrl: `${drives.url}/token`, clientId: 'my-app', code: 'pasted-code', verifier }), 'rt-ok');
            await assert.rejects(() => pkceFinish({ tokenUrl: `${drives.url}/token`, clientId: 'my-app', code: 'pasted-code', verifier: 'wrong' }), /Signing in failed/);
        } finally {
            await drives.close();
        }
    });
});

/** What a browser does: open the sign-in page, then follow the redirect back to the address in it. */
async function approve(url, { state, code = 'pasted-code' } = {}) {
    const address = new URL(url);
    await fetch(address);
    const back = new URL(address.searchParams.get('redirect_uri'));
    back.searchParams.set('code', code);
    back.searchParams.set('state', state ?? address.searchParams.get('state'));
    return fetch(back);
}

describe('Browser sign-in', () => {
    it('catches the redirect on this computer, ignores strangers, and trades the code with the verifier it made', async () => {
        const drives = await startFakeDrives();
        try {
            let shown;
            const done = browserLogin({
                authorizeUrl: `${drives.url}/authorize`, tokenUrl: `${drives.url}/token`, clientId: 'my-app', clientSecret: 'my-secret',
                scope: 'x', extra: { access_type: 'offline' }, onUrl: info => { shown = info; }
            });
            while (!shown) await new Promise(resolve => setTimeout(resolve, 10));
            assert.match(shown.redirectUri, /^http:\/\/127\.0\.0\.1:\d+$/);
            const address = new URL(shown.url);
            assert.equal(address.searchParams.get('code_challenge_method'), 'S256');
            assert.equal(address.searchParams.get('access_type'), 'offline');

            const stranger = await approve(shown.url, { state: 'not-the-one' });
            assert.equal(stranger.status, 400, 'a redirect with another state is refused');
            assert.equal((await fetch(`${shown.redirectUri}/favicon.ico`)).status, 404);
            const good = await approve(shown.url);
            assert.equal(good.status, 200);
            assert.match(await good.text(), /Signed in/);
            assert.equal(await done, 'rt-ok');
        } finally {
            await drives.close();
        }
    });

    it('says so when the person refuses, and gives up when nobody answers', async () => {
        const drives = await startFakeDrives();
        try {
            await assert.rejects(browserLogin({
                authorizeUrl: `${drives.url}/authorize`, tokenUrl: `${drives.url}/token`, clientId: 'my-app', scope: 'x',
                onUrl: async ({ url, redirectUri }) => {
                    const state = new URL(url).searchParams.get('state');
                    await fetch(`${redirectUri}/?error=access_denied&error_description=You%20said%20no&state=${state}`);
                }
            }), /Signing in was refused: You said no/);
            await assert.rejects(browserLogin({
                authorizeUrl: `${drives.url}/authorize`, tokenUrl: `${drives.url}/token`, clientId: 'my-app', scope: 'x', timeoutMs: 100, onUrl() {}
            }), /Nobody approved the sign-in/);
        } finally {
            await drives.close();
        }
    });

    it('says so when the fixed port is taken', async () => {
        const blocker = net.createServer();
        await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
        const port = blocker.address().port;
        try {
            await assert.rejects(browserLogin({
                authorizeUrl: 'http://127.0.0.1:9/authorize', tokenUrl: 'http://127.0.0.1:9/token', clientId: 'my-app', scope: 'x', port, onUrl() {}
            }), new RegExp(`Port ${port} is already in use`));
        } finally {
            await new Promise(resolve => blocker.close(resolve));
        }
    });
});

describe('The sign-in choices of tas bot add-storage', { timeout: 120_000 }, () => {
    async function withVault(run, options) {
        const api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' } });
        const drives = await startFakeDrives(options);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-signin-'));
        const env = { ...process.env, TAS_DATA_DIR: path.join(root, 'home'), TAS_PASSWORD: PASSWORD, NO_COLOR: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
        const tas = (...args) => new Promise(resolve => {
            const child = spawn(process.execPath, [CLI, ...args], { env });
            let output = '';
            let approved = false;
            const look = async () => {
                const found = !approved && /(https?:\/\/\S+redirect_uri=\S+)/.exec(output);
                if (found) { approved = true; await approve(found[1]); }
            };
            for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; look().catch(() => {}); });
            child.on('close', code => resolve({ code, output }));
        });
        try {
            assert.equal((await tas('init', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url)).code, 0);
            await run({ tas, drives, home: path.join(root, 'home') });
        } finally {
            await api.close();
            await drives.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
    const common = drives => ['--client-id', 'my-app.apps.googleusercontent.com', '--client-secret', 'my-secret', '--token-url', `${drives.url}/token`,
        '--device-url', `${drives.url}/device/code`, '--auth-url', `${drives.url}/authorize`];

    it('falls back to the browser when Google refuses the code sign-in for this kind of client', async () => {
        await withVault(async ({ tas, drives }) => {
            const added = await tas('bot', 'add-storage', 'gdrive', ...common(drives), '--api-base', `${drives.url}/gdrive`);
            assert.equal(added.code, 0, added.output);
            assert.match(added.output, /would not start the code sign-in for this app/);
            assert.match(added.output, /Only clients of type/);
            assert.match(added.output, /Desktop app/);
            assert.match(added.output, /Added Google Drive/);
            assert.equal(drives.files.gdrive.size, 0, 'the test file is gone');
        }, { rejectDevice: true });
    });

    it('does not fall back when you asked for the code sign-in, and says what it needs', async () => {
        await withVault(async ({ tas, drives }) => {
            const added = await tas('bot', 'add-storage', 'gdrive', ...common(drives), '--login', 'device', '--api-base', `${drives.url}/gdrive`);
            assert.notEqual(added.code, 0);
            assert.match(added.output, /Only clients of type/);
            const dropbox = await tas('bot', 'add-storage', 'dropbox', ...common(drives), '--login', 'device');
            assert.match(dropbox.output, /Dropbox has no code-at-a-web-page sign-in/);
            const wrong = await tas('bot', 'add-storage', 'onedrive', ...common(drives), '--login', 'sideways');
            assert.match(wrong.output, /--login must be browser, device or code/);
        }, { rejectDevice: true });
    });

    for (const [type, apiPath] of [['onedrive', 'onedrive'], ['dropbox', 'dropbox'], ['gdrive', 'gdrive']]) {
        it(`${type}: --login browser signs in through a link and adds the drive`, async () => {
            await withVault(async ({ tas, drives, home }) => {
                const added = await tas('bot', 'add-storage', type, ...common(drives), '--login', 'browser', '--redirect-port', '0', '--api-base', `${drives.url}/${apiPath}`);
                assert.equal(added.code, 0, added.output);
                assert.match(added.output, /Open this link in a browser on this computer/);
                assert.match(added.output, type === 'gdrive' ? /Desktop app/ : type === 'onedrive' ? /http:\/\/localhost as a redirect address/ : /Dropbox app must list http:\/\/localhost:\d+\/ as a redirect address/);
                const config = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
                assert.ok(!config.includes('rt-ok') && !config.includes('my-secret'), 'no token or secret in config.json');
                const list = await tas('bot', 'list');
                assert.match(list.output, type === 'gdrive' ? /Google Drive/ : type === 'dropbox' ? /Dropbox/ : /OneDrive/);
            });
        });
    }
});

describe('A vault across Telegram, Google Drive, Dropbox and OneDrive', { timeout: 300_000 }, () => {
    it('spreads one file over all four, reads it back, proves it, and reports the space', async () => {
        const api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' } });
        const drives = await startFakeDrives();
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-drives-'));
        try {
            const home = path.join(root, 'home');
            const tas = (...args) => new Promise(resolve => {
                execFile(process.execPath, [CLI, ...args], {
                    env: { ...process.env, TAS_DATA_DIR: home, TAS_PASSWORD: PASSWORD, NO_COLOR: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', TAS_CLIENT_ID: 'my-app.apps.googleusercontent.com', TAS_CLIENT_SECRET: 'my-secret' },
                    maxBuffer: 50 * MIB
                }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
            });

            assert.equal((await tas('init', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url)).code, 0);

            const noId = await new Promise(resolve => execFile(process.execPath, [CLI, 'bot', 'add-storage', 'gdrive', '--refresh-token', 'rt-ok'], {
                env: { ...process.env, TAS_DATA_DIR: home, TAS_PASSWORD: PASSWORD, NO_COLOR: '1', TAS_CLIENT_ID: '' }
            }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr })));
            assert.notEqual(noId.code, 0);
            assert.match(noId.output, /needs --client-id/);

            const slipped = await tas('bot', 'add-storage', 'gdrive', '--client-id', 'GOCSPX-not-an-id', '--client-secret', 'x', '--refresh-token', 'rt-ok');
            assert.notEqual(slipped.code, 0);
            assert.match(slipped.output, /does not look like a Google Drive client ID/);

            for (const [type, base] of [['gdrive', `${drives.url}/gdrive`], ['dropbox', `${drives.url}/dropbox`], ['onedrive', `${drives.url}/onedrive`]]) {
                const added = await tas('bot', 'add-storage', type, '--refresh-token', 'rt-ok', '--api-base', base, '--token-url', `${drives.url}/token`);
                assert.equal(added.code, 0, added.output);
            }
            const config = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
            assert.ok(!config.includes('rt-ok') && !config.includes('my-secret'), 'no token or secret in config.json');
            assert.ok([...Object.values(drives.files)].every(map => map.size === 0), 'the probe files are gone');

            const source = path.join(root, 'big.bin');
            fs.writeFileSync(source, crypto.randomBytes(70 * MIB));
            const pushed = await tas('push', source);
            assert.equal(pushed.code, 0, pushed.output);
            const inTelegram = api.documents().filter(message => message.caption?.startsWith('tas:c1')).length;
            assert.ok(inTelegram >= 1 && drives.files.gdrive.size >= 1 && drives.files.dropbox.size >= 1 && drives.files.onedrive.size >= 1, 'every place holds a chunk');
            assert.equal(inTelegram + drives.files.gdrive.size + drives.files.dropbox.size + drives.files.onedrive.size, 4);

            const out = path.join(root, 'back.bin');
            const pulled = await tas('pull', 'big.bin', '-o', out);
            assert.equal(pulled.code, 0, pulled.output);
            assert.ok(fs.readFileSync(out).equals(fs.readFileSync(source)));
            assert.equal((await tas('verify', '--deep')).code, 0);
            assert.equal((await tas('drill', '--json', '--census')).code, 0);

            const space = await tas('bot', 'space');
            assert.equal(space.code, 0, space.output);
            assert.match(space.output, /Google Drive, 3\.0 GB used of 15\.0 GB/);
            assert.match(space.output, /Dropbox, 1\.0 GB used of 2\.0 GB/);
            assert.match(space.output, /OneDrive, 2\.0 GB used of 5\.0 GB/);
            assert.match(space.output, /22\.0 GB of stated space in the pool/);

            const list = await tas('bot', 'list');
            assert.match(list.output, /Google Drive/);
            assert.match(list.output, /Dropbox/);
            assert.match(list.output, /OneDrive/);
            assert.equal(api.documents().filter(message => message.caption === 'tas:m1').length, 1, 'the recovery point stays one message in Telegram');

            drives.files.dropbox.clear();
            const damaged = await tas('verify');
            assert.match(damaged.output, /a chunk is gone from where it was stored/i, 'a file deleted from Dropbox is noticed');
        } finally {
            await api.close();
            await drives.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
