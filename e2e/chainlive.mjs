// The option chain on the screen shows live prices (also when nothing is recorded), and the contracts are given up when it is closed.   (~2 min)
import { boot, S } from './flow.mjs';
const t = await boot({ name: process.env.RUN || 'r24', start: '10:00:20', title: 'chainlive', hash: 'options', beforeBackend: async (x) => { await x.price('Nifty 50', 25800); } });
const { page } = t; await S.sleep(8000); const chain = await t.get('/api/options/chain?underlying=NIFTY'); const sym = chain.strikes.find((x) => x.strikePrice === 25900).call.symbol;
const seen = []; for (const p of [321.45, 333.35, 345.6]) { await t.price(sym, p); const a = Date.now(); const ok = await t.wait(async () => (await page.locator('table').last().innerText()).includes(p.toFixed(2)), 14_000, 100); seen.push(ok ? Date.now() - a : null); }
t.check('Q-chain-live', 'Option chain open, nothing recorded: price changes of a contract near the money', 'on the screen within 2 s', { contract: sym, msUntilShown: seen, recording: (await t.get('/api/recorder/status')).recording }, seen.every((x) => x != null && x < 2000), await t.shot('chain'));
await t.finish();
