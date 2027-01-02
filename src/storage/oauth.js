/**
 * Signing in to cloud drives without a browser on the same machine.
 *
 * Google and Microsoft give a short code to type at a web page (the "device"
 * flow). Dropbox has no such flow, so tas prints a link and asks for the code the
 * page shows (PKCE, which needs no secret). What tas keeps afterwards is a refresh
 * token, stored encrypted like a bot token. It never sees the account password.
 */

import crypto from 'crypto';
import http from 'http';

export function httpError(status, action, detail = '') {
    const error = new Error(`${action} failed (HTTP ${status})${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
    error.response = { status };
    return error;
}

const form = values => new URLSearchParams(Object.entries(values).filter(([, v]) => v !== undefined && v !== null)).toString();

async function postForm(url, values) {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form(values)
    });
    const text = await response.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* keep the text for the error */ }
    return { response, json, text };
}

/** Hands out access tokens, asking for a new one a minute before the old one ends. */
export class TokenSource {
    constructor({ tokenUrl, clientId, clientSecret, refreshToken, scope }) {
        Object.assign(this, { tokenUrl, clientId, clientSecret, refreshToken, scope });
        this.accessToken = null;
        this.expiresAt = 0;
        this.refreshing = null;
    }

    async token() {
        if (this.accessToken && Date.now() < this.expiresAt - 60_000) return this.accessToken;
        // Chunks travel several at a time, so several ask at once: one refresh serves them all.
        this.refreshing ??= this.refresh().finally(() => { this.refreshing = null; });
        return this.refreshing;
    }

    async refresh() {
        const { response, json, text } = await postForm(this.tokenUrl, {
            grant_type: 'refresh_token',
            refresh_token: this.refreshToken,
            client_id: this.clientId,
            client_secret: this.clientSecret,
            scope: this.scope
        });
        if (!response.ok || !json.access_token) {
            const error = httpError(response.status, 'Signing in to the drive', json.error_description || json.error || text);
            // "invalid_grant": the person's approval has ended (revoked, unused for months, or the 7 days
            // Google gives an app that is still in Testing). "invalid_client": the app's ID or secret is
            // no longer accepted. Both are fixed by `tas bot relogin`, so they are marked for the caller.
            if (json.error === 'invalid_grant') error.signInEnded = 'grant';
            else if (json.error === 'invalid_client') error.signInEnded = 'app';
            throw error;
        }
        this.accessToken = json.access_token;
        this.expiresAt = Date.now() + (Number(json.expires_in) || 3600) * 1000;
        if (json.refresh_token) this.refreshToken = json.refresh_token;
        return this.accessToken;
    }
}

/**
 * Device flow: shows the person a code, then waits until they have approved it.
 * `onCode({url, code})` tells them where to go.
 */
export async function deviceLogin({ deviceUrl, tokenUrl, clientId, clientSecret, scope, onCode, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
    const start = await postForm(deviceUrl, { client_id: clientId, scope });
    if (!start.response.ok || !start.json.device_code) {
        // Nothing was shown to the person yet, so another way to sign in can take over.
        throw Object.assign(httpError(start.response.status, 'Starting the sign-in', start.json.error_description || start.json.error || start.text), { phase: 'start' });
    }
    const { device_code: deviceCode, user_code: code } = start.json;
    const url = start.json.verification_url || start.json.verification_uri;
    onCode({ url, code });
    let interval = (Number(start.json.interval) || 5) * 1000;
    const deadline = Date.now() + (Number(start.json.expires_in) || 900) * 1000;
    while (Date.now() < deadline) {
        await sleep(interval);
        const { response, json, text } = await postForm(tokenUrl, {
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: deviceCode,
            client_id: clientId,
            client_secret: clientSecret
        });
        if (response.ok && json.refresh_token) return json.refresh_token;
        if (json.error === 'authorization_pending') continue;
        if (json.error === 'slow_down') { interval += 5000; continue; }
        throw httpError(response.status, 'Signing in', json.error_description || json.error || text);
    }
    throw new Error('The sign-in code expired before it was approved. Run the command again');
}

/** Dropbox: the link to open and the function that trades the pasted code for a refresh token. */
export function pkceStart({ authorizeUrl, clientId }) {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const url = `${authorizeUrl}?${form({
        client_id: clientId, response_type: 'code', code_challenge: challenge,
        code_challenge_method: 'S256', token_access_type: 'offline'
    })}`;
    return { url, verifier };
}

export async function pkceFinish({ tokenUrl, clientId, code, verifier }) {
    const { response, json, text } = await postForm(tokenUrl, {
        grant_type: 'authorization_code', code: code.trim(), client_id: clientId, code_verifier: verifier
    });
    if (!response.ok || !json.refresh_token) {
        throw httpError(response.status, 'Signing in', json.error_description || json.error || text);
    }
    return json.refresh_token;
}

const closePage = (title, text) => `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
    `<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${title}</h1><p>${text}</p></body>`;

/**
 * Browser sign-in: tas listens on this computer only, the person signs in at the
 * service's own page, and the service sends the browser back to tas with a one-time
 * code (PKCE, so the code is useless to anything else). `host` and `port` must be
 * what the app is registered with: Google and Microsoft accept any port on a
 * loopback address, Dropbox needs the exact address, so it gets a fixed port.
 */
export async function browserLogin({
    authorizeUrl, tokenUrl, clientId, clientSecret, scope, host = '127.0.0.1', port = 0, path = '', extra = {},
    onUrl, timeoutMs = 5 * 60_000
}) {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('base64url');
    let settle;
    const arrived = new Promise((resolve, reject) => { settle = { resolve, reject }; });

    const handler = (req, res) => {
        const query = new URL(req.url, 'http://127.0.0.1').searchParams;
        const code = query.get('code');
        const error = query.get('error');
        if (!code && !error) { res.writeHead(404); return res.end(); } // favicon and friends
        if (query.get('state') !== state) {
            res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
            return res.end(closePage('Not this sign-in', 'This page was not opened by the tas command that is waiting. Nothing was changed.'));
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        if (error) {
            res.end(closePage('Sign-in stopped', 'You can close this tab. tas was told: ' + String(query.get('error_description') || error).replace(/[<>&]/g, ' ')));
            return settle.reject(new Error(`Signing in was refused: ${query.get('error_description') || error}`));
        }
        res.end(closePage('Signed in', 'You can close this tab and go back to the terminal.'));
        settle.resolve(code);
    };

    // The browser may reach "localhost" over IPv4 or IPv6, so listen on both when it can.
    const servers = [];
    const listen = (address, at) => new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.once('error', reject);
        server.listen(at, address, () => { servers.push(server); resolve(server); });
    });
    try {
        const first = await listen('127.0.0.1', port);
        const chosen = first.address().port;
        await listen('::1', chosen).catch(() => {}); // no IPv6 here: fine
        const redirectUri = `http://${host}:${chosen}${path}`;
        const url = `${authorizeUrl}?${form({
            client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope,
            code_challenge: challenge, code_challenge_method: 'S256', state, ...extra
        })}`;
        const timer = setTimeout(() => settle.reject(new Error('Nobody approved the sign-in within 5 minutes. Run the command again')), timeoutMs);
        try {
            onUrl({ url, redirectUri });
            const code = await arrived;
            const { response, json, text } = await postForm(tokenUrl, {
                grant_type: 'authorization_code', code, redirect_uri: redirectUri,
                client_id: clientId, client_secret: clientSecret, code_verifier: verifier
            });
            if (!response.ok || !json.refresh_token) {
                throw httpError(response.status, 'Signing in', json.error_description || json.error || text);
            }
            return json.refresh_token;
        } finally {
            clearTimeout(timer);
        }
    } catch (error) {
        if (error?.code === 'EADDRINUSE') {
            throw new Error(`Port ${port} is already in use on this computer. Close what uses it and run the command again`);
        }
        throw error;
    } finally {
        for (const server of servers) { server.close(); server.closeAllConnections?.(); }
    }
}
