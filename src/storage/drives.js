/**
 * Cloud drives as storage: Google Drive, Dropbox and OneDrive.
 *
 * Each one only ever sees encrypted chunks, and tas asks for the narrowest access
 * the service offers: files tas made itself (Google Drive), the app's own folder
 * (Dropbox, OneDrive). Each backend has the same five calls as S3 and folders:
 * put, get, head, delete and (new) quota.
 */

import fs from 'fs';
import { Readable } from 'stream';
import { TokenSource, httpError } from './oauth.js';

export const DRIVE_PROVIDERS = {
    gdrive: {
        label: 'Google Drive',
        scope: 'https://www.googleapis.com/auth/drive.file',
        deviceUrl: 'https://oauth2.googleapis.com/device/code',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        apiBase: 'https://www.googleapis.com',
        // A "Desktop app" client accepts any port on a loopback address.
        loopback: { host: '127.0.0.1', extra: { access_type: 'offline', prompt: 'consent' } },
        clientIdPattern: /\.apps\.googleusercontent\.com$/,
        clientIdEnds: '.apps.googleusercontent.com',
        flow: 'device',
        needsSecret: true
    },
    onedrive: {
        label: 'OneDrive',
        scope: 'Files.ReadWrite.AppFolder offline_access',
        deviceUrl: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode',
        authorizeUrl: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize',
        tokenUrl: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
        apiBase: 'https://graph.microsoft.com/v1.0',
        // Register http://localhost under "Mobile and desktop applications"; Microsoft ignores the port.
        loopback: { host: 'localhost', extra: {} },
        flow: 'device',
        needsSecret: false
    },
    dropbox: {
        label: 'Dropbox',
        authorizeUrl: 'https://www.dropbox.com/oauth2/authorize',
        tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
        apiBase: 'https://api.dropboxapi.com',
        contentBase: 'https://content.dropboxapi.com',
        // Dropbox matches the redirect address exactly, port included, so the port is fixed.
        loopback: { host: 'localhost', port: 53682, path: '/', extra: { token_access_type: 'offline' } },
        flow: 'code',
        needsSecret: false
    }
};

const MAX_SIMPLE_UPLOAD = { dropbox: 150 * 1024 * 1024, onedrive: 250 * 1024 * 1024 };

class DriveBase {
    constructor(type, options, credentials) {
        const provider = DRIVE_PROVIDERS[type];
        if (!credentials.clientId || !credentials.refreshToken) throw new Error(`${provider.label} needs a client id and a refresh token`);
        this.type = type;
        this.provider = provider;
        this.apiBase = (options.apiBase || provider.apiBase).replace(/\/+$/, '');
        this.contentBase = (options.contentBase || provider.contentBase || '').replace(/\/+$/, '');
        this.tokens = new TokenSource({
            tokenUrl: options.tokenUrl || provider.tokenUrl,
            clientId: credentials.clientId,
            clientSecret: credentials.clientSecret,
            refreshToken: credentials.refreshToken,
            scope: type === 'dropbox' ? undefined : provider.scope
        });
    }

    async call(url, { method = 'GET', headers = {}, body, size, action }) {
        const init = { method, headers: { authorization: `Bearer ${await this.tokens.token()}`, ...headers } };
        if (body !== undefined) {
            init.body = body;
            if (body instanceof Readable) { init.duplex = 'half'; init.headers['content-length'] = String(size); }
        }
        const response = await fetch(url, init);
        return { response, action };
    }

    async must(url, options) {
        const { response, action } = await this.call(url, options);
        if (!response.ok) throw httpError(response.status, action, await response.text().catch(() => ''));
        return response;
    }

    stream(filePath) { return fs.createReadStream(filePath); }
}

export class GoogleDrive extends DriveBase {
    constructor(options, credentials) {
        super('gdrive', options, credentials);
        this.nativeIds = true; // Drive names its files; that id is what tas keeps
        this.folderName = options.folderName || 'tas-vault';
        this.folderId = null;
    }

