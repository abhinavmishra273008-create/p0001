import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { allowedOrigins } from '../src/config.js';

function isOriginAllowed(origin) {
    if (!origin) return true;
    const clean = origin.trim().replace(/\/+$/, '');
    if (allowedOrigins.includes(clean) || allowedOrigins.includes('*')) {
        return true;
    }
    if (/^https?:\/\/localhost(:\d+)?$/i.test(clean)) return true;
    if (/^https?:\/\/127\.0\.0\.1(:\d+)?$/i.test(clean)) return true;
    if (clean === 'https://p001-78zy.vercel.app' || /^https:\/\/[a-z0-9-]+(\.vercel\.app)$/i.test(clean)) {
        return true;
    }
    return false;
}

describe('CORS and Preflight Verification', () => {
    it('accepts https://p001-78zy.vercel.app with preflight and PNA headers', async () => {
        const app = Fastify({ logger: false });

        app.addHook('onRequest', async (req, reply) => {
            if (req.headers['access-control-request-private-network']) {
                reply.header('Access-Control-Allow-Private-Network', 'true');
            }
        });

        await app.register(cors, {
            origin: (origin, cb) => {
                if (isOriginAllowed(origin)) {
                    cb(null, true);
                    return;
                }
                cb(null, false);
            },
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
            allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'access-control-request-private-network']
        });

        app.post('/api/dashboard/login', async () => ({ ok: true }));

        const response = await app.inject({
            method: 'OPTIONS',
            url: '/api/dashboard/login',
            headers: {
                origin: 'https://p001-78zy.vercel.app',
                'access-control-request-method': 'POST',
                'access-control-request-headers': 'content-type',
                'access-control-request-private-network': 'true'
            }
        });

        expect(response.statusCode).toBe(204);
        expect(response.headers['access-control-allow-origin']).toBe('https://p001-78zy.vercel.app');
        expect(response.headers['access-control-allow-credentials']).toBe('true');
        expect(response.headers['access-control-allow-private-network']).toBe('true');
    });

    it('accepts localhost and vercel preview origins', () => {
        expect(isOriginAllowed('http://localhost:5173')).toBe(true);
        expect(isOriginAllowed('https://p001-78zy.vercel.app')).toBe(true);
        expect(isOriginAllowed('https://p001-78zy.vercel.app/')).toBe(true);
        expect(isOriginAllowed('https://p001-git-branch.vercel.app')).toBe(true);
        expect(isOriginAllowed('https://evil-site.com')).toBe(false);
    });
});
