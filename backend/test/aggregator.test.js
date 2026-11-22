import { describe, expect, it } from 'vitest';
import { bucketFor } from '../src/marketdata/aggregator.js';
describe('candle bucketing', () => { it('aligns hourly bars at 09:15 IST', () => { expect(bucketFor(Date.parse('2025-01-01T03:46:00Z'), 'ONE_HOUR')).toBe(Math.floor(Date.parse('2025-01-01T03:45:00Z') / 1000)); }); });
