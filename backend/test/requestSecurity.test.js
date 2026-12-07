import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { isMutatingOriginAllowed } from '../src/auth/requestSecurity.js';
import { registerHealthRoutes } from '../src/routes/apiRoutes.js';

describe('mutating request security', () => {
    it('allows an allowed origin and rejects cross-origin mutation', () => {
        expect(isMutatingOriginAllowed({ origin: 'https://app.example.com' }, ['https://app.example.com'])).toBe(true);
        expect(isMutatingOriginAllowed({ origin: 'https://evil.example.com' }, ['https://app.example.com'])).toBe(false);
    });

    it('allows browser requests with no origin only when no origin is absent', () => {
        expect(isMutatingOriginAllowed({}, ['https://app.example.com'])).toBe(true);
    });

    it('rejects referer mismatch when origin is absent', () => {
        expect(isMutatingOriginAllowed({ referer: 'https://evil.example.com/page' }, ['https://app.example.com'])).toBe(false);
    });

    it('serves /health and /api/health above authorization without credentials', async () => {
        const app = Fastify({ logger: false });
        await registerHealthRoutes(app, {
            getConnectionState: () => 'LIVE',
            getWatchlist: () => []
        });
        await app.register(async (authedApp) => {
            authedApp.addHook('preHandler', async (request, reply) => {
                return reply.status(401).send({ error: 'Unauthorized' });
            });
            authedApp.get('/api/protected', async () => ({ ok: true }));
        });

        const healthRes = await app.inject({ method: 'GET', url: '/health' });
        const apiHealthRes = await app.inject({ method: 'GET', url: '/api/health' });
        const protectedRes = await app.inject({ method: 'GET', url: '/api/protected' });

        expect(healthRes.statusCode).toBe(200);
        expect(healthRes.json().ok).toBe(true);
        expect(apiHealthRes.statusCode).toBe(200);
        expect(apiHealthRes.json().ok).toBe(true);
        expect(protectedRes.statusCode).toBe(401);
    });
});
