import { DurableOrderStore } from 'file:///C:/Users/pp/OneDrive/Desktop/p001/p001/backend/src/services/durableOrderStore.js';
import { PaperStateStore } from 'file:///C:/Users/pp/OneDrive/Desktop/p001/p001/backend/src/services/paperStateStore.js';
import { PaperBroker } from 'file:///C:/Users/pp/OneDrive/Desktop/p001/p001/backend/src/broker/paperBroker.js';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
const f = path.join(dir, 'oi.json');
const s = new DurableOrderStore({ filePath: f });
const t0 = performance.now();
for (let i = 0; i < 300; i++) { const x = await s.createIntent({ intentId: 'i' + i, idempotencyKey: 'k' + i, params: { a: i } }); s.markSubmitted(x.intentId, 'O' + i, { status: true }); if (i % 2) s.markFinished(x.intentId, { status: 'FILLED', filledQty: 65, avgPrice: 10, orderId: 'O' + i }); }
console.log('300 orders ms', (performance.now() - t0).toFixed(1));
await s.writing; console.log('wal bytes', fs.statSync(f + '.wal').size, 'json', fs.existsSync(f));
const s2 = new DurableOrderStore({ filePath: f }); await s2.load(); console.log('reload after kill:', s2.intents.size, 'open', s2.openIntents().length, s2.findByOrderId('O5').status, s2.findByOrderId('O4').status);
await s.flush(); console.log('after flush: wal', fs.statSync(f + '.wal').size, 'json', fs.statSync(f).size);
await s.createIntent({ intentId: 'z', idempotencyKey: 'z', params: {} }); s.markRejected('z', { m: 1 }); await s.writing;
const s3 = new DurableOrderStore({ filePath: f }); await s3.load(); console.log('reload:', s3.intents.size, s3.intents.get('z').status);
s3.intents.get('i1').createdAt = new Date(Date.now() - 86400000).toISOString(); s3.intents.get('i2').createdAt = new Date(Date.now() - 86400000).toISOString(); s3.removeOld(); console.log('old finished gone:', !s3.intents.has('i1'), 'old open kept:', s3.intents.has('i2'));
// paper state
const pf = path.join(dir, 'ps.json'); const p = new PaperStateStore({ filePath: pf }); await p.load(); const b = new PaperBroker(100000); console.log('restored first time:', p.attach('PRIMARY', b));
b.updateQuote('X', { ltp: 100 }); const r = await b.placeOrder({ tradingsymbol: 'X', quantity: 65, transactiontype: 'BUY', price: 101 }); console.log(r.data.status, r.data.fillPrice);
await b.placeOrder({ tradingsymbol: 'X', quantity: 65, transactiontype: 'BUY', price: 90 }); await p.flush();
const p2 = new PaperStateStore({ filePath: pf }); await p2.load(); const b2 = new PaperBroker(5); console.log('restored:', p2.attach('PRIMARY', b2), b2.netQuantity('X'), b2.waitingOrders.size, (await b2.getAccountSummary()).data.availableFunds, b2.startingBalance);
fs.writeFileSync(pf, '{bad'); const p3 = new PaperStateStore({ filePath: pf }); await p3.load(); console.log(fs.readdirSync(dir));
fs.rmSync(dir, { recursive: true });
