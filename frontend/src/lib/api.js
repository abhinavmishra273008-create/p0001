const configuredHttp = String(import.meta.env.VITE_BACKEND_HTTP_URL || '').trim();
const pageOrigin = typeof window !== 'undefined'
    ? `${window.location.protocol}//${window.location.host}`
    : 'http://localhost:8080';
const configuredHttpIsLocal = /^https?:\/\/((localhost)|(127\.0\.0\.1))(:\d+)?/i.test(configuredHttp);
const pageIsLocal = /^https?:\/\/((localhost)|(127\.0\.0\.1))(:\d+)?/i.test(pageOrigin);
const rawHttp = configuredHttp && (pageIsLocal || !configuredHttpIsLocal) ? configuredHttp : pageOrigin;
const backendHttp = rawHttp.replace(/\/+$/, '');

export function getAuthToken() {
    try {
        return localStorage.getItem('dash_auth_token') || '';
    } catch {
        return '';
    }
}

export function setAuthToken(token) {
    try {
        if (token) {
            localStorage.setItem('dash_auth_token', token);
        } else {
            localStorage.removeItem('dash_auth_token');
        }
    } catch {
        // ignore storage errors
    }
}

function buildHeaders(customHeaders = {}) {
    const token = getAuthToken();
    const headers = { ...customHeaders };
    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
}

// A 401 that means "no valid dashboard session" (e.g. backend restarted or session
// expired): drop the stale token and tell the app to show the login screen.
// Wrong-password 401s on login / change-password carry other messages and are ignored.
const SESSION_LOST_MESSAGES = new Set(['Unauthorized', 'Not authenticated']);

function handleSessionLost(status, message) {
    if (status !== 401 || !SESSION_LOST_MESSAGES.has(message)) return;
    setAuthToken(null);
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('dash:unauthorized'));
    }
}

async function readError(response) {
    const message = await readErrorText(response);
    handleSessionLost(response.status, message);
    return message;
}

async function readErrorText(response) {
    const text = await response.text();
    try {
        const body = JSON.parse(text);
        if (body?.error) return String(body.error);
        if (body?.message) return String(body.message);
    } catch {
        // Response was not JSON.
    }
    return text || `${response.status} ${response.statusText}`;
}

export async function apiGet(path) {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const response = await fetch(`${backendHttp}${normalizedPath}`, {
        credentials: 'include',
        headers: buildHeaders()
    });
    if (!response.ok) {
        throw new Error(await readError(response));
    }
    return (await response.json());
}

export async function apiPost(path, body) {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const response = await fetch(`${backendHttp}${normalizedPath}`, {
        method: 'POST',
        headers: buildHeaders({
            'content-type': 'application/json'
        }),
        credentials: 'include',
        body: JSON.stringify(body)
    });
    if (!response.ok) {
        const errorMessage = await readError(response);
        throw new Error(errorMessage);
    }
    return (await response.json());
}

export async function apiPut(path, body) {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const response = await fetch(`${backendHttp}${normalizedPath}`, {
        method: 'PUT',
        headers: buildHeaders({
            'content-type': 'application/json'
        }),
        credentials: 'include',
        body: JSON.stringify(body)
    });
    if (!response.ok) {
        const errorMessage = await readError(response);
        throw new Error(errorMessage);
    }
    return (await response.json());
}

export async function apiDelete(path) {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const response = await fetch(`${backendHttp}${normalizedPath}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: buildHeaders()
    });
    if (!response.ok) {
        throw new Error(await readError(response));
    }
    return (await response.json());
}

/** Fetches a file and saves it in the downloads of the browser. */
export async function apiDownload(path, fileName) {
    const response = await fetch(`${backendHttp}${path}`, { credentials: 'include', headers: buildHeaders() });
    if (!response.ok) throw new Error(await readError(response));
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function apiUpload(path, file) {
    const response = await fetch(`${backendHttp}${path}`, {
        method: 'POST',
        headers: buildHeaders({ 'content-type': 'application/octet-stream' }),
        credentials: 'include',
        body: file
    });
    if (!response.ok) throw new Error(await readError(response));
    return (await response.json());
}

export function backendWsUrl() {
    const configuredWs = String(import.meta.env.VITE_BACKEND_WS_URL || '').trim();
    const sameOriginWs = typeof window !== 'undefined'
        ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`
        : 'ws://localhost:8080/ws';
    const configuredWsIsLocal = /^wss?:\/\/((localhost)|(127\.0\.0\.1))(:\d+)?/i.test(configuredWs);
    const pageIsLocal = typeof window !== 'undefined'
        && /^https?:\/\/((localhost)|(127\.0\.0\.1))(:\d+)?/i.test(window.location.origin);
    // The auth token is sent as the first socket message (see
    // useBackendSocket), never in the URL, so it stays out of server logs.
    return configuredWs && (pageIsLocal || !configuredWsIsLocal) ? configuredWs : sameOriginWs;
}
