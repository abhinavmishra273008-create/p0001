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
export class InstrumentMasterService {
    cachePath = path.join(process.cwd(), '.cache', 'instruments.json');
    symbols = [];
    async init() {
        await mkdir(path.dirname(this.cachePath), { recursive: true });
        const existing = await this.loadFromDisk();
        if (existing.length > 0) {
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
    getBySymbol(symbol) {
        return this.symbols.find((s) => s.symbol.toUpperCase() === symbol.toUpperCase());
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
        return {
            symbol,
            token,
            exchangeType,
            exchange,
            isCurrency: exchange === 'MCX'
        };
    }
}
