import { describe, expect, it } from 'vitest';
import { hashDashboardPassword, verifyDashboardPassword } from '../src/auth/dashboardAuthStore.js';

describe('dashboard password store', () => {
    it('verifies the hashed password and rejects a wrong one', () => {
        const record = hashDashboardPassword('client-password');
        expect(verifyDashboardPassword('client-password', record)).toBe(true);
        expect(verifyDashboardPassword('wrong-password', record)).toBe(false);
        expect(record.hash).not.toContain('client-password');
    });
});
