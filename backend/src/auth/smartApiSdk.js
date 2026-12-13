import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const smartapiPkg = require('smartapi-javascript');

// The SDK's winston logger writes every failed request to ./error.log,
// including request headers (JWT, API key) and the request body (PIN, TOTP on
// login). Silence it; our own logger records sanitized errors instead.
try {
    const { errorLogger } = require('smartapi-javascript/lib/winston_log');
    if (errorLogger) {
        errorLogger.silent = true;
        errorLogger.clear();
    }
} catch {
    // Layout changed in a future SDK version: nothing to silence.
}

export function createSmartApiSdk(apiKey, root) {
    const params = { api_key: apiKey };
    if (root) {
        params.root = root;
    }
    return new smartapiPkg.SmartAPI(params);
}
