import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config.js';

function getIstDateKey(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
}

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
    bySymbol = new Map();
    byToken = new Map();

    async init() {
        await mkdir(path.dirname(this.cachePath), { recursive: true });
        const existing = await this.loadFromDisk();
        let isFreshToday = false;
        try {
            const info = await stat(this.cachePath);
            isFreshToday = getIstDateKey(new Date(info.mtimeMs)) === getIstDateKey(new Date());
        } catch {
            isFreshToday = false;
        }

        // Reuse disk cache only if it was downloaded today (IST) and has valid schema
        if (isFreshToday && existing.length > 0 && existing[0].name !== undefined) {
            this.symbols = existing;
            this.indexSymbols();
            return;
        }

        try {
            await this.refresh();
        } catch (err) {
            if (existing.length > 0 && existing[0].name !== undefined) {
                this.symbols = existing;
                this.indexSymbols();
                return;
            }
            throw err;
        }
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
        this.indexSymbols();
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
        return this.byToken.get(`${exchangeType}:${token}`) || null;
    }

    getByExchangeToken(exchange, token) {
        const exchangeType = EXCHANGE_MAP[String(exchange || '').toUpperCase()];
        const tokenText = String(token || '').trim();
        if (!exchangeType || !tokenText) return null;
        return this.getByToken(exchangeType, tokenText);
    }

    getBySymbol(symbol) {
        return this.bySymbol.get(String(symbol || '').toUpperCase()) || null;
    }

    getSpotInstrument(underlying = 'NIFTY') {
        const target = underlying.trim().toUpperCase();
        if (!target) return null;

        // 1. Index spot instruments (AMXIDX on NSE/BSE)
        const indexMatch = this.symbols.find(
            (s) => s.instrumentType === 'AMXIDX'
                && (s.exchange === 'NSE' || s.exchange === 'BSE')
                && s.name === target
        );
        if (indexMatch) return indexMatch;

        // 2. Equity spot instrument (<SYMBOL>-EQ on NSE)
        const eqMatch = this.symbols.find(
            (s) => s.exchange === 'NSE' && s.symbol.toUpperCase() === `${target}-EQ`
        );
        if (eqMatch) return eqMatch;

        // 3. Exact symbol fallback on NSE/BSE
        return this.symbols.find(
            (s) => (s.exchange === 'NSE' || s.exchange === 'BSE')
                && !s.expiry
                && (s.symbol.toUpperCase() === target || s.name === target)
        ) || null;
    }

    getOptionUnderlyings() {
        const indexSet = new Set();
        const stockSet = new Set();

        for (const s of this.symbols) {
            if (s.exchange !== 'NFO' && s.exchange !== 'BFO') continue;
            if (!s.name || !s.expiry) continue;
            if (s.instrumentType === 'OPTIDX') indexSet.add(s.name);
            else if (s.instrumentType === 'OPTSTK') stockSet.add(s.name);
        }

        const indices = Array.from(indexSet).sort((a, b) => a.localeCompare(b));
        const stocks = Array.from(stockSet).sort((a, b) => a.localeCompare(b));
        return [...indices, ...stocks];
    }

    getOptionExpiries(underlying = 'NIFTY') {
        const target = underlying.trim().toUpperCase();
        const expiries = new Set();
        const now = Date.now() - 24 * 60 * 60 * 1000; // allow current day expiry

        for (const s of this.symbols) {
            if ((s.exchange === 'NFO' || s.exchange === 'BFO') && s.name === target && s.expiry && (s.instrumentType === 'OPTIDX' || s.instrumentType === 'OPTSTK')) {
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
            if ((s.exchange !== 'NFO' && s.exchange !== 'BFO') || s.name !== target) return false;
            if (targetExpiry && s.expiry.toUpperCase() !== targetExpiry) return false;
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

        const instrumentType = (item.instrumenttype ?? '').trim();
        const rawStrike = item.strike ? parseFloat(item.strike) : null;
        // In Angel One scrip master, option strikes are scaled by 100 (e.g. 2400000 -> 24000, -1 -> N/A)
        const isOption = instrumentType === 'OPTIDX' || instrumentType === 'OPTSTK';
        const strike = rawStrike !== null && Number.isFinite(rawStrike) && rawStrike > 0
            ? (isOption || rawStrike > 100000 ? rawStrike / 100 : rawStrike)
            : rawStrike;
        const lotsize = item.lotsize ? parseInt(item.lotsize, 10) : 1;

        return {
            symbol,
            token,
            name: (item.name ?? '').trim().toUpperCase(),
            expiry: (item.expiry ?? '').trim(),
            strike,
            lotSize: lotsize,
            instrumentType,
            exchangeType,
            exchange,
            isCurrency: false
        };
    }

    indexSymbols() {
        this.bySymbol = new Map();
        this.byToken = new Map();
        for (const symbol of this.symbols) {
            this.bySymbol.set(symbol.symbol.toUpperCase(), symbol);
            this.byToken.set(`${symbol.exchangeType}:${symbol.token}`, symbol);
        }
    }
}
