// STEP 4: re-entry gaps are explicit settings; no hidden cooldowns; legs never stick.
import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { AlgoRuleStore } from '../src/accounts/algoRuleStore.js';
import { createRig, istMs } from './helpers/automationRig.js';

let rig;
afterEach(() => rig?.close());

describe('same-candle re-entry setting', () => {
    const rule = (extra) => ({
        entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' }, reentryDelaySec: 0, ...extra
    });

    it('reentry_same_candle_allowed_when_switched_on', async () => {
        rig = createRig({ risk: { sl_enabled: true, sl_points: 1 } });
        await rig.start(rule({ allowSameCandleReentry: true }));
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 5)); // green: entry @101
        await rig.tick('SBIN-EQ', 99.9, istMs('09:30', 10)); // SL 100 hit: exit
        expect(rig.orders()).toHaveLength(2);
        await rig.tick('SBIN-EQ', 100.5, istMs('09:30', 20)); // green again, same candle
        expect(rig.orders().map((o) => o.side)).toEqual(['BUY', 'SELL', 'BUY']);
    });

    it('reentry_same_candle_blocked_by_default', async () => {
        rig = createRig({ risk: { sl_enabled: true, sl_points: 1 } });
        await rig.start(rule({}));
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 5));
        await rig.tick('SBIN-EQ', 99.9, istMs('09:30', 10));
        await rig.tick('SBIN-EQ', 100.5, istMs('09:30', 20));
        expect(rig.orders()).toHaveLength(2);
        await rig.tick('SBIN-EQ', 100, istMs('09:31', 1));
        await rig.tick('SBIN-EQ', 100.2, istMs('09:31', 2)); // next candle: allowed
        expect(rig.orders()).toHaveLength(3);
    });
});

