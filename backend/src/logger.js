const SENSITIVE_KEYS = ['token', 'jwt', 'feed', 'authorization', 'password', 'pin', 'secret'];
function redactValue(value) {
    if (!value) {
        return value;
    }
    if (value.length <= 8) {
        return '***REDACTED***';
    }
    return `${value.slice(0, 3)}***${value.slice(-3)}`;
}
export function redactObject(input) {
    if (Array.isArray(input)) {
        return input.map((item) => redactObject(item));
    }
    if (input && typeof input === 'object') {
        return Object.fromEntries(Object.entries(input).map(([key, value]) => {
            const lowered = key.toLowerCase();
            if (SENSITIVE_KEYS.some((s) => lowered.includes(s))) {
                return [key, '***REDACTED***'];
            }
            return [key, redactObject(value)];
        }));
    }
    if (typeof input === 'string') {
        return input.replace(/(Bearer\s+)?([A-Za-z0-9._-]{20,})/g, (_m, p1, p2) => {
            return `${p1 ?? ''}${redactValue(p2)}`;
        });
    }
    return input;
}
export function logInfo(message, meta) {
    if (meta === undefined) {
        console.log(message);
        return;
    }
    console.log(message, redactObject(meta));
}
export function logError(message, meta) {
    if (meta === undefined) {
        console.error(message);
        return;
    }
    console.error(message, redactObject(meta));
}
export function logWarn(message, meta) {
    if (meta === undefined) {
        console.warn(message);
        return;
    }
    console.warn(message, redactObject(meta));
}
