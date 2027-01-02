/**
 * The whole story through the real command line, against a fake Telegram:
 * store files, prove the vault from a bot token alone, lose the computer,
 * recover on an empty one, then damage the chat and watch the drill notice.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeBotApi } from './helpers/fake-bot-api.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const PASSWORD = 'correct horse battery';
const TOKEN = '123:abc';

describe('Proving and recovering a vault from the command line', { timeout: 120_000 }, () => {
    let api;
    let root;
    let home;
    let fresh;
    let notes;
    let big;

    const tas = (dir, ...args) => new Promise(resolve => {
        execFile(process.execPath, [CLI, ...args], {
            env: { ...process.env, TAS_DATA_DIR: dir, TAS_PASSWORD: PASSWORD, NO_COLOR: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
            maxBuffer: 50 * 1024 * 1024
        }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr, stdout }));
    });
    const drill = async (dir, ...args) => {
        const result = await tas(dir, 'drill', '--json', ...args);
        return { code: result.code, json: JSON.parse(result.stdout), output: result.output };
    };
    const chunkMessages = () => api.documents().filter(document => document.caption?.startsWith('tas:c1'));

    before(async () => {
        api = await startFakeBotApi({ bots: { [TOKEN]: 'tas_bot' } });
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'tas-cli-proof-'));
        home = path.join(root, 'home');
        fresh = path.join(root, 'fresh');
        notes = path.join(root, 'notes.txt');
        big = path.join(root, 'big.bin');
        fs.writeFileSync(notes, 'hello vault\n'.repeat(500));
        fs.writeFileSync(big, crypto.randomBytes(20 * 1024 * 1024));
    });
    after(async () => {
        await api.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('stores files and pins one recovery point that names no file', async () => {
        const init = await tas(home, 'init', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url);
        assert.equal(init.code, 0, init.output);
        for (const file of [notes, big]) {
            const pushed = await tas(home, 'push', file);
            assert.equal(pushed.code, 0, pushed.output);
        }
        assert.equal(chunkMessages().length, 3, 'the big file takes two chunks');
        assert.equal(api.pinCount(), 1, 'only the newest recovery point stays pinned');
        assert.equal(api.pinnedMessage().caption, 'tas:m1');
        assert.equal(api.documents().filter(document => document.caption === 'tas:m1').length, 1, 'older ones were removed');

        const status = JSON.parse((await tas(home, 'status', '--json')).stdout);
        assert.equal(status.remoteManifest.pinned, true);
        assert.equal(status.remoteManifest.fingerprints, 3);
        assert.equal(status.proof, null, 'nothing has been drilled yet');
    });

    it('says when a saved recovery point is pinned', async () => {
        const saved = await tas(home, 'index', 'backup');
        assert.equal(saved.code, 0, saved.output);
        assert.match(saved.output, /published \(2 files, 3 chunks\), pinned in the chat/);
        assert.equal(api.pinCount(), 1);
        assert.equal(api.documents().filter(document => document.caption === 'tas:m1').length, 1);
    });

    it('drills: a sample, a census, and a rebuild from nothing that opens a file', async () => {
        const { code, json } = await drill(home, '--chunks', '5', '--census', '--from-zero');
        assert.equal(code, 0);
        assert.equal(json.ok, true);
        assert.equal(json.biopsy.verified, 3);
        assert.deepEqual(json.census, { checked: 3, alive: 3, missing: 0, unreachable: 0 });
        assert.equal(json.zero.files, 2);
        assert.equal(json.zero.opened.filename, 'notes.txt');
        assert.deepEqual(json.zero.notInRecovery, []);
        assert.deepEqual(json.proof.bound, { damaged: 0, fraction: 0, exact: true });

        const status = JSON.parse((await tas(home, 'status', '--json')).stdout);
        assert.equal(status.proof.chunksInTrouble, 0);
        assert.equal(status.proof.fingerprinted, 3);
        const doctor = await tas(home, 'doctor');
        assert.match(doctor.output, /Recovery point pinned in the chat/);
        assert.match(doctor.output, /Last drill just now, nothing wrong found/);
    });

    it('recovers on an empty machine from the token and password, and the files are identical', async () => {
        const recovered = await tas(fresh, 'recover', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url);
        assert.equal(recovered.code, 0, recovered.output);
        assert.match(recovered.output, /2 files, 3 chunks/);
        assert.match(recovered.output, /3 fingerprints/);

        const refused = await tas(fresh, 'recover', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url);
        assert.equal(refused.code, 1, 'an existing vault is never overwritten without --force');
        assert.match(refused.output, /--force/);

        const out = path.join(root, 'out');
        fs.mkdirSync(out);
        for (const [name, source] of [['notes.txt', notes], ['big.bin', big]]) {
            const pulled = await tas(fresh, 'pull', name, '-o', path.join(out, name));
            assert.equal(pulled.code, 0, pulled.output);
            assert.ok(fs.readFileSync(path.join(out, name)).equals(fs.readFileSync(source)), name);
        }
        const { code, json } = await drill(fresh, '--chunks', '5');
        assert.equal(code, 0);
        assert.equal(json.biopsy.verified, 3, 'the recovered vault keeps the fingerprints');
    });

    it('refuses a wrong password and a chat with nothing pinned, and writes nothing', async () => {
        const empty = path.join(root, 'empty');
        const wrong = await tas(empty, 'recover', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url, '-p', 'not the password');
        assert.equal(wrong.code, 1);
        assert.match(wrong.output, /Wrong password/);
        assert.ok(!fs.existsSync(path.join(empty, 'config.json')));

        const saved = new Map(api.state.pinned);
        api.state.pinned.clear();
        const unpinned = await tas(empty, 'recover', '--token', TOKEN, '--chat', String(api.user.id), '--api-url', api.url);
        assert.equal(unpinned.code, 1);
        assert.match(unpinned.output, /Nothing is pinned/);
        assert.ok(!fs.existsSync(path.join(empty, 'config.json')));

        // The drill is what notices that the recovery point went missing, before anyone needs it.
        const missing = await drill(home, '--chunks', '0', '--from-zero');
        assert.equal(missing.code, 1);
        assert.equal(missing.json.problems, 1);
        assert.match(missing.json.zero.error, /Nothing is pinned/);
        const spoken = await tas(home, 'drill', '--chunks', '0', '--from-zero');
        assert.equal(spoken.code, 1);
        assert.match(spoken.output, /the recovery point could not be rebuilt/);
        assert.ok(!/0 chunks in trouble/.test(spoken.output));
        for (const [chat, ids] of saved) api.state.pinned.set(chat, ids);
    });

    it('notices a damaged chunk and a lost one, says so with counts only, and exits 1', async () => {
        const [first, , last] = chunkMessages();
        api.corrupt(first.message_id);
        api.forget(last.message_id);
        const before = api.state.texts.length;

        const { code, json, output } = await drill(fresh, '--chunks', '50', '--census', '--notify');
        assert.equal(code, 1, output);
        assert.equal(json.ok, false);
        assert.equal(json.census.missing, 1);
        assert.equal(json.biopsy.failed, 1);
        assert.equal(json.problems, 2);
        assert.ok(json.files.length >= 1);
        assert.equal(json.notified, true);

        const sent = api.state.texts.slice(before);
        assert.equal(sent.length, 1);
        assert.match(sent[0].text, /tas drill found a problem: 2 chunks gone or changed/);
        assert.ok(!/notes|big\.bin/.test(sent[0].text), 'Telegram is never told a file name');
        assert.notEqual(sent[0].silent, 'true', 'a problem may make a sound');

        const again = await drill(fresh, '--chunks', '0');
        assert.equal(again.code, 1, 'a problem stays a problem until it is repaired');

        const history = JSON.parse((await tas(fresh, 'drill', '--history', '--json')).stdout);
        assert.equal(history.audits[0].problems, 2);
        assert.equal(history.summary.standing, 2);
    });
});
