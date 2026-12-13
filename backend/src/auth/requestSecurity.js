export function normalizedOrigin(value) {
    if (typeof value !== 'string') return '';
    try {
        const url = new URL(value.trim());
        return `${url.protocol}//${url.host}`.replace(/\/+$/, '');
    } catch {
        return '';
    }
}

/**
 * CORS / WebSocket origin rule. Only origins listed in FRONTEND_ORIGIN are
 * trusted; outside production, localhost and `*` are also accepted.
 * A missing Origin (non-browser client) is allowed: it still needs a token.
 */
export function isCorsOriginAllowed(origin, allowedOrigins = [], nodeEnv = 'development') {
    if (!origin) return true;
    const clean = String(origin).trim().replace(/\/+$/, '');
    const isProduction = nodeEnv === 'production';
    if (!isProduction && allowedOrigins.includes('*')) return true;
    if (allowedOrigins.includes(clean)) return true;
    if (!isProduction && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(clean)) return true;
    return false;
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
