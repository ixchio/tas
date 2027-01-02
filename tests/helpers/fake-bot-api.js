/**
 * A small Telegram Bot API in memory, for tests that run the real client (and
 * the real CLI) against it over HTTP. It keeps what Telegram would keep: messages
 * with their documents, pinned messages, and file ids that only work for the bot
 * that was given them. Every bot has its own conversation with the user (a
 * private chat is the same number for all bots, but not the same messages).
 *
 *   const api = await startFakeBotApi({ bots: { '111:aaa': 'first_bot' } });
 *   api.url                      // pass as customApiUrl
 *   api.corrupt(messageId)       // flip a byte of a stored document
 *   api.forget(messageId)        // Telegram loses the file; the message is gone too
 *
 * To test transfers, it can behave like a slow link: `latencyMs` delays every request,
 * `uploadBytesPerSecond` and `downloadBytesPerSecond` cap ONE connection (like a server that
 * hands out a slice of bandwidth per request), and `api.peak('sendDocument' | 'file')` says
 * how many of those were on the way at the same moment.
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ok = (res, result) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, result }));
};
const bad = (res, code, description, extra = {}) => {
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: false, error_code: code, description, ...extra }));
};

/**
 * `local: true` behaves like `telegram-bot-api --local`: no size limits, and getFile
 * answers with the absolute path of a file it keeps on disk. Otherwise it behaves
 * like the hosted API: documents over 50 MB are refused, and getFile refuses files
 * over 20 MiB.
 */
