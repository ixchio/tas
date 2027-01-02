/**
 * A drive's sign-in can end (Google gives an app that is still in Testing 7 days, a person can
 * revoke it, an app's secret can be replaced). tas has to say so in words a person can act on,
 * and `tas bot relogin` has to renew the sign-in under the same ID so that what is stored there
 * is readable again, without making a second storage.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeBotApi } from './helpers/fake-bot-api.js';
import { startFakeDrives } from './helpers/fake-drives.js';
import { StorageClient } from '../src/storage/client.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const PASSWORD = 'correct horse battery';
const TOKEN = '123:abc';
const MIB = 1024 * 1024;
const flat = text => text.replace(/\s+/g, ' ');

/** What a browser does: open the sign-in page, then follow the redirect back to the address in it. */
async function approve(url) {
    const address = new URL(url);
    await fetch(address);
    const back = new URL(address.searchParams.get('redirect_uri'));
    back.searchParams.set('code', 'pasted-code');
    back.searchParams.set('state', address.searchParams.get('state'));
    return fetch(back);
}

describe('A drive whose sign-in has ended', () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-ended-'));
    const file = path.join(scratch, 'chunk.bin');
    fs.writeFileSync(file, crypto.randomBytes(1024));
    after(() => fs.rmSync(scratch, { recursive: true, force: true }));

    const clientFor = drives => new StorageClient({
        id: 'gdrive', type: 'gdrive',
        storage: { apiBase: `${drives.url}/gdrive`, tokenUrl: `${drives.url}/token` },
        botToken: JSON.stringify({ clientId: 'my-app', clientSecret: 'my-secret', refreshToken: 'rt-ok' })
    });

    it('says what to run when Google ended the sign-in, for every kind of request', async () => {
        const drives = await startFakeDrives();
        try {
            const client = clientFor(drives);
            assert.ok((await client.sendFile(file)).fileId, 'it works before the sign-in ends');
            drives.endSignIns();
            // Each request comes from a fresh client, as each tas command is a fresh process: a token it
            // already holds would keep working for its hour, and it is the next sign-in that fails.
            for (const action of [client => client.getFileInfo('x'), client => client.downloadFile('x'), client => client.quota(), client => client.sendFile(file)]) {
                await assert.rejects(() => action(clientFor(drives)), error => {
                    const message = flat(error.message);
                    return error.signInEnded === 'grant'
                        && /The sign-in to Google Drive has ended\. Run `tas bot relogin gdrive` to sign in again/.test(message)
                        && /Token has been expired or revoked/.test(message);
                });
            }
        } finally {
            await drives.close();
        }
    });

    it('says what to run when the app ID or secret is no longer accepted', async () => {
        const drives = await startFakeDrives();
        try {
            const client = clientFor(drives);
            drives.rejectApp();
            await assert.rejects(() => client.quota(), error => error.signInEnded === 'app' && /tas bot relogin gdrive --new-app/.test(flat(error.message)));
        } finally {
            await drives.close();
        }
    });

    it('leaves other failures alone', async () => {
        const drives = await startFakeDrives();
        try {
            const client = clientFor(drives);
            await assert.rejects(() => client.getFileInfo('not-there'), error => error.response?.status === 404 && !error.signInEnded && !/relogin/.test(error.message));
        } finally {
            await drives.close();
        }
    });
});

