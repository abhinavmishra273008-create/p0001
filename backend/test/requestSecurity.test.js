import { describe, expect, it } from 'vitest';
import { isMutatingOriginAllowed } from '../src/auth/requestSecurity.js';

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
});
