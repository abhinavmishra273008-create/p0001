import { describe, expect, it } from 'vitest';
import { parseMarketDataPacket } from '../src/stream/parser.js';
function basePacket(mode) {
    const size = mode === 1 ? 51 : mode === 2 ? 123 : 379;
    const buffer = Buffer.alloc(size);
    buffer.writeUInt8(mode, 0);
    buffer.writeUInt8(1, 1);
    buffer.write('10626\0', 2, 'utf8');
    buffer.writeBigInt64LE(99n, 27);
    buffer.writeBigInt64LE(1731495600000n, 35);
    return buffer;
}
describe('parseMarketDataPacket', () => {
    it('parses LTP mode with 64-bit ltp in paise', () => {
        const packet = basePacket(1);
        packet.writeBigInt64LE(123456n, 43);
        const result = parseMarketDataPacket(packet, false);
        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.data.ltp).toBe(1234.56);
            expect(result.data.token).toBe('10626');
        }
    });
    it('returns error on truncated packet', () => {
        const packet = Buffer.alloc(10);
        packet.writeUInt8(1, 0);
        const result = parseMarketDataPacket(packet);
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error.reason).toBe('truncated');
        }
    });
    it('returns error on oversized packet', () => {
        const packet = Buffer.alloc(52);
        packet.writeUInt8(1, 0);
        const result = parseMarketDataPacket(packet);
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error.reason).toBe('oversized');
        }
    });
    it('returns error on malformed mode', () => {
        const packet = Buffer.alloc(51);
        packet.writeUInt8(9, 0);
        const result = parseMarketDataPacket(packet);
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error.reason).toBe('invalid_mode');
        }
    });
    it('never throws on malformed internals', () => {
        const packet = Buffer.from([1, 1]);
        const run = () => parseMarketDataPacket(packet);
        expect(run).not.toThrow();
    });
});
