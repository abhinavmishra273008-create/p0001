import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config.js';

const EXCHANGE_MAP = {
    NSE: 1,
    NFO: 2,
    BSE: 3,
    BFO: 4,
    MCX: 5
};

const MONTHS = {
    JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
    JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
};

export function parseExpiryTimestamp(str) {
    if (!str || str.length < 9) return 0;
    const day = parseInt(str.slice(0, 2), 10);
    const mon = MONTHS[str.slice(2, 5).toUpperCase()] ?? 0;
    const yr = parseInt(str.slice(5), 10);
    return new Date(yr, mon, day).getTime();
}

export class InstrumentMasterService {
    cachePath = path.join(process.cwd(), '.cache', 'instruments.json');
    symbols = [];

    async init() {
        await mkdir(path.dirname(this.cachePath), { recursive: true });
        const existing = await this.loadFromDisk();
        // If cached records already have name & strike properties, reuse them
        if (existing.length > 0 && existing[0].name !== undefined) {
            this.symbols = existing;
            return;
        }
        await this.refresh();
    }

    async refresh() {
        const response = await fetch(env.INSTRUMENT_MASTER_URL);
        if (!response.ok) {
            throw new Error(`Instrument master fetch failed with ${response.status}`);
        }
        const data = (await response.json());
        this.symbols = data
            .map((item) => this.mapToSymbol(item))
            .filter((v) => v !== null);
        await writeFile(this.cachePath, JSON.stringify(this.symbols), 'utf8');
    }

    search(query, limit = 20) {
        const q = query.trim().toUpperCase();
        if (!q) {
            return [];
        }
        return this.symbols
            .filter((s) => s.symbol.toUpperCase().includes(q))
            .slice(0, limit);
    }

    getByToken(exchangeType, token) {
        return this.symbols.find((s) => s.exchangeType === exchangeType && s.token === token);
    }

    getByExchangeToken(exchange, token) {
        const exchangeType = EXCHANGE_MAP[String(exchange || '').toUpperCase()];
        const tokenText = String(token || '').trim();
        if (!exchangeType || !tokenText) return null;
        return this.getByToken(exchangeType, tokenText);
    }

    getBySymbol(symbol) {
        return this.symbols.find((s) => s.symbol.toUpperCase() === symbol.toUpperCase());
    }

    getOptionExpiries(underlying = 'NIFTY') {
        const target = underlying.trim().toUpperCase();
        const expiries = new Set();
        const now = Date.now() - 24 * 60 * 60 * 1000; // allow current day expiry

        for (const s of this.symbols) {
            if (s.exchange === 'NFO' && s.name === target && s.expiry && (s.instrumentType === 'OPTIDX' || s.instrumentType === 'OPTSTK')) {
                const ts = parseExpiryTimestamp(s.expiry);
                if (ts >= now) {
                    expiries.add(s.expiry);
                }
            }
        }

        return Array.from(expiries).sort((a, b) => parseExpiryTimestamp(a) - parseExpiryTimestamp(b));
    }

    getOptionsByUnderlyingAndExpiry(underlying = 'NIFTY', expiry = '') {
        const target = underlying.trim().toUpperCase();
        const targetExpiry = expiry.trim().toUpperCase();

        return this.symbols.filter((s) => {
            if (s.exchange !== 'NFO' || s.name !== target) return false;
            if (targetExpiry && s.expiry !== targetExpiry) return false;
            return s.instrumentType === 'OPTIDX' || s.instrumentType === 'OPTSTK';
        }).sort((a, b) => (a.strike ?? 0) - (b.strike ?? 0));
    }

    async loadFromDisk() {
        try {
            const raw = await readFile(this.cachePath, 'utf8');
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        }
        catch {
            return [];
        }
    }

    mapToSymbol(item) {
        const exchange = (item.exch_seg ?? '').toUpperCase();
        const exchangeType = EXCHANGE_MAP[exchange];
        if (!exchangeType) {
            return null;
        }
        const symbol = (item.symbol ?? item.tradingsymbol ?? '').trim();
        const token = (item.token ?? item.symboltoken ?? '').trim();
        if (!symbol || !token) {
            return null;
        }

        const rawStrike = item.strike ? parseFloat(item.strike) : null;
        // In Angel One scrip master, strikes are multiplied by 100 (e.g. 2400000 -> 24000)
        const strike = rawStrike !== null && Number.isFinite(rawStrike) ? (rawStrike > 100000 ? rawStrike / 100 : rawStrike) : null;
        const lotsize = item.lotsize ? parseInt(item.lotsize, 10) : 1;

        return {
            symbol,
            token,
            name: (item.name ?? '').trim().toUpperCase(),
            expiry: (item.expiry ?? '').trim(),
            strike,
            lotSize: lotsize,
            instrumentType: (item.instrumenttype ?? '').trim(),
            exchangeType,
            exchange,
            isCurrency: exchange === 'MCX'
        };
    }
}
