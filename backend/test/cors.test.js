import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { isCorsOriginAllowed } from '../src/auth/requestSecurity.js';

const DEPLOYED = 'https://p001-78zy.vercel.app';

describe('CORS and Preflight Verification', () => {
    it('accepts a configured origin with preflight and PNA headers', async () => {
        const app = Fastify({ logger: false });
        const allowed = [DEPLOYED];

        app.addHook('onRequest', async (req, reply) => {
            if (req.headers['access-control-request-private-network']) {
                reply.header('Access-Control-Allow-Private-Network', 'true');
            }
        });

        await app.register(cors, {
            origin: (origin, cb) => cb(null, isCorsOriginAllowed(origin, allowed, 'production')),
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
            allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'access-control-request-private-network']
        });

        app.post('/api/dashboard/login', async () => ({ ok: true }));

        const response = await app.inject({
            method: 'OPTIONS',
            url: '/api/dashboard/login',
            headers: {
                origin: DEPLOYED,
                'access-control-request-method': 'POST',
                'access-control-request-headers': 'content-type',
                'access-control-request-private-network': 'true'
            }
        });

        expect(response.statusCode).toBe(204);
        expect(response.headers['access-control-allow-origin']).toBe(DEPLOYED);
        expect(response.headers['access-control-allow-credentials']).toBe('true');
        expect(response.headers['access-control-allow-private-network']).toBe('true');
    });

    it('accepts only origins listed in FRONTEND_ORIGIN in production', () => {
        const allowed = [DEPLOYED];
        expect(isCorsOriginAllowed(DEPLOYED, allowed, 'production')).toBe(true);
        expect(isCorsOriginAllowed(`${DEPLOYED}/`, allowed, 'production')).toBe(true);
        // Look-alike Vercel projects must not be trusted.
        expect(isCorsOriginAllowed('https://p001-evil.vercel.app', allowed, 'production')).toBe(false);
        expect(isCorsOriginAllowed('https://p001-git-branch.vercel.app', allowed, 'production')).toBe(false);
        expect(isCorsOriginAllowed('https://evil-site.com', allowed, 'production')).toBe(false);
        expect(isCorsOriginAllowed('http://localhost:5173', allowed, 'production')).toBe(false);
        // A wildcard allowlist is ignored in production.
        expect(isCorsOriginAllowed('https://evil-site.com', ['*'], 'production')).toBe(false);
    });

    it('accepts localhost outside production', () => {
        expect(isCorsOriginAllowed('http://localhost:5173', [], 'development')).toBe(true);
        expect(isCorsOriginAllowed('http://127.0.0.1:8080', [], 'development')).toBe(true);
        expect(isCorsOriginAllowed('https://evil-site.com', [], 'development')).toBe(false);
    });
});
