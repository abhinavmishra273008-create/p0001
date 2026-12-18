const SENSITIVE_KEYS = ['token', 'jwt', 'feed', 'authorization', 'password', 'pin', 'secret', 'api_key', 'apikey', 'totp'];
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
    if (!input) {
        return input;
    }
    if (input instanceof Error) {
        return {
            name: input.name,
            message: input.message,
            code: input.code,
            stack: input.stack,
            cause: input.cause ? redactObject(input.cause) : undefined,
            ...Object.fromEntries(
                Object.getOwnPropertyNames(input)
                    .filter((prop) => !['name', 'message', 'stack', 'cause'].includes(prop))
                    .map((prop) => [prop, redactObject(input[prop])])
            )
        };
    }
    if (Array.isArray(input)) {
        return input.map((item) => redactObject(item));
    }
    if (typeof input === 'object') {
        const entries = Object.entries(input);
        if (entries.length === 0) {
            return input;
        }
        return Object.fromEntries(entries.map(([key, value]) => {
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
/**
 * Debug lines (e.g. why a rule did NOT trade on a tick) print only with ALGO_DEBUG=true or
 * LOG_LEVEL=debug in the environment. Check isDebugEnabled() before building a costly message.
 */
export function isDebugEnabled() {
    return process.env.ALGO_DEBUG === 'true' || process.env.LOG_LEVEL === 'debug';
}
export function logDebug(message, meta) {
    if (!isDebugEnabled()) return;
    if (meta === undefined) {
        console.debug(message);
        return;
    }
    console.debug(message, redactObject(meta));
}
export function logWarn(message, meta) {
    if (meta === undefined) {
        console.warn(message);
        return;
    }
    console.warn(message, redactObject(meta));
}
