// Takes in a recording that somebody sent (the file of the Download button, or its unzipped .jsonl).
//
// The file comes from outside, so nothing of it is copied as it is: every line is read, and only the known fields of
// prices, gaps and contract names are written again.
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { toEpochMs } from './candleAggregator.js';
import { extractOptionMeta, istDate, istTimestamp, normalizeContracts } from './tickRecorder.js';

const MAX_BYTES = 400 * 1024 * 1024; // more than a whole day with several contracts, also unzipped
const SYMBOL = /^[A-Z0-9][A-Z0-9 &._-]{0,59}$/i;
const EXCHANGE = /^[A-Z_]{2,10}$/;
const OLDEST_MS = Date.UTC(2020, 0, 1);

const refused = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const notARecording = () => refused('This file is not a recording of this app.');
const num = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
const short = (value) => (value === null || value === undefined ? null : String(value).slice(0, 40));
const isTime = (ms) => ms > OLDEST_MS && ms < Date.now() + 86_400_000;

async function* limited(source) {
    let bytes = 0;
    for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) throw refused('This file is too large for a recording.', 413);
        yield chunk;
    }
}

function cleanContracts(list) {
    return normalizeContracts((Array.isArray(list) ? list : []).slice(0, 200))
        .filter(({ symbol }) => SYMBOL.test(symbol))
        .map((c) => ({ ...c, token: short(c.token), exchange: EXCHANGE.test(c.exchange) ? c.exchange : null, exchangeType: num(c.exchangeType), strike: num(c.strike), expiry: short(c.expiry) }));
}

/** One line as this app writes it, null when it is none. */
function cleanRow(row) {
    if (!row || typeof row !== 'object') return null;
    if (row.type === 'META') {
        const startedAt = num(row.startedAt);
        return isTime(startedAt) ? { type: 'META', startedAt, ist: istTimestamp(startedAt), contracts: cleanContracts(row.contracts), indexes: cleanContracts(row.indexes) } : null;
    }
    const type = row.type ?? 'TICK';
    const rt = num(row.rt) || toEpochMs(num(row.et));
    if (!['TICK', 'INDEX', 'GAP'].includes(type) || !SYMBOL.test(row.sym) || !isTime(rt)) return null;
    const base = { type, rt, ist: istTimestamp(rt), sym: String(row.sym) };
    if (type === 'GAP') return { ...base, fromMs: num(row.fromMs), toMs: num(row.toMs), durationMs: num(row.durationMs), reason: short(row.reason) };
    if (!(num(row.ltp) > 0)) return null;
    const price = {
        ...base, et: num(row.et), ltp: num(row.ltp), seq: num(row.seq), tok: String(row.tok ?? '').slice(0, 40), ex: EXCHANGE.test(row.ex) ? row.ex : null, xt: num(row.xt)
    };
    if (type === 'INDEX') return price;
    const { strike, expiry, opt } = extractOptionMeta({ strike: row.strike, expiry: row.expiry, optionType: row.opt }, row.sym);
    return { ...price, lt: num(row.lt), bid: num(row.bid), ask: num(row.ask), oi: num(row.oi), v: num(row.v), q: num(row.q), strike: num(strike), expiry: short(expiry), opt };
}

async function isZipped(filePath) {
    const file = await open(filePath, 'r');
    try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(2), 0, 2, 0);
        return bytesRead === 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
    } finally {
        await file.close();
    }
}

/** Saves the recording in `source` (a stream) in the folder of the recordings. Resolves to its file name. */
export async function importRecording(source, dir) {
    if (typeof source?.pipe !== 'function') throw notARecording();
    await mkdir(dir, { recursive: true });
    const received = path.join(dir, `.import-${randomUUID()}.part`);
    const cleaned = `${received}2`;
    const seen = { startedAt: null, first: null, ticks: 0 };
    try {
        await pipeline(source, limited, createWriteStream(received));
        const file = createReadStream(received);
        const parts = await isZipped(received) ? [file, createGunzip()] : [file];
        await pipeline(...parts, limited, async function* lines(bytes) {
            for await (const line of createInterface({ input: Readable.from(bytes), crlfDelay: Infinity })) {
                let row = null;
                try {
                    row = cleanRow(JSON.parse(line));
                } catch {
                    // a torn line
                }
                if (!row) continue;
                if (row.type === 'META') seen.startedAt ??= row.startedAt;
                if (row.type === 'TICK') {
                    seen.first ??= row;
                    seen.ticks += 1;
                }
                yield `${JSON.stringify(row)}\n`;
            }
        }, createWriteStream(cleaned)).catch((error) => { throw error?.code?.startsWith('Z_') ? notARecording() : error; });
        if (seen.ticks === 0) throw notARecording();

        // The same names as the recorder gives. The older recordings of one contract have no first line with the contracts.
        const name = seen.startedAt
            ? `Algo2-${istDate(seen.startedAt)}-${istTimestamp(seen.startedAt).slice(11, 19).replace(/:/g, '')}.jsonl`
            : `${seen.first.sym.replace(/[^A-Za-z0-9._-]/g, '_')}-${istDate(seen.first.rt)}.jsonl`;
        if (await stat(path.join(dir, name)).catch(() => null)) throw refused('This recording is already in your list.', 409);
        await rename(cleaned, path.join(dir, name));
        return name;
    } finally {
        await Promise.all([received, cleaned].map((filePath) => unlink(filePath).catch(() => {})));
    }
}
