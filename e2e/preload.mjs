// Test-only preload for the backend under test (node --import). No app code is edited.
//  - shifts the clock (FAKE_OFFSET_MS) so market-hours code runs at real speed at any time of day
//  - sends every AngelOne / internet call to the local fake broker (FAKE_PORT)
//  - blocks all non-loopback sockets, so the real broker cannot be reached
//  - writes a sample every 30 s to PROBE_FILE: memory, processor time, longest standstill, and how busy the whole computer is
import { register, createRequire } from 'node:module';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { installClock } from './clock.mjs';

installClock(Number(process.env.FAKE_OFFSET_MS || 0));
const fake = `http://127.0.0.1:${process.env.FAKE_PORT}`;
const rewrite = (url) => String(url).replace(/^https?:\/\/(?!127\.0\.0\.1|localhost)([^/]+)/, `${fake}/x/$1`);

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => realFetch(typeof input === 'string' || input instanceof URL ? rewrite(input) : input, init);

const req = createRequire(path.join(process.env.APP_ROOT, 'node_modules', 'smartapi-javascript', 'lib', 'smartapi-connect.js'));
const axios = req('axios');
const realCreate = axios.create;
axios.create = (cfg = {}) => realCreate.call(axios, { ...cfg, baseURL: rewrite(cfg.baseURL || ''), proxy: false });

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof first === 'object' ? (first.path ? 'localhost' : first.host || 'localhost') : (typeof args[1] === 'string' ? args[1] : 'localhost');
    if (!['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host)) {
        fs.appendFileSync(process.env.BLOCK_LOG, `${new Date().toISOString()} BLOCKED ${host}\n`);
        process.nextTick(() => this.destroy(new Error(`test harness blocked connection to ${host}`)));
        return this;
    }
    return realConnect.apply(this, args);
};

register(pathToFileURL(path.join(import.meta.dirname, 'ws-hooks.mjs')));

if (process.env.PROBE_FILE) {
    const lag = monitorEventLoopDelay({ resolution: 20 });
    lag.enable();
    const pc = () => os.cpus().reduce((a, c) => { const t = c.times; return { idle: a.idle + t.idle, all: a.all + t.user + t.nice + t.sys + t.irq + t.idle }; }, { idle: 0, all: 0 });
    let last = { t: performance.now(), cpu: process.cpuUsage(), pc: pc() };
    setInterval(() => {
        const m = process.memoryUsage();
        const cur = { t: performance.now(), cpu: process.cpuUsage(), pc: pc() };
        const ms = cur.t - last.t;
        fs.appendFileSync(process.env.PROBE_FILE, JSON.stringify({
            t: Date.now(), pid: process.pid, rss: m.rss, heapUsed: m.heapUsed, external: m.external, ms: Math.round(ms),
            corePct: Math.round((cur.cpu.user + cur.cpu.system - last.cpu.user - last.cpu.system) / ms / 10),
            maxPauseMs: Math.round(lag.max / 1e6), pcBusyPct: Math.round(100 - (cur.pc.idle - last.pc.idle) / Math.max(1, cur.pc.all - last.pc.all) * 100), pcFreeMB: Math.round(os.freemem() / 1048576)
        }) + '\n');
        lag.reset(); last = cur;
    }, 30_000).unref();
}
