import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const smartapiPkg = require('smartapi-javascript');
export function createSmartApiSdk(apiKey) {
    return new smartapiPkg.SmartAPI({ api_key: apiKey });
}
