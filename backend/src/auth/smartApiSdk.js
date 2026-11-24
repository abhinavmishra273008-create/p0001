import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const smartapiPkg = require('smartapi-javascript');
export function createSmartApiSdk(apiKey, root) {
    const params = { api_key: apiKey };
    if (root) {
        params.root = root;
    }
    return new smartapiPkg.SmartAPI(params);
}
