/**
 * A small S3 client: enough to put, get, check and delete one object, signed with
 * AWS Signature Version 4. It works with anything that speaks the S3 API: AWS S3,
 * Google Cloud Storage (its "interoperability" keys), Backblaze B2, Cloudflare R2,
 * Wasabi, MinIO. No SDK, so installing tas stays light.
 */

import crypto from 'crypto';
import fs from 'fs';

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const sha256Hex = data => crypto.createHash('sha256').update(data).digest('hex');
const encode = text => encodeURIComponent(text).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

export const EMPTY_PAYLOAD_HASH = sha256Hex('');
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

/**
 * Sign a request. Returns the headers to send, including Authorization.
 * `headers` must hold every header that should be signed (besides host and
 * x-amz-date, which are added). Exported so it can be checked against AWS's
 * published test example.
 */
export function signRequest({
    method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region, service = 's3', now = new Date()
}) {
    const target = new URL(url);
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const day = amzDate.slice(0, 8);

    const signed = { host: target.host, 'x-amz-date': amzDate };
    for (const [name, value] of Object.entries(headers)) signed[name.toLowerCase()] = String(value).trim().replace(/\s+/g, ' ');
    const names = Object.keys(signed).sort();

    const canonicalPath = target.pathname.split('/').map(segment => encode(decodeURIComponent(segment))).join('/') || '/';
    const canonicalQuery = [...target.searchParams.entries()]
        .map(([key, value]) => [encode(key), encode(value)])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
        .map(([key, value]) => `${key}=${value}`)
        .join('&');
    const canonical = [
        method.toUpperCase(),
        canonicalPath,
        canonicalQuery,
        names.map(name => `${name}:${signed[name]}\n`).join(''),
        names.join(';'),
        payloadHash
    ].join('\n');

    const scope = `${day}/${region}/${service}/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
    const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
    const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');

    return {
        ...signed,
        authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`
    };
}

function httpError(status, action, body) {
    const error = new Error(`${action} failed: HTTP ${status}${body ? ` ${body.slice(0, 200)}` : ''}`);
    error.response = { status, body };
    return error;
}

export class S3Client {
    /**
     * @param {object} options
     * @param {string} options.endpoint  e.g. https://s3.us-west-002.backblazeb2.com
     * @param {string} options.bucket
     * @param {string} [options.region]  "auto" works for Cloudflare R2; others need theirs
     * @param {string} [options.prefix]  folder inside the bucket
     * @param {boolean} [options.virtualHost] put the bucket in the host name instead of the path
     */
    constructor({ endpoint, bucket, region = 'us-east-1', prefix = '', accessKeyId, secretAccessKey, virtualHost = false }) {
        if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
            throw new Error('S3 storage needs an endpoint, a bucket, an access key and a secret key');
        }
        this.base = new URL(endpoint);
        this.bucket = bucket;
        this.region = region;
        this.prefix = prefix ? `${prefix.replace(/^\/+|\/+$/g, '')}/` : '';
        this.accessKeyId = accessKeyId;
        this.secretAccessKey = secretAccessKey;
        this.virtualHost = virtualHost;
    }

    urlFor(key) {
        const path = `${this.prefix}${key}`.split('/').map(encode).join('/');
        const url = new URL(this.base);
        if (this.virtualHost) {
            url.hostname = `${this.bucket}.${url.hostname}`;
            url.pathname = `${url.pathname.replace(/\/$/, '')}/${path}`;
        } else {
            url.pathname = `${url.pathname.replace(/\/$/, '')}/${encode(this.bucket)}/${path}`;
        }
        return url.toString();
    }

    async request(method, key, { filePath = null, size = 0 } = {}) {
        const url = this.urlFor(key);
        const headers = { 'x-amz-content-sha256': filePath ? UNSIGNED_PAYLOAD : EMPTY_PAYLOAD_HASH };
        if (filePath) headers['content-length'] = String(size);
        const signed = signRequest({
            method, url, headers, payloadHash: headers['x-amz-content-sha256'],
            accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey, region: this.region
        });
        const { host, ...send } = signed; // fetch sets host itself
        const options = { method, headers: send };
        if (filePath) {
            options.body = fs.createReadStream(filePath);
            options.duplex = 'half';
        }
        return fetch(url, options);
    }

    async put(key, filePath) {
        const size = fs.statSync(filePath).size;
        const response = await this.request('PUT', key, { filePath, size });
        if (!response.ok) throw httpError(response.status, 'Upload', await response.text().catch(() => ''));
    }

    async get(key) {
        const response = await this.request('GET', key);
        if (!response.ok) throw httpError(response.status, 'Download', await response.text().catch(() => ''));
        return Buffer.from(await response.arrayBuffer());
    }

    /** Resolves with the object's size, or rejects with a 404-style error. */
    async head(key) {
        const response = await this.request('HEAD', key);
        if (!response.ok) throw httpError(response.status, 'Check', '');
        return { size: Number(response.headers.get('content-length')) };
    }

    async delete(key) {
        const response = await this.request('DELETE', key);
        if (!response.ok && response.status !== 404) throw httpError(response.status, 'Delete', '');
    }
}
