const rawHttp = import.meta.env.VITE_BACKEND_HTTP_URL || 'http://localhost:8080';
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

async function readError(response) {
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

export function backendWsUrl() {
    let base = (import.meta.env.VITE_BACKEND_WS_URL || 'ws://localhost:8080/ws').trim();
    if (base.endsWith('/wss')) {
        base = base.replace(/\/wss$/, '/ws');
    }
    const token = getAuthToken();
    if (token) {
        const separator = base.includes('?') ? '&' : '?';
        return `${base}${separator}token=${encodeURIComponent(token)}`;
    }
    return base;
}
