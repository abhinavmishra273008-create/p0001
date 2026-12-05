export function normalizedOrigin(value) {
    if (typeof value !== 'string') return '';
    try {
        const url = new URL(value.trim());
        return `${url.protocol}//${url.host}`.replace(/\/+$/, '');
    } catch {
        return '';
    }
}

export function isMutatingOriginAllowed(headers = {}, allowedOrigins = []) {
    const origin = normalizedOrigin(headers.origin);
    if (!origin) {
        const referer = headers.referer;
        if (!referer) return true;
        const refererOrigin = normalizedOrigin(referer);
        if (!refererOrigin) return false;
        return allowedOrigins.map(normalizedOrigin).filter(Boolean).includes(refererOrigin);
    }
    return allowedOrigins.map(normalizedOrigin).filter(Boolean).includes(origin);
}
