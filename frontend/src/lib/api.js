const backendHttp = import.meta.env.VITE_BACKEND_HTTP_URL;
export async function apiGet(path) {
    const response = await fetch(`${backendHttp}${path}`, {
        credentials: 'include'
    });
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
    }
    return (await response.json());
}
export async function apiPost(path, body) {
    const response = await fetch(`${backendHttp}${path}`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify(body)
    });
    if (!response.ok) {
        const text = await response.text();
        throw new Error(text || `${response.status} ${response.statusText}`);
    }
    return (await response.json());
}
export async function apiDelete(path) {
    const response = await fetch(`${backendHttp}${path}`, {
        method: 'DELETE',
        credentials: 'include'
    });
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
    }
    return (await response.json());
}
export function backendWsUrl() {
    return import.meta.env.VITE_BACKEND_WS_URL;
}