    async folder() {
        if (this.folderId) return this.folderId;
        const q = encodeURIComponent(`name='${this.folderName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
        const found = await (await this.must(`${this.apiBase}/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`, { action: 'Looking for the Drive folder' })).json();
        if (found.files?.length) return (this.folderId = found.files[0].id);
        const made = await (await this.must(`${this.apiBase}/drive/v3/files?fields=id`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, action: 'Creating the Drive folder',
            body: JSON.stringify({ name: this.folderName, mimeType: 'application/vnd.google-apps.folder' })
        })).json();
        return (this.folderId = made.id);
    }

    async put(key, filePath) {
        const size = fs.statSync(filePath).size;
        const parent = await this.folder();
        const start = await this.must(`${this.apiBase}/upload/drive/v3/files?uploadType=resumable&fields=id`, {
            method: 'POST', action: 'Starting the Drive upload',
            headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(size), 'x-upload-content-type': 'application/octet-stream' },
            body: JSON.stringify({ name: key.replace(/^chunks\//, '') + '.tas', parents: [parent] })
        });
        const session = start.headers.get('location');
        if (!session) throw new Error('Google Drive did not give an upload address');
        const done = await fetch(session, {
            method: 'PUT', duplex: 'half',
            headers: { 'content-length': String(size), 'content-type': 'application/octet-stream' },
            body: this.stream(filePath)
        });
        if (!done.ok) throw httpError(done.status, 'Uploading to Drive', await done.text().catch(() => ''));
        return (await done.json()).id;
    }

    async get(id) {
        return Buffer.from(await (await this.must(`${this.apiBase}/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { action: 'Downloading from Drive' })).arrayBuffer());
    }

    async head(id) {
        const info = await (await this.must(`${this.apiBase}/drive/v3/files/${encodeURIComponent(id)}?fields=id,size,trashed`, { action: 'Checking a Drive file' })).json();
        if (info.trashed) throw httpError(404, 'Checking a Drive file', 'it is in the bin');
        return { size: Number(info.size) };
    }

    async delete(id) {
        const { response } = await this.call(`${this.apiBase}/drive/v3/files/${encodeURIComponent(id)}`, { method: 'DELETE', action: 'Deleting from Drive' });
        if (!response.ok && response.status !== 404) throw httpError(response.status, 'Deleting from Drive');
    }

    async quota() {
        const about = await (await this.must(`${this.apiBase}/drive/v3/about?fields=storageQuota`, { action: 'Reading Drive space' })).json();
        const q = about.storageQuota || {};
        return { used: Number(q.usage), total: q.limit ? Number(q.limit) : null };
    }
}

export class Dropbox extends DriveBase {
    constructor(options, credentials) { super('dropbox', options, credentials); }

    async put(key, filePath) {
        const size = fs.statSync(filePath).size;
        if (size > MAX_SIMPLE_UPLOAD.dropbox) throw new Error('Dropbox takes chunks up to 150 MB here. Use a smaller --chunk-size');
        await this.must(`${this.contentBase}/2/files/upload`, {
            method: 'POST', action: 'Uploading to Dropbox', size,
            headers: { 'dropbox-api-arg': JSON.stringify({ path: `/${key}`, mode: 'overwrite', mute: true }), 'content-type': 'application/octet-stream' },
            body: this.stream(filePath)
        });
    }

    async get(key) {
        return Buffer.from(await (await this.must(`${this.contentBase}/2/files/download`, {
            method: 'POST', action: 'Downloading from Dropbox', headers: { 'dropbox-api-arg': JSON.stringify({ path: `/${key}` }) }
        })).arrayBuffer());
    }

    async head(key) {
        const { response } = await this.call(`${this.apiBase}/2/files/get_metadata`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: `/${key}` }), action: 'Checking a Dropbox file'
        });
        if (response.status === 409) throw httpError(404, 'Checking a Dropbox file', 'not found');
        if (!response.ok) throw httpError(response.status, 'Checking a Dropbox file');
        return { size: Number((await response.json()).size) };
    }

    async delete(key) {
        const { response } = await this.call(`${this.apiBase}/2/files/delete_v2`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: `/${key}` }), action: 'Deleting from Dropbox'
        });
        if (!response.ok && response.status !== 409) throw httpError(response.status, 'Deleting from Dropbox');
    }

    async quota() {
        const { response } = await this.call(`${this.apiBase}/2/users/get_space_usage`, { method: 'POST', action: 'Reading Dropbox space' });
        if (!response.ok) throw httpError(response.status, 'Reading Dropbox space');
        const usage = await response.json();
        return { used: Number(usage.used), total: usage.allocation?.allocated ? Number(usage.allocation.allocated) : null };
    }
}

export class OneDrive extends DriveBase {
    constructor(options, credentials) { super('onedrive', options, credentials); }

    item(key) {
        return `${this.apiBase}/me/drive/special/approot:/${key.split('/').map(encodeURIComponent).join('/')}`;
    }

    async put(key, filePath) {
        const size = fs.statSync(filePath).size;
        if (size > MAX_SIMPLE_UPLOAD.onedrive) throw new Error('OneDrive takes chunks up to 250 MB here. Use a smaller --chunk-size');
        await this.must(`${this.item(key)}:/content`, {
            method: 'PUT', action: 'Uploading to OneDrive', size, headers: { 'content-type': 'application/octet-stream' }, body: this.stream(filePath)
        });
    }

    async get(key) {
        return Buffer.from(await (await this.must(`${this.item(key)}:/content`, { action: 'Downloading from OneDrive' })).arrayBuffer());
    }

    async head(key) {
        const info = await (await this.must(this.item(key), { action: 'Checking a OneDrive file' })).json();
        return { size: Number(info.size) };
    }

    async delete(key) {
        const { response } = await this.call(this.item(key), { method: 'DELETE', action: 'Deleting from OneDrive' });
        if (!response.ok && response.status !== 404) throw httpError(response.status, 'Deleting from OneDrive');
    }

    async quota() {
        const drive = await (await this.must(`${this.apiBase}/me/drive?$select=quota`, { action: 'Reading OneDrive space' })).json();
        return { used: Number(drive.quota?.used), total: drive.quota?.total ? Number(drive.quota.total) : null };
    }
}

export function createDrive(type, options, credentials) {
    if (type === 'gdrive') return new GoogleDrive(options, credentials);
    if (type === 'dropbox') return new Dropbox(options, credentials);
    if (type === 'onedrive') return new OneDrive(options, credentials);
    throw new Error(`Unknown drive "${type}"`);
}
