// How long the old look-ups take, function by function (old code of a test copy).
import { performance } from 'node:perf_hooks';
import { existsSync, readFileSync, statSync } from 'node:fs';
const COPY = process.argv[2];
for (const k of ['DASHBOARD_PASSWORD','COOKIE_SECRET','ANGELONE_API_KEY','ANGELONE_CLIENT_CODE','ANGELONE_PIN','ANGELONE_TOTP_SECRET','ACCOUNT_ENCRYPTION_KEY']) process.env[k] = 'x'.repeat(64);
process.chdir(COPY);
const { InstrumentMasterService } = await import(`file:///${COPY}/src/services/instrumentMasterService.js`);
const { resolveOptionContract } = await import(`file:///${COPY}/src/services/optionStrikeService.js`);
const file = `${COPY}/.cache/instruments.json`;
console.log('list', existsSync(file), (statSync(file).size / 1e6).toFixed(1), 'MB');
const s = new InstrumentMasterService();
s.symbols = JSON.parse(readFileSync(file, 'utf8'));
s.indexSymbols();
console.log('contracts', s.symbols.length, 'expiries', s.getOptionExpiries('NIFTY').slice(0, 3));
const time = (name, fn, n = 10) => {
    const t = performance.now();
    for (let i = 0; i < n; i += 1) fn();
    console.log(name.padEnd(70), ((performance.now() - t) / n).toFixed(2), 'ms each');
};
const exp = s.getOptionExpiries('NIFTY')[0];
time('ATM look-up, valid expiry', () => resolveOptionContract({ instrumentService: s, underlying: 'NIFTY', expiry: exp, optionType: 'CE', selection: 'ATM', spotPrice: 25800 }));
time('ATM look-up, expiry that has passed', () => resolveOptionContract({ instrumentService: s, underlying: 'NIFTY', expiry: '22DEC2026', optionType: 'CE', selection: 'ATM', spotPrice: 25800 }));
time('search() for a contract that is no longer in the list', () => s.search('NIFTY22DEC2625750CE', 1));
time('getOptionExpiries()', () => s.getOptionExpiries('NIFTY'));
time('getBySymbol()', () => s.getBySymbol('NIFTY22DEC2625750CE'), 1000);
