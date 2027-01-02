/**
 * One fake server that speaks just enough of Google Drive, Dropbox, OneDrive and
 * their sign-in to prove tas uses each the way the real ones expect: a bearer token
 * that comes from the refresh token, files that only exist where they were put, and
 * the answers tas relies on (404 for gone, 409 for Dropbox).
 */

import http from 'node:http';
import crypto from 'node:crypto';

export async function startFakeDrives({ rejectDevice = false } = {}) {
    const files = { gdrive: new Map(), dropbox: new Map(), onedrive: new Map() };
    const sessions = new Map();
    const tokens = new Set();
    const log = [];
    let serial = 0;
    let deviceAsks = 0;
    const pkce = { challenge: null, redirect: null };
    const folders = new Map();
    let failNext = 0;
    // Refresh tokens the server still honours. Signing in hands out the current one.
    const validRefresh = new Set(['rt-ok']);
    let issued = 'rt-ok';
    let appRejected = false;
    let renewals = 1;

    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const url = new URL(req.url, `http://${req.headers.host}`);
        const base = `http://${req.headers.host}`;
        const send = (status, data = '', headers = {}) => {
            res.writeHead(status, headers);
            res.end(typeof data === 'object' && !Buffer.isBuffer(data) ? JSON.stringify(data) : data);
        };
        log.push(`${req.method} ${url.pathname}`);

        if (url.pathname === '/device/code' && rejectDevice) {
            return send(401, { error: 'invalid_client', error_description: "Only clients of type 'TVs and Limited Input devices' can use the OAuth 2.0 flow for TV and Limited-Input Device Applications. Please create and use an appropriate client." });
        }
        if (url.pathname === '/device/code') return send(200, { device_code: 'dev-1', user_code: 'ABCD-1234', verification_url: `${base}/activate`, interval: 1, expires_in: 60 });
        if (url.pathname === '/token') {
            const form = new URLSearchParams(body.toString());
            const grant = form.get('grant_type');
            if (grant === 'refresh_token') {
                if (appRejected) return send(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
                if (!validRefresh.has(form.get('refresh_token'))) return send(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
                const token = `at-${++serial}`;
                tokens.add(token);
                return send(200, { access_token: token, expires_in: 3600 });
            }
            if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
                if (++deviceAsks < 2) return send(400, { error: 'authorization_pending' });
                validRefresh.add(issued);
                return send(200, { access_token: 'x', refresh_token: issued, expires_in: 3600 });
            }
            if (grant === 'authorization_code') {
                const challenge = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
                if (form.get('code') !== 'pasted-code' || challenge !== pkce.challenge) return send(400, { error: 'invalid_grant' });
                if ((form.get('redirect_uri') || null) !== pkce.redirect) return send(400, { error: 'redirect_uri_mismatch' });
                validRefresh.add(issued);
                return send(200, { access_token: 'x', refresh_token: issued, expires_in: 3600 });
            }
            return send(400, { error: 'unsupported_grant_type' });
        }
        if (url.pathname === '/authorize') { pkce.challenge = url.searchParams.get('code_challenge'); pkce.redirect = url.searchParams.get('redirect_uri'); return send(200, 'ok'); }

        // Everything below needs a token that came from the refresh token.
        if (!tokens.has((req.headers.authorization || '').replace('Bearer ', '')) && !url.pathname.startsWith('/gdrive/upload-session/')) return send(401, 'no token');
        if (failNext > 0) { failNext--; return send(503, 'busy'); }

        // Google Drive
        if (url.pathname.startsWith('/gdrive/')) {
            const rest = url.pathname.slice('/gdrive'.length);
            if (rest === '/drive/v3/files' && req.method === 'GET') {
                const q = url.searchParams.get('q') || '';
                const name = /name='([^']+)'/.exec(q)?.[1];
                return send(200, { files: folders.has(name) ? [{ id: folders.get(name) }] : [] });
            }
            if (rest === '/drive/v3/files' && req.method === 'POST') {
                const meta = JSON.parse(body.toString());
                const id = `folder-${++serial}`;
                folders.set(meta.name, id);
                return send(200, { id });
            }
            if (rest === '/upload/drive/v3/files' && req.method === 'POST') {
                const meta = JSON.parse(body.toString());
                if (!folders.size || !meta.parents?.length) return send(400, 'no parent');
                const sessionId = `s${++serial}`;
                sessions.set(sessionId, meta);
                return send(200, '', { location: `${base}/gdrive/upload-session/${sessionId}` });
            }
            if (rest.startsWith('/upload-session/') && req.method === 'PUT') {
                if (!sessions.has(rest.split('/').pop())) return send(404, 'no session');
                const id = `file-${++serial}`;
                files.gdrive.set(id, { data: body, trashed: false });
                return send(200, { id });
            }
            if (rest === '/drive/v3/about') return send(200, { storageQuota: { limit: String(15 * 1024 ** 3), usage: String(3 * 1024 ** 3) } });
            const match = /^\/drive\/v3\/files\/([^/]+)$/.exec(rest);
            if (match) {
                const file = files.gdrive.get(decodeURIComponent(match[1]));
                if (req.method === 'DELETE') { files.gdrive.delete(decodeURIComponent(match[1])); return send(204); }
                if (!file) return send(404, 'gone');
                if (url.searchParams.get('alt') === 'media') return send(200, file.data);
                return send(200, { id: match[1], size: String(file.data.length), trashed: file.trashed });
            }
        }

        // Dropbox (both API hosts are this server, under /dropbox)
        if (url.pathname.startsWith('/dropbox/2/')) {
            const rest = url.pathname.slice('/dropbox/2/'.length);
            const arg = req.headers['dropbox-api-arg'] ? JSON.parse(req.headers['dropbox-api-arg']) : body.length ? JSON.parse(body.toString()) : {};
            if (rest === 'files/upload') { files.dropbox.set(arg.path, body); return send(200, { size: body.length }); }
            if (rest === 'files/download') return files.dropbox.has(arg.path) ? send(200, files.dropbox.get(arg.path)) : send(409, { error_summary: 'path/not_found/' });
            if (rest === 'files/get_metadata') return files.dropbox.has(arg.path) ? send(200, { size: files.dropbox.get(arg.path).length }) : send(409, { error_summary: 'path/not_found/' });
            if (rest === 'files/delete_v2') return files.dropbox.delete(arg.path) ? send(200, {}) : send(409, { error_summary: 'path_lookup/not_found/' });
            if (rest === 'users/get_space_usage') return send(200, { used: 1024 ** 3, allocation: { allocated: 2 * 1024 ** 3 } });
        }

        // OneDrive
        if (url.pathname.startsWith('/onedrive/')) {
            const rest = decodeURIComponent(url.pathname.slice('/onedrive'.length));
            if (rest === '/me/drive') return send(200, { quota: { total: 5 * 1024 ** 3, used: 2 * 1024 ** 3 } });
            const match = /^\/me\/drive\/special\/approot:\/(.+?)(:\/content)?$/.exec(rest);
            if (match) {
                const key = match[1];
                if (req.method === 'PUT') { files.onedrive.set(key, body); return send(201, { size: body.length }); }
                if (req.method === 'DELETE') return files.onedrive.delete(key) ? send(204) : send(404, 'gone');
                if (!files.onedrive.has(key)) return send(404, 'gone');
                return match[2] ? send(200, files.onedrive.get(key)) : send(200, { size: files.onedrive.get(key).length });
            }
        }
        return send(404, 'unknown');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    return {
        url, files, log, tokens,
        failNext(count) { failNext = count; },
        /** Google ends every sign-in (a Testing app after 7 days). The next sign-in gets a new token. */
        endSignIns() { validRefresh.clear(); issued = `rt-${++renewals}`; },
        /** The app's id or secret stops being accepted (deleted, or the secret was replaced). */
        rejectApp() { appRejected = true; },
        acceptApp() { appRejected = false; },
        allowToken(token) { validRefresh.add(token); },
        close: () => new Promise(resolve => server.close(resolve))
    };
}
