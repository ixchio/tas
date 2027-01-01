/**
 * Telegram connection helpers: telling a network failure apart from a rejected
 * token, and keeping Node from giving up on slow links too early.
 */

import net from 'node:net';

// Node tries each address of a host in turn and, before v25.2, allows only
// 250 ms per address. On a slower route to Telegram every attempt is cut off
// and fetch() reports a bare "fetch failed" although curl works.
// https://github.com/nodejs/node/issues/54359
export const CONNECT_ATTEMPT_TIMEOUT_MS = 5000;

export function allowSlowConnections() {
    // Added in Node 18.18; older versions do not have the 250 ms limit.
    const current = net.getDefaultAutoSelectFamilyAttemptTimeout?.();
    if (current !== undefined && current < CONNECT_ATTEMPT_TIMEOUT_MS) {
        net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
    }
}

const NETWORK_CODES = new Set([
    'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN',
    'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EPIPE',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'
]);

/** Every error wrapped inside `err`, outermost first. */
function errorChain(err) {
    const chain = [];
    const queue = [err];
    while (queue.length > 0 && chain.length < 20) {
        const current = queue.shift();
        if (!current || typeof current !== 'object' || chain.includes(current)) continue;
        chain.push(current);
        queue.push(current.cause, ...(Array.isArray(current.errors) ? current.errors : []));
    }
    return chain;
}

/** The underlying network code (for example ETIMEDOUT), or null. */
export function networkErrorCode(err) {
    return errorChain(err).map(error => error.code).find(code => NETWORK_CODES.has(code)) || null;
}

/** HTTP status Telegram answered with, or null when there was no answer. */
export function httpStatus(err) {
    const response = err?.response;
    const status = response?.status ?? response?.statusCode ??
        err?.message?.match(/^EFATAL: Failed to (?:fetch|download) file: HTTP (\d{3})$/)?.[1];
    return status ? Number(status) : null;
}

/** Seconds Telegram asked us to wait, or null. */
export function retryAfterSeconds(err) {
    const seconds = err?.response?.body?.parameters?.retry_after;
    return typeof seconds === 'number' ? seconds : null;
}

/** True when the same request may succeed if it is sent again. */
export function isRetryable(err) {
    const status = httpStatus(err);
    if (status !== null) return status === 429 || status >= 500;
    return networkErrorCode(err) !== null;
}

/** Bot tokens are part of Bot API URLs, so strip them from anything printed. */
export function redactToken(text) {
    return String(text).replace(/\d+:[A-Za-z0-9_-]{20,}/g, '<bot token>');
}

/** Turn a failed getMe call into a message that names the real problem. */
export function describeConnectionError(err, apiUrl = null) {
    const status = httpStatus(err);
    // Telegram answers 401 for a revoked token and 404 for a malformed one.
    if (status === 401 || status === 404) {
        return apiUrl
            ? `The Bot API server rejected this bot token (HTTP ${status}). Check the token and the endpoint URL`
            : `Telegram rejected this bot token (HTTP ${status}). Copy the current token from @BotFather`;
    }

    const detail = redactToken(networkErrorCode(err) || err?.cause?.message || err?.message || err);
    const server = apiUrl ? `the Bot API server at ${apiUrl}` : 'api.telegram.org';
    if (status !== null) return `${server} answered with an error: ${detail}. The bot token was not rejected`;
    return `Could not reach ${server}: ${detail}. This is a connection problem, the bot token was not checked`;
}
