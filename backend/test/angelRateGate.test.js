import { describe, expect, it } from 'vitest';
import { AngelRateGate } from '../src/broker/angelRateGate.js';

const refused = () => { throw Object.assign(new Error('Access denied because of exceeding access rate'), { status: 403 }); };

/** A gate whose clock only moves while it waits. */
function make() {
    const clock = { now: 1_000_000_000 };
    const gate = new AngelRateGate({
        now: () => clock.now,
        sleep: async (ms) => { clock.now += ms; }
    });
    return { clock, gate };
}

describe('waits after a refused candle request', () => {
    it('are 30, 60, 120, 240 and at most 300 seconds', async () => {
        const { clock, gate } = make();
        const waits = [];
        for (let i = 0; i < 7; i += 1) {
            await gate.schedule({ bucket: 'getCandleData', run: refused }).catch(() => {});
            waits.push(gate.pausedFor('getCandleData') / 1000);
            clock.now += gate.pausedFor('getCandleData');
        }
        expect(waits).toEqual([30, 60, 120, 240, 300, 300, 300]);
    });

    it('start again at 30 seconds after a request that succeeded', async () => {
        const { clock, gate } = make();
        for (const run of [refused, refused, async () => 'candles', refused]) {
            clock.now += gate.pausedFor('getCandleData');
            await gate.schedule({ bucket: 'getCandleData', run }).catch(() => {});
        }
        expect(gate.pausedFor('getCandleData')).toBe(30_000);
    });

    it('count requests refused together once', () => {
        const { gate } = make();
        gate.penalize('getCandleData', { status: 403 }, 1);
        gate.penalize('getCandleData', { status: 403 }, 1);
        expect(gate.pausedFor('getCandleData')).toBe(30_000);
    });

    it('send nothing during the wait and the request by itself afterwards', async () => {
        const { clock, gate } = make();
        const sentAt = [];
        const start = clock.now;
        const answer = await gate.schedule({
            bucket: 'getCandleData',
            retryable: true,
            run: async () => {
                sentAt.push(Math.round((clock.now - start) / 1000));
                return sentAt.length < 3 ? refused() : 'candles';
            }
        });
        expect(answer).toBe('candles');
        expect(sentAt).toEqual([0, 30, 90]);
    });

    it('never hold back orders, and account reads for one second at most', () => {
        const { gate } = make();
        for (let i = 0; i < 3; i += 1) gate.penalize('getCandleData', { status: 403 }, 1);
        expect(gate.delayFor('orderMutations')).toBeLessThanOrEqual(1_000);
        expect(gate.delayFor('orderStatus')).toBe(0);
        expect(gate.delayFor('getPosition')).toBeLessThanOrEqual(1_000);
    });

    it('leave the waits of the other endpoints as they were', () => {
        const { gate } = make();
        gate.penalize('getPosition', { status: 403 }, 1);
        expect(gate.pausedFor('getPosition')).toBe(2_000);
        gate.penalize('getPosition', { status: 403 }, 1);
        expect(gate.pausedFor('getPosition')).toBe(4_000);
    });
});
