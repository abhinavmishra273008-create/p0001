import { createRequire } from 'node:module';
import path from 'node:path';

const Real = createRequire(path.join(process.env.APP_ROOT, 'backend', 'package.json'))('ws');
export default class RedirectedWebSocket extends Real {
    constructor(url, opts) {
        super(String(url).replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${process.env.FAKE_PORT}`), opts);
    }
}