describe('tas bot relogin', { timeout: 240_000 }, () => {
    async function withVault(run) {
        const api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' } });
        const drives = await startFakeDrives();
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-relogin-'));
        const home = path.join(root, 'home');
        const env = { ...process.env, TAS_DATA_DIR: home, TAS_PASSWORD: PASSWORD, NO_COLOR: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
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
            await run({ tas, drives, home, root });
        } finally {
            await api.close();
            await drives.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
    const addGoogle = (tas, drives, ...more) => tas('bot', 'add-storage', 'gdrive',
        '--client-id', 'my-app.apps.googleusercontent.com', '--client-secret', 'my-secret',
        '--token-url', `${drives.url}/token`, '--api-base', `${drives.url}/gdrive`, ...more);
    const signInAgain = (drives, ...more) => ['bot', 'relogin', 'gdrive', '--login', 'browser', '--redirect-port', '0', '--auth-url', `${drives.url}/authorize`, ...more];

    it('renews the sign-in under the same ID, so what is stored there is readable again', async () => {
        await withVault(async ({ tas, drives, home, root }) => {
            const added = await addGoogle(tas, drives, '--refresh-token', 'rt-ok');
            assert.equal(added.code, 0, added.output);
            const source = path.join(root, 'two-chunks.bin');
            fs.writeFileSync(source, crypto.randomBytes(24 * MIB));
            const pushed = await tas('push', source);
            assert.equal(pushed.code, 0, pushed.output);
            assert.equal(drives.files.gdrive.size, 1, 'one of the two chunks went to Drive');

            drives.endSignIns();
            const out = path.join(root, 'back.bin');
            const failed = await tas('pull', 'two-chunks.bin', '-o', out);
            assert.notEqual(failed.code, 0);
            assert.match(flat(failed.output), /Run `tas bot relogin gdrive` to sign in again/);
            const space = await tas('bot', 'space');
            assert.match(flat(space.output), /gdrive: could not read its space \(The sign-in to Google Drive has ended\. Run `tas bot relogin gdrive`/);

            const renewed = await tas(...signInAgain(drives));
            assert.equal(renewed.code, 0, renewed.output);
            assert.match(flat(renewed.output), /Signed in again to Google Drive as "gdrive"/);
            assert.match(flat(renewed.output), /What tas stored there is readable again/);
            assert.match(flat(renewed.output), /The Google client must be the "Desktop app" type/);
            assert.equal(drives.files.gdrive.size, 1, 'the test file it stored was deleted again, the chunk is still there');

            const pulled = await tas('pull', 'two-chunks.bin', '-o', out);
            assert.equal(pulled.code, 0, pulled.output);
            assert.ok(fs.readFileSync(out).equals(fs.readFileSync(source)), 'the file is back, byte for byte');
            const config = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
            assert.ok(!config.includes('rt-2') && !config.includes('my-secret'), 'the new sign-in is stored encrypted');
            const list = await tas('bot', 'list');
            assert.ok(!/gdrive-2/.test(list.output), 'no second storage was made');
        });
    });

    it('does not accept a sign-in that cannot see what is stored there, unless you insist', async () => {
        await withVault(async ({ tas, drives, root }) => {
            assert.equal((await addGoogle(tas, drives, '--refresh-token', 'rt-ok')).code, 0);
            const source = path.join(root, 'two-chunks.bin');
            fs.writeFileSync(source, crypto.randomBytes(24 * MIB));
            assert.equal((await tas('push', source)).code, 0);
            assert.equal(drives.files.gdrive.size, 1);

            // Google ends the sign-in, and the person signs in with another account: an empty drive.
            drives.endSignIns();
            drives.files.gdrive.clear();
            const wrong = await tas(...signInAgain(drives));
            assert.notEqual(wrong.code, 0);
            assert.match(flat(wrong.output), /The new sign-in cannot see the chunks tas stored in "gdrive"/);
            assert.match(flat(wrong.output), /another account, or another app/);
            const still = await tas('bot', 'space');
            assert.match(flat(still.output), /Run `tas bot relogin gdrive`/, 'the old sign-in was not replaced');

            const forced = await tas(...signInAgain(drives, '--force'));
            assert.equal(forced.code, 0, forced.output);
            assert.match(flat(forced.output), /Signed in again to Google Drive as "gdrive"/);
            const space = await tas('bot', 'space');
            assert.match(space.output, /Google Drive, 3\.0 GB used of 15\.0 GB/);
        });
    });

    it('takes a new app ID and secret after the old ones stopped working', async () => {
        await withVault(async ({ tas, drives }) => {
            assert.equal((await addGoogle(tas, drives, '--refresh-token', 'rt-ok')).code, 0);
            drives.rejectApp();
            const space = await tas('bot', 'space');
            assert.match(flat(space.output), /Run `tas bot relogin gdrive --new-app` to enter them again/);

            const slipped = await tas('bot', 'relogin', 'gdrive', '--client-id', 'GOCSPX-not-an-id', '--client-secret', 'x', '--refresh-token', 'rt-ok');
            assert.notEqual(slipped.code, 0);
            assert.match(slipped.output, /does not look like a Google Drive client ID/);

            drives.acceptApp();
            const renewed = await tas('bot', 'relogin', 'gdrive', '--client-id', 'another.apps.googleusercontent.com', '--client-secret', 'another-secret', '--refresh-token', 'rt-ok');
            assert.equal(renewed.code, 0, renewed.output);
            assert.match(flat(renewed.output), /This is a different app ID than before/);
            assert.match(flat(renewed.output), /Signed in again to Google Drive as "gdrive"/);
            assert.match(flat(renewed.output), /Nothing is stored there yet/);
            const after = await tas('bot', 'space');
            assert.match(after.output, /Google Drive, 3\.0 GB used of 15\.0 GB/);
        });
    });

    it('says what it cannot do', async () => {
        await withVault(async ({ tas, drives }) => {
            const none = await tas('bot', 'relogin');
            assert.notEqual(none.code, 0);
            assert.match(flat(none.output), /No Google Drive, OneDrive or Dropbox storage is configured/);

            const telegram = await tas('bot', 'relogin', 'primary');
            assert.match(flat(telegram.output), /"primary" is a Telegram bot\. For a new token run `tas bot set-token primary`/);
            const unknown = await tas('bot', 'relogin', 'nope');
            assert.match(flat(unknown.output), /Unknown storage ID: nope/);

            assert.equal((await addGoogle(tas, drives, '--refresh-token', 'rt-ok')).code, 0);
            assert.equal((await tas('bot', 'add-storage', 'folder', '--path', path.join(os.tmpdir(), `tas-relogin-folder-${process.pid}`), '--name', 'usb')).code, 0);
            const folder = await tas('bot', 'relogin', 'usb');
            assert.match(flat(folder.output), /"usb" has no sign-in to renew/);

            assert.equal((await addGoogle(tas, drives, '--refresh-token', 'rt-ok', '--name', 'second')).code, 0);
            const several = await tas('bot', 'relogin');
            assert.match(flat(several.output), /Several drives are configured \(gdrive, second\)\. Say which one: tas bot relogin <id>/);
            fs.rmSync(path.join(os.tmpdir(), `tas-relogin-folder-${process.pid}`), { recursive: true, force: true });
        });
    });
});
