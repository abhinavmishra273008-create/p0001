import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import { authenticateWebSocket } from '../src/auth/wsAuth.js';
import { isCorsOriginAllowed } from '../src/auth/requestSecurity.js';

const GOOD = 'good-session';
const ALLOWED = ['https://dashboard.example.com'];
let app;
let url;

beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(websocket);
    app.get('/ws', { websocket: true }, (socket, req) => authenticateWebSocket(socket, req, {
        isOriginAllowed: (origin) => isCorsOriginAllowed(origin, ALLOWED, 'production'),
        hasSession: (token) => token === GOOD,
        upgradeToken: req.headers.authorization?.replace('Bearer ', ''),
        onAuthed: () => socket.send(JSON.stringify({ type: 'bootstrap' })),
        onMessage: (text) => socket.send(JSON.stringify({ type: 'echo', text })),
        timeoutMs: 300
    }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `ws://127.0.0.1:${app.server.address().port}/ws`;
});

afterAll(() => app.close());

/** Opens a socket, optionally sends messages, and collects what happens. */
function run({ headers = {}, send = [], waitMs = 500 } = {}) {
    return new Promise((resolve) => {
        const received = [];
        const ws = new WebSocket(url, { headers });
        ws.on('open', () => send.forEach((m) => ws.send(JSON.stringify(m))));
        ws.on('message', (data) => received.push(JSON.parse(data.toString()).type));
        ws.on('close', (code) => resolve({ received, code }));
        setTimeout(() => { ws.close(); }, waitMs);
    });
}

describe('WebSocket authentication', () => {
    it('accepts a token sent as the first message and then handles messages', async () => {
        const result = await run({
            headers: { origin: ALLOWED[0] },
            send: [{ type: 'auth', token: GOOD }, { type: 'ping' }]
        });
        expect(result.received).toEqual(['bootstrap', 'echo']);
    });

    it('accepts a valid token on the upgrade request', async () => {
        const result = await run({ headers: { authorization: `Bearer ${GOOD}` } });
        expect(result.received).toEqual(['bootstrap']);
    });

    it('rejects a disallowed Origin even with a valid session', async () => {
        const result = await run({
            headers: { origin: 'https://evil.example.com', authorization: `Bearer ${GOOD}` }
        });
        expect(result.code).toBe(1008);
        expect(result.received).toEqual([]);
    });

    it('rejects a wrong token', async () => {
        const result = await run({ send: [{ type: 'auth', token: 'nope' }] });
        expect(result.code).toBe(1008);
        expect(result.received).toEqual([]);
    });

    it('rejects a non-auth first message', async () => {
        const result = await run({ send: [{ type: 'chart:subscribe', symbol: 'X' }] });
        expect(result.code).toBe(1008);
        expect(result.received).toEqual([]);
    });

    it('closes a socket that never authenticates', async () => {
        const result = await run({ waitMs: 1000 });
        expect(result.code).toBe(1008);
    });
});