export async function startFakeBotApi({
    bots = { '111:aaa': 'tas_bot' },
    user = { id: 42, username: 'alice', first_name: 'Alice' },
    local = false,
    latencyMs = 0,
    uploadBytesPerSecond = 0,
    downloadBytesPerSecond = 0,
    sharedUploadBytesPerSecond = 0,
    sharedDownloadBytesPerSecond = 0
} = {}) {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    // One line shared by every connection: each slice of data takes its turn on it.
    const lines = { up: 0, down: 0 };
    const onLine = (which, bytes, bytesPerSecond) => {
        const now = Date.now();
        const start = Math.max(now, lines[which]);
        lines[which] = start + bytes * 1000 / bytesPerSecond;
        return lines[which] - now;
    };
    const localDir = local ? fs.mkdtempSync(path.join(os.tmpdir(), 'fake-local-api-')) : null;
    const state = {
        counter: 100,
        messages: new Map(),     // `${token}|${chat}|${id}` -> message
        files: new Map(),        // file_id -> { token, bytes, name, messageKey }
        pinned: new Map(),       // `${token}|${chat}` -> Set of message ids
        texts: [],               // plain messages the bot sent
        updates: new Map(),      // token -> queued updates
        requests: [],
        active: { sendDocument: 0, file: 0 },
        peaks: { sendDocument: 0, file: 0 },
        down: false,             // when true, every request is dropped
        refusePins: false        // when true, pinChatMessage answers "not enough rights"
    };
    const usernameOf = token => bots[token];

    const server = http.createServer(async (req, res) => {
        const fileRoute = req.url.match(/^\/file\/bot([^/]+)\/(.+)$/);
        const apiRoute = req.url.match(/^\/bot([^/]+)\/([A-Za-z]+)$/);
        const kind = fileRoute ? 'file' : apiRoute?.[2] === 'sendDocument' ? 'sendDocument' : null;
        if (kind) {
            state.active[kind]++;
            state.peaks[kind] = Math.max(state.peaks[kind], state.active[kind]);
            let counted = true;
            const done = () => { if (counted) { counted = false; state.active[kind]--; } };
            res.on('finish', done);
            res.on('close', done);
        }
        if (latencyMs) await sleep(latencyMs);
        const chunks = [];
        for await (const chunk of req) {
            chunks.push(chunk);
            if (uploadBytesPerSecond) await sleep(chunk.length * 1000 / uploadBytesPerSecond);
            if (sharedUploadBytesPerSecond) await sleep(onLine('up', chunk.length, sharedUploadBytesPerSecond));
        }
        const body = Buffer.concat(chunks);
        state.requests.push({ method: apiRoute?.[2] || 'file', url: req.url });
        if (state.down) return req.socket.destroy();

        if (fileRoute) {
            const file = [...state.files.values()].find(item => item.path === fileRoute[2] && item.token === fileRoute[1]);
            if (!file) return bad(res, 404, 'Not Found');
            res.setHeader('content-length', file.bytes.length);
            if (!downloadBytesPerSecond && !sharedDownloadBytesPerSecond) return res.end(file.bytes);
            const slice = 64 * 1024;
            for (let at = 0; at < file.bytes.length; at += slice) {
                const part = file.bytes.subarray(at, at + slice);
                if (!res.write(part)) await new Promise(resolve => res.once('drain', resolve));
                if (downloadBytesPerSecond) await sleep(part.length * 1000 / downloadBytesPerSecond);
                if (sharedDownloadBytesPerSecond) await sleep(onLine('down', part.length, sharedDownloadBytesPerSecond));
            }
            return res.end();
        }
        if (!apiRoute) return bad(res, 404, 'Not Found');
        const [, token, method] = apiRoute;
        if (!usernameOf(token)) return bad(res, 401, 'Unauthorized');

        let fields = {};
        let upload = null;
        if (body.length > 0) {
            const type = req.headers['content-type'] || '';
            if (type.includes('json')) fields = JSON.parse(body.toString());
            else {
                const form = await new Response(body, { headers: { 'content-type': type } }).formData();
                for (const [key, value] of form.entries()) {
                    if (typeof value === 'string') fields[key] = value;
                    else upload = { name: value.name, bytes: Buffer.from(await value.arrayBuffer()) };
                }
            }
        }
        const chat = String(fields.chat_id);
        const room = `${token}|${chat}`;
        const key = id => `${room}|${id}`;

        switch (method) {
            case 'getMe':
                return ok(res, { id: 1, is_bot: true, first_name: 'TAS', username: usernameOf(token) });
            case 'getUpdates': {
                const queued = state.updates.get(token) || [];
                state.updates.set(token, []);
                if (queued.length === 0) await new Promise(resolve => setTimeout(resolve, 150));
                return ok(res, queued);
            }
            case 'sendDocument': {
                if (!local && upload.bytes.length > 50 * 1000 * 1000) return bad(res, 413, 'Request Entity Too Large');
                const id = ++state.counter;
                const fileId = `${usernameOf(token)}-file-${id}`;
                const message = {
                    message_id: id,
                    date: Math.floor(Date.now() / 1000),
                    chat: { id: Number(chat), type: 'private' },
                    caption: fields.caption,
                    document: { file_id: fileId, file_unique_id: `u${id}`, file_name: upload.name, file_size: upload.bytes.length }
                };
                state.messages.set(key(id), message);
                const filePath = local ? path.join(localDir, `file_${id}`) : `documents/file_${id}`;
                if (local) fs.writeFileSync(filePath, upload.bytes);
                state.files.set(fileId, { token, bytes: upload.bytes, path: filePath, messageKey: key(id) });
                return ok(res, message);
            }
            case 'sendMessage': {
                const id = ++state.counter;
                state.texts.push({ chat, text: fields.text, silent: fields.disable_notification });
                return ok(res, { message_id: id, date: Math.floor(Date.now() / 1000), chat: { id: Number(chat), type: 'private' }, text: fields.text });
            }
            case 'getFile': {
                const file = state.files.get(fields.file_id);
                if (!file || file.token !== token) return bad(res, 400, 'Bad Request: wrong file_id or the file is temporarily unavailable');
                if (!local && file.bytes.length > 20 * 1024 * 1024) return bad(res, 400, 'Bad Request: file is too big');
                return ok(res, { file_id: fields.file_id, file_unique_id: 'u', file_size: file.bytes.length, file_path: file.path });
            }
            case 'deleteMessage': {
                const message = state.messages.get(key(fields.message_id));
                if (!message) return bad(res, 400, 'Bad Request: message to delete not found');
                state.messages.delete(key(fields.message_id));
                state.pinned.get(room)?.delete(String(fields.message_id));
                for (const [id, file] of state.files) if (file.messageKey === key(fields.message_id)) state.files.delete(id);
                return ok(res, true);
            }
            case 'pinChatMessage': {
                if (state.refusePins) return bad(res, 400, 'Bad Request: not enough rights to pin a message');
                if (!state.messages.has(key(fields.message_id))) return bad(res, 400, 'Bad Request: message to pin not found');
                if (!state.pinned.has(room)) state.pinned.set(room, new Set());
                state.pinned.get(room).add(String(fields.message_id));
                return ok(res, true);
            }
            case 'unpinChatMessage': {
                const set = state.pinned.get(room);
                if (fields.message_id) set?.delete(String(fields.message_id));
                else if (set) [...set].sort((a, b) => b - a).slice(0, 1).forEach(id => set.delete(id));
                return ok(res, true);
            }
            case 'getChat': {
                if (Number(chat) !== user.id) return bad(res, 400, 'Bad Request: chat not found');
                const newest = [...(state.pinned.get(room) || [])].map(Number).sort((a, b) => b - a)[0];
                return ok(res, {
                    id: user.id, type: 'private', first_name: user.first_name, username: user.username,
                    ...(newest ? { pinned_message: state.messages.get(key(newest)) } : {})
                });
            }
            default:
                return bad(res, 404, `Not Found: ${method}`);
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    const api = {
        state,
        url: `http://127.0.0.1:${server.address().port}`,
        user,
        get requests() { return state.requests.map(request => request.method); },
        /** The most uploads ('sendDocument') or downloads ('file') that were on the way at once. */
        peak(kind) { return state.peaks[kind]; },
        resetPeaks() { state.peaks.sendDocument = 0; state.peaks.file = 0; },
        clearRequests() { state.requests.length = 0; },
        /** What the chat's pinned message is right now (for one bot's chat, or any), or null. */
        pinnedMessage(chat = user.id, token = null) {
            const rooms = [...state.pinned].filter(([name]) => name.endsWith(`|${chat}`) && (!token || name.startsWith(`${token}|`)));
            const newest = rooms.flatMap(([, ids]) => [...ids].map(Number)).sort((a, b) => b - a)[0];
            return newest ? [...state.messages.values()].find(message => message.message_id === newest) : null;
        },
        pinCount(chat = user.id, token = null) {
            return [...state.pinned].filter(([name]) => name.endsWith(`|${chat}`) && (!token || name.startsWith(`${token}|`)))
                .reduce((sum, [, ids]) => sum + ids.size, 0);
        },
        /** Every message still held, with its document. */
        documents() { return [...state.messages.values()].filter(message => message.document); },
        /** The user writes to the bot, so `waitForChatId` hears a chat id. */
        userWrites(token) {
            const list = state.updates.get(token) || [];
            list.push({
                update_id: ++state.counter,
                message: {
                    message_id: ++state.counter, date: Math.floor(Date.now() / 1000), text: 'hi',
                    from: { id: user.id, is_bot: false, first_name: user.first_name, username: user.username },
                    chat: { id: user.id, type: 'private' }
                }
            });
            state.updates.set(token, list);
        },
        /** Flip one byte of a stored document, past the 64-byte TAS header. */
        corrupt(messageId, offset = 100) {
            const message = [...state.messages.values()].find(item => item.message_id === Number(messageId));
            const file = state.files.get(message.document.file_id);
            file.bytes = Buffer.from(file.bytes);
            file.bytes[Math.min(offset, file.bytes.length - 1)] ^= 0xff;
        },
        /** Telegram no longer knows the file. */
        forget(messageId) {
            const message = [...state.messages.values()].find(item => item.message_id === Number(messageId));
            state.files.delete(message.document.file_id);
        },
        close: () => new Promise(resolve => server.close(() => {
            if (localDir) fs.rmSync(localDir, { recursive: true, force: true });
            resolve();
        }))
    };
    return api;
}
