/**
 * Signing in to cloud drives without a browser on the same machine.
 *
 * Google and Microsoft give a short code to type at a web page (the "device"
 * flow). Dropbox has no such flow, so tas prints a link and asks for the code the
 * page shows (PKCE, which needs no secret). What tas keeps afterwards is a refresh
 * token, stored encrypted like a bot token. It never sees the account password.
 */

import crypto from 'crypto';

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
    }

    async token() {
        if (this.accessToken && Date.now() < this.expiresAt - 60_000) return this.accessToken;
        const { response, json, text } = await postForm(this.tokenUrl, {
            grant_type: 'refresh_token',
            refresh_token: this.refreshToken,
            client_id: this.clientId,
            client_secret: this.clientSecret,
            scope: this.scope
        });
        if (!response.ok || !json.access_token) {
            throw httpError(response.status, 'Signing in to the drive', json.error_description || json.error || text);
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
        throw httpError(start.response.status, 'Starting the sign-in', start.json.error_description || start.json.error || start.text);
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
