/**
 * A tiny S3: path-style PUT, GET, HEAD and DELETE over HTTP. It recomputes the
 * Signature Version 4 signature of each request from what it received, so a request
 * that sends something other than what it signed is refused, as the real one would.
 */

import http from 'node:http';
import { signRequest } from '../../src/storage/s3.js';

export async function startFakeS3({ bucket = 'vault', accessKeyId = 'AKIDEXAMPLE', secretAccessKey = 'secret-example', region = 'us-east-1' } = {}) {
    const objects = new Map();
    const requests = [];
    let failNext = 0; // answer the next N requests with 503

    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const reply = (status, data = '') => { res.statusCode = status; res.end(data); };
        requests.push(`${req.method} ${req.url}`);
        if (failNext > 0) { failNext--; return reply(503, 'Slow Down'); }

        const authorization = req.headers.authorization || '';
        const credential = /Credential=([^/]+)\/(\d{8})\/([^/]+)\//.exec(authorization);
        if (!credential || credential[1] !== accessKeyId) return reply(403, 'InvalidAccessKeyId');
        const signedNames = /SignedHeaders=([^,]+)/.exec(authorization)?.[1].split(';') || [];
        const headers = Object.fromEntries(signedNames
            .filter(name => name !== 'host' && name !== 'x-amz-date')
            .map(name => [name, req.headers[name]]));
        const amzDate = req.headers['x-amz-date'];
        const expected = signRequest({
            method: req.method, url: `http://${req.headers.host}${req.url}`, headers,
            payloadHash: req.headers['x-amz-content-sha256'], accessKeyId, secretAccessKey, region,
            now: new Date(`${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`)
        });
        if (expected.authorization !== authorization) return reply(403, 'SignatureDoesNotMatch');

        const match = new RegExp(`^/${bucket}/(.+)$`).exec(decodeURIComponent(req.url.split('?')[0]));
        if (!match) return reply(404, 'NoSuchBucket');
        const key = match[1];
        if (req.method === 'PUT') { objects.set(key, body); return reply(200); }
        if (req.method === 'DELETE') { objects.delete(key); return reply(204); }
        if (!objects.has(key)) return reply(404, 'NoSuchKey');
        if (req.method === 'HEAD') { res.setHeader('content-length', objects.get(key).length); return reply(200); }
        return reply(200, objects.get(key));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
        url: `http://127.0.0.1:${port}`,
        bucket, accessKeyId, secretAccessKey, region,
        objects, requests,
        failNext(count) { failNext = count; },
        close: () => new Promise(resolve => server.close(resolve))
    };
}
