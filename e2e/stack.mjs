// Starts fake broker + backend under test + static web server, and drives Chrome.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { offsetFor } from './clock.mjs';

export const E2E = import.meta.dirname;
export const PASSWORD = 'e2e-test-password';
const RUNS = 'C:/Users/pp/p001-e2e-run';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function paths(name, ports) {
    const run = `${RUNS}/${name}`;
    return { name, run, app: `${run}/app`, logs: `${run}/logs`, ...ports };
}

export function env(s, offset, extra = {}) {
    return {
        ...process.env,
        NODE_ENV: 'development', PORT: String(s.api), FRONTEND_ORIGIN: `http://localhost:${s.web}`,
        DASHBOARD_PASSWORD: PASSWORD, COOKIE_SECRET: 'e2e-cookie-secret-0123456789',
        ANGELONE_API_KEY: 'TESTKEY', ANGELONE_CLIENT_CODE: 'TEST001', ANGELONE_PIN: '0000', ANGELONE_TOTP_SECRET: 'JBSWY3DPEHPK3PXP',
        ACCOUNT_ENCRYPTION_KEY: 'e2e-encryption-key-0123456789-0123456789', ENABLE_TRADING: 'false',
        APP_ROOT: s.app, LOG_DIR: s.logs, FAKE_PORT: String(s.fake), FAKE_OFFSET_MS: String(offset),
        BLOCK_LOG: `${s.logs}/blocked.log`, PROBE_FILE: `${s.logs}/memory.jsonl`,
        ...extra
    };
}

export function startFake(s, offset, extra) {
    const out = fs.openSync(`${s.logs}/fake.log`, 'a');
    return spawn(process.execPath, [`${E2E}/fakeBroker.mjs`], { env: env(s, offset, extra), stdio: ['ignore', out, out] });
}

export async function startBackend(s, offset, extra) {
    const out = fs.openSync(`${s.logs}/backend.log`, 'a');
    const child = spawn(process.execPath, ['--import', pathToFileURL(`${E2E}/preload.mjs`).href, 'src/server.js'],
        { cwd: `${s.app}/backend`, env: env(s, offset, extra), stdio: ['ignore', out, out] });
    child.on('exit', (code, signal) => fs.appendFileSync(`${s.logs}/backend.log`, `TEST: backend ${child.pid} ended, code ${code}, signal ${signal}, ${new Date().toISOString()}\n`));
    for (let i = 0; i < 120; i += 1) {
        await sleep(500);
        if (child.exitCode !== null) throw new Error(`backend exited ${child.exitCode}; see ${s.logs}/backend.log`);
        const up = await fetch(`http://localhost:${s.api}/health`).then((r) => r.ok).catch(() => false);
        if (up) return child;
    }
    throw new Error('backend did not start');
}

export function startWeb(s) {
    const dist = `${s.app}/frontend/dist`;
    const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
    const server = http.createServer((req, res) => {
        let file = path.join(dist, decodeURIComponent(req.url.split('?')[0]));
        if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
        res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
        fs.createReadStream(file).pipe(res);
    });
    return new Promise((resolve) => server.listen(s.web, () => resolve(server)));
}

export async function launchBrowser() {
    const { chromium } = createRequire(`${RUNS}/tools/package.json`)('playwright-core');
    return chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-gpu'] }); // drawing without the graphics chip needs 500 MB less memory
}

/** A tab on the app, logged in through the real login form. Browser clock matches the backend's. */
export async function openApp(s, context, offset, hash = 'terminal') {
    const page = await context.newPage();
    const clock = fs.readFileSync(`${E2E}/clock.mjs`, 'utf8').replace(/export /g, '');
    await page.addInitScript(`${clock}\ninstallClock(${offset});`);
    page.on('pageerror', (e) => fs.appendFileSync(`${s.logs}/browser.log`, `pageerror ${e.message}\n`));
    page.on('console', (m) => { if (m.type() === 'error') fs.appendFileSync(`${s.logs}/browser.log`, `console ${m.text()}\n`); });
    await page.goto(`http://localhost:${s.web}/#${hash}`);
    const pass = page.locator('input[type=password]');
    await Promise.race([pass.waitFor({ timeout: 20_000 }), page.getByText('Paper trading active').waitFor({ timeout: 20_000 })]);
    if (await pass.count()) {
        await pass.fill(PASSWORD);
        await page.getByRole('button', { name: 'Unlock Terminal' }).click();
    }
    await page.getByText('Paper trading active').waitFor({ timeout: 20_000 });
    return page;
}

export const admin = (s, cmd, body = {}) => fetch(`http://127.0.0.1:${s.fake}/admin/${cmd}`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());

export function offsetAt(hhmm) { return offsetFor(hhmm); }

/** Input/select/checkbox inside the <label> (or labelled block) starting with `text`. */
export const field = (page, text, tag = 'input,select') => page.locator('label').filter({ hasText: new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).locator(tag).first();
export const go = async (page, hash) => { await page.evaluate((h) => { location.hash = h; }, hash); await sleep(1200); };
export const shot = (s, page, name) => page.screenshot({ path: `${s.logs}/${name}.png`, fullPage: true }).catch(() => {});
export async function api(s, page, p, body) {
    const token = await page.evaluate(() => localStorage.getItem('dash_auth_token'));
    const r = await fetch(`http://localhost:${s.api}${p}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, Origin: `http://localhost:${s.web}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    return r.json();
}
