import { describe, expect, it } from 'vitest';
import { dayChange, formatSignedInr, formatSigned, tickDirection, toneOf } from './priceTone';

describe('priceTone', () => {
    it('treats zero, float dust and missing values as neutral, not green/red', () => {
        expect(toneOf(0)).toBe('flat');
        expect(toneOf(-0.0000001)).toBe('flat');
        expect(toneOf(0.004)).toBe('flat');
        expect(toneOf(undefined)).toBe('flat');
        expect(toneOf('abc')).toBe('flat');
        expect(toneOf(0.01)).toBe('up');
        expect(toneOf(-0.01)).toBe('down');
    });

    it('gives no day change without a previous close (was shown as green +LTP)', () => {
        expect(dayChange(250, 0)).toEqual({ change: null, changePct: null, tone: 'flat' });
        expect(dayChange(0, 240)).toEqual({ change: null, changePct: null, tone: 'flat' });
        const up = dayChange(250, 200);
        expect(up.tone).toBe('up');
        expect(up.changePct).toBeCloseTo(25);
        expect(dayChange(190, 200).tone).toBe('down');
    });

    it('tracks the last tick direction', () => {
        expect(tickDirection(101, 100)).toBe('up');
        expect(tickDirection(99, 100)).toBe('down');
        expect(tickDirection(100, null)).toBe('flat');
    });

    it('formats signs before the rupee symbol and never prints -0.00', () => {
        expect(formatSignedInr(1234.5)).toBe('+₹1,234.50');
        expect(formatSignedInr(-80)).toBe('-₹80.00');
        expect(formatSignedInr(-0.0000001)).toBe('₹0.00');
        expect(formatSigned(-0.001)).toBe('0.00');
        expect(formatSigned(null)).toBe('-');
    });
});
