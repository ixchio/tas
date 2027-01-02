/**
 * The app id and secret of a drive sign-in: taken from flags, the environment or a
 * question, and checked before anything else, so a paste that slipped shows up at once.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { collectApp } from '../src/storage/app-keys.js';
import { DRIVE_PROVIDERS } from '../src/storage/drives.js';

const ID = '137574383582-abc.apps.googleusercontent.com';
const SECRET = 'GOCSPX-abcdef';
const never = async () => { throw new Error('should not ask'); };

describe('Collecting the app id and secret', () => {
    it('takes them from flags or the environment, trimmed', async () => {
        const fromFlags = await collectApp({ provider: DRIVE_PROVIDERS.gdrive, options: { clientId: ` ${ID} `, clientSecret: SECRET }, askText: never, askHidden: never });
        assert.deepEqual(fromFlags, { clientId: ID, clientSecret: SECRET });
        const fromEnv = await collectApp({ provider: DRIVE_PROVIDERS.gdrive, env: { TAS_CLIENT_ID: ID, TAS_CLIENT_SECRET: SECRET }, askText: never, askHidden: never });
        assert.deepEqual(fromEnv, { clientId: ID, clientSecret: SECRET });
    });

    it('asks for what is missing when a person is at the keyboard, and only then', async () => {
        const asked = [];
        const app = await collectApp({
            provider: DRIVE_PROVIDERS.gdrive, interactive: true,
            askText: async (message, validate) => { asked.push([message, validate]); return ID; },
            askHidden: async (message, validate) => { asked.push([message, validate]); return SECRET; }
        });
        assert.deepEqual(app, { clientId: ID, clientSecret: SECRET });
        assert.deepEqual(asked.map(([message]) => message), ['Google Drive client ID', 'Google Drive client secret']);

        // The questions refuse the mix-up themselves, so a wrong paste is asked again on the spot.
        const [, checkId] = asked[0];
        const [, checkSecret] = asked[1];
        assert.equal(checkId(ID), true);
        assert.match(checkId(SECRET), /does not look like a Google Drive client ID/);
        assert.equal(checkId(''), 'Required');
        assert.equal(checkSecret(SECRET), true);
        assert.match(checkSecret(ID), /That is the client ID/);
        assert.match(checkSecret('two words'), /no spaces/);

        await assert.rejects(collectApp({ provider: DRIVE_PROVIDERS.gdrive, interactive: false, askText: never, askHidden: never }), /needs --client-id/);
        await assert.rejects(collectApp({ provider: DRIVE_PROVIDERS.gdrive, options: { clientId: ID }, askText: never, askHidden: never }), /needs --client-secret as well/);
    });

    it('stops a paste that slipped by one line before the password is asked', async () => {
        await assert.rejects(collectApp({ provider: DRIVE_PROVIDERS.gdrive, options: { clientId: SECRET, clientSecret: ID }, askText: never, askHidden: never }),
            /does not look like a Google Drive client ID/);
        await assert.rejects(collectApp({ provider: DRIVE_PROVIDERS.gdrive, options: { clientId: ID, clientSecret: ID }, askText: never, askHidden: never }),
            /That is the client ID/);
    });

    it('asks only for the id where no secret is needed, and not at all when a token is given', async () => {
        const asked = [];
        const app = await collectApp({
            provider: DRIVE_PROVIDERS.onedrive, interactive: true,
            askText: async message => { asked.push(message); return 'abc-123'; }, askHidden: never
        });
        assert.deepEqual(app, { clientId: 'abc-123', clientSecret: undefined });
        assert.deepEqual(asked, ['OneDrive client ID']);
        await assert.rejects(collectApp({ provider: DRIVE_PROVIDERS.dropbox, options: { refreshToken: 'rt' }, interactive: true, askText: never, askHidden: never }), /needs --client-id/);
    });
});
