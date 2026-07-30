// Thin fetch wrapper. Unwraps the backend's global { success, data } envelope and
// normalises every failure mode into an ApiError with a usable `kind`.

import {
  DEFAULT_API_BASE,
  API_BASE_STORAGE_KEY,
  ORDER_TIMEOUT_MS,
} from './config.js';

export class ApiError extends Error {
  constructor(message, { status = 0, kind = 'error', body = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.kind = kind;
    this.body = body;
  }
}

let apiBase = DEFAULT_API_BASE;

export function getApiBase() {
  return apiBase;
}

export function setApiBase(value) {
  apiBase = value.replace(/\/+$/, '');
  try {
    localStorage.setItem(API_BASE_STORAGE_KEY, apiBase);
  } catch {
    // Private-mode or blocked storage: the in-memory value still works.
  }
}

export function loadApiBase() {
  try {
    const stored = localStorage.getItem(API_BASE_STORAGE_KEY);
    if (stored) apiBase = stored;
  } catch {
    // Ignore — fall back to the default.
  }
  return apiBase;
}

/**
 * The backend has two error shapes, one per global filter:
 *   PrismaExceptionFilter → { success: false, error }
 *   GlobalExceptionFilter → { success: false, message, errors? }
 * Validation failures come through the second one, with `message` holding the
 * first field error and `errors` holding all of them.
 */
function extractMessage(body, status) {
  if (!body || typeof body !== 'object') return `HTTP ${status}`;
  if (typeof body.error === 'string') return body.error;
  if (typeof body.message === 'string') return body.message;
  if (body.errors && typeof body.errors === 'object') {
    const parts = Object.entries(body.errors).map(
      ([field, messages]) =>
        `${field}: ${Array.isArray(messages) ? messages.join(', ') : messages}`,
    );
    if (parts.length) return parts.join('; ');
  }
  return `HTTP ${status}`;
}

function classify(status, message) {
  if (status === 429) return 'ratelimited';
  if (status === 404) return 'notfound';
  if (status === 400 && /sufficient quantity/i.test(message)) return 'soldout';
  if (status === 400 && /dropped yet|was deleted/i.test(message)) {
    return 'notdropped';
  }
  if (status === 400) return 'badrequest';
  return 'error';
}

async function request(path, { method = 'GET', body, token, timeoutMs } = {}) {
  const controller = new AbortController();
  const timer =
    timeoutMs === undefined
      ? null
      : setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetch(apiBase + path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (cause) {
    // fetch only rejects on network-level failure. From a browser, a CORS block
    // is indistinguishable from the server being down — both surface as an
    // opaque TypeError — so the message names both possibilities.
    if (cause?.name === 'AbortError') {
      throw new ApiError('Request timed out', { kind: 'timeout' });
    }
    throw new ApiError(
      'Cannot reach the API. The server may be down, or CORS may be blocking ' +
        'this origin.',
      { kind: 'network' },
    );
  } finally {
    if (timer) clearTimeout(timer);
  }

  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const message = extractMessage(parsed, response.status);
    throw new ApiError(message, {
      status: response.status,
      kind: classify(response.status, message),
      body: parsed,
    });
  }

  // ResponseInterceptor wraps every success as { success: true, data }.
  if (parsed && typeof parsed === 'object' && 'data' in parsed) {
    return parsed.data;
  }
  return parsed;
}

export const api = {
  get: (path) => request(path),
  post: (path, body, token) =>
    request(path, { method: 'POST', body, token, timeoutMs: ORDER_TIMEOUT_MS }),
};

/**
 * Reachability probe. Hits AppController's `GET /`, which needs neither auth nor
 * Postgres nor Redis, so a failure here means the server or CORS — nothing else.
 */
export async function ping() {
  await request('/');
}