describe('re-entry delay applies to every entry mode', () => {
    it('reentry_delay_applies_to_candle_rules', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' }, reentryDelaySec: 20 });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 5)); // entry
        await rig.tick('SBIN-EQ', 99, istMs('09:30', 50)); // red: exit at 09:30:50
        await rig.tick('SBIN-EQ', 99, istMs('09:31', 1));
        await rig.tick('SBIN-EQ', 99.5, istMs('09:31', 5)); // green 15s after the exit
        expect(rig.orders()).toHaveLength(2);
        await rig.tick('SBIN-EQ', 99.6, istMs('09:31', 15)); // 25s after the exit
        expect(rig.orders()).toHaveLength(3);
    });

    it('reentry_delay_zero_means_next_eligible_tick', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' }, reentryDelaySec: 0 });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 5));
        await rig.tick('SBIN-EQ', 99, istMs('09:30', 58));
        await rig.tick('SBIN-EQ', 99, istMs('09:31', 0, 100));
        await rig.tick('SBIN-EQ', 99.05, istMs('09:31', 0, 200));
        expect(rig.orders()).toHaveLength(3);
    });

    it('reentry_defaults_and_migration_of_old_rules', async () => {
        const store = new AlgoRuleStore('unused.json');
        expect(store.normalizeRule({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' } }).reentryDelaySec).toBe(0);
        expect(store.normalizeRule({ entryTrigger: { mode: 'INDICATOR' } }).reentryDelaySec).toBe(0);
        expect(store.normalizeRule({ entryTrigger: { mode: 'IMMEDIATE' } }).reentryDelaySec).toBe(30);
        expect(store.normalizeRule({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, reentryDelaySec: 12 }).reentryDelaySec).toBe(12);
        expect(store.normalizeRule({}).allowSameCandleReentry).toBe(false);
        expect(store.normalizeRule({ allowSameCandleReentry: true }).allowSameCandleReentry).toBe(true);
        expect(store.normalizeRule({}).filterBar).toBe('auto');
        expect(store.normalizeRule({ filterBar: 'closed' }).filterBar).toBe('closed');
        expect(store.normalizeRule({ filterBar: 'nonsense' }).filterBar).toBe('auto');

        // v4 files: the delay never applied to candle rules, so they keep trading with no delay.
        const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-v4-'));
        try {
            const file = path.join(dir, 'rules.json');
            writeFileSync(file, JSON.stringify({
                version: 4, masterEnabled: true,
                rules: [
                    { id: 'candle', entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, reentryDelaySec: 30 },
                    { id: 'start', entryTrigger: { mode: 'IMMEDIATE' }, reentryDelaySec: 45 }
                ]
            }));
            const loaded = await new AlgoRuleStore(file).list();
            expect(loaded.find((r) => r.id === 'candle').reentryDelaySec).toBe(0);
            expect(loaded.find((r) => r.id === 'start').reentryDelaySec).toBe(45);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('a leg is never blocked by stale state', () => {
    it('reentry_in_flight_flag_cleared_on_reject', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' } });
        const original = rig.paperBroker.placeOrder.bind(rig.paperBroker);
        rig.paperBroker.placeOrder = async () => ({ status: false, message: 'RMS: margin exceeds' });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 5));
        expect(rig.manager.inFlightRules.size).toBe(0);
        expect(rig.manager.ruleStates.get('r1')).toBe('SCANNING_GREEN_ENTRY');
        rig.paperBroker.placeOrder = original;
        await rig.tick('SBIN-EQ', 101.5, istMs('09:30', 6));
        expect(rig.orders()).toHaveLength(1);
    });

    it('reentry_in_flight_flag_cleared_on_timeout_error', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' } });
        rig.paperBroker.placeOrder = async () => { throw new Error('timeout of 7000ms exceeded'); };
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 5));
        expect(rig.manager.inFlightRules.size).toBe(0);
        expect(rig.manager.ruleStates.get('r1')).toBe('SCANNING_GREEN_ENTRY');
    });

    it('reentry_leg_returns_to_scanning_on_the_exit_event', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' } });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 5));
        await rig.tick('SBIN-EQ', 99, istMs('09:30', 10));
        expect(rig.manager.ruleStates.get('r1')).toBe('SCANNING_GREEN_ENTRY');
        expect(rig.manager.inFlightRules.size).toBe(0);
    });

    it('reentry_start_time_rule_reenters_on_the_next_event_never_the_exit_tick', async () => {
        rig = createRig();
        await rig.start({ entryTrigger: { mode: 'IMMEDIATE' }, exitTrigger: { mode: 'CANDLE_RED_TICK_START' }, reentryDelaySec: 0 });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1)); // start-time entry
        expect(rig.orders()).toHaveLength(1);
        await rig.tick('SBIN-EQ', 99.5, istMs('09:30', 5)); // red: exit; never a new entry on the same tick
        expect(rig.orders().map((o) => o.side)).toEqual(['BUY', 'SELL']);
        expect(rig.manager.ruleStates.get('r1')).toBe('SCANNING_GREEN_ENTRY'); // already scanning again
        await rig.clock(istMs('09:30', 6)); // the next event (1 s schedule clock) buys again
        expect(rig.orders().map((o) => o.side)).toEqual(['BUY', 'SELL', 'BUY']);
    });

    it('reentry_risk_exit_sets_the_same_candle_block_whichever_event_lands_first', async () => {
        rig = createRig({ risk: { sl_enabled: true, sl_points: 1 } });
        await rig.start({ entryTrigger: { mode: 'CANDLE_GREEN_TICK' }, exitTrigger: { mode: 'RISK_ONLY' }, reentryDelaySec: 0 });
        await rig.tick('SBIN-EQ', 100, istMs('09:30', 1));
        await rig.tick('SBIN-EQ', 101, istMs('09:30', 5));
        // The position disappears (e.g. broker-side square-off) before any risk event reaches the rule.
        rig.riskService.positions.clear();
        await rig.tick('SBIN-EQ', 101.5, istMs('09:30', 8)); // leg sees the position gone, candle still green
        expect(rig.orders()).toHaveLength(1);
    });
});
