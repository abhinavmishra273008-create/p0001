import { parseExpiryTimestamp } from './instrumentMasterService.js';
import { logError, logInfo } from '../logger.js';
import { brokerCall } from '../broker/angelRateGate.js';

function normalCdf(x) {
    const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429;
    const p = 0.3275911;
    const sign = x < 0 ? -1 : 1;
    const absX = Math.abs(x) / Math.SQRT2;
    const t = 1.0 / (1.0 + p * absX);
    const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-absX * absX);
    return 0.5 * (1.0 + sign * y);
}

function normalPdf(x) {
    return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function calculateBlackScholesGreeks(spot, strike, tYears, r = 0.07, sigma = 0.15, optionType = 'CE') {
    if (tYears <= 0.0001 || spot <= 0 || strike <= 0 || sigma <= 0) {
        return { iv: +(sigma * 100).toFixed(2), delta: optionType === 'CE' ? 0.5 : -0.5, theta: 0, gamma: 0, vega: 0 };
    }
    const d1 = (Math.log(spot / strike) + (r + 0.5 * sigma * sigma) * tYears) / (sigma * Math.sqrt(tYears));
    const d2 = d1 - sigma * Math.sqrt(tYears);

    const nd1 = normalCdf(d1);
    const npd1 = normalPdf(d1);
    const nd2 = normalCdf(d2);

    let delta, theta;
    if (optionType === 'CE') {
        delta = nd1;
        theta = (- (spot * npd1 * sigma) / (2 * Math.sqrt(tYears)) - r * strike * Math.exp(-r * tYears) * nd2) / 365;
    } else {
        delta = nd1 - 1;
        theta = (- (spot * npd1 * sigma) / (2 * Math.sqrt(tYears)) + r * strike * Math.exp(-r * tYears) * (1 - nd2)) / 365;
    }

    const gamma = npd1 / (spot * sigma * Math.sqrt(tYears));
    const vega = (spot * npd1 * Math.sqrt(tYears)) / 100;

    return {
        iv: +(sigma * 100).toFixed(2),
        delta: +delta.toFixed(3),
        theta: +theta.toFixed(2),
        gamma: +gamma.toFixed(4),
        vega: +vega.toFixed(2)
    };
}

export class OptionChainService {
    sessionManager;
    instrumentService;
    getLatestTicks;
    greeksCache = new Map();
    quoteCache = new Map();
    inflightChains = new Map();
    QUOTE_TTL_MS = 15_000;

    constructor(sessionManager, instrumentService, getLatestTicks) {
        this.sessionManager = sessionManager;
        this.instrumentService = instrumentService;
        this.getLatestTicks = getLatestTicks;
    }

    getExpiries(underlying = 'NIFTY') {
        return this.instrumentService.getOptionExpiries(underlying);
    }

    async fetchMarketQuotes(sdk, instruments) {
        const result = new Map();
        if (!sdk || typeof sdk.marketData !== 'function' || instruments.length === 0) {
            return result;
        }

        // Group tokens by exchange and chunk into batches of 50 (Angel One quote API limit)
        const byExchange = new Map();
        for (const inst of instruments) {
            if (!inst?.exchange || !inst?.token) continue;
            if (!byExchange.has(inst.exchange)) byExchange.set(inst.exchange, []);
            byExchange.get(inst.exchange).push(String(inst.token));
        }

        const batches = [];
        for (const [exchange, tokens] of byExchange.entries()) {
            const unique = Array.from(new Set(tokens));
            for (let i = 0; i < unique.length; i += 50) {
                batches.push({ [exchange]: unique.slice(i, i + 50) });
            }
        }

        const settled = [];
        for (const exchangeTokens of batches) {
            const exName = Object.keys(exchangeTokens)[0] || 'UNK';
            const tokenSig = (exchangeTokens[exName] || []).join(',');
            try {
                const value = await brokerCall(
                    'quote',
                    () => sdk.marketData({ mode: 'FULL', exchangeTokens }),
                    { retryable: true, dedupeKey: `quote:${exName}:${tokenSig}`, cacheTtlMs: 8_000 }
                );
                settled.push({ status: 'fulfilled', value });
            } catch (reason) {
                settled.push({ status: 'rejected', reason });
            }
        }

        for (const entry of settled) {
            if (entry.status !== 'fulfilled') continue;
            const fetched = entry.value?.data?.fetched;
            if (!Array.isArray(fetched)) continue;
            for (const item of fetched) {
                const token = String(item.symbolToken || '').trim();
                const exchange = String(item.exchange || '').trim().toUpperCase();
                if (!token) continue;
                result.set(`${exchange}:${token}`, item);
            }
        }

        return result;
    }

    async getOptionChain(underlying = 'NIFTY', requestedExpiry = '', strikeRange = 12) {
        const targetUnderlying = underlying.trim().toUpperCase();
        const expiries = this.getExpiries(targetUnderlying);
        const selectedExpiry = expiries.find((item) => item.toUpperCase() === String(requestedExpiry || '').toUpperCase())
            || expiries[0]
            || '';

        if (!selectedExpiry) {
            return {
                ok: false,
                error: `No active option expiries found for underlying "${targetUnderlying}".`
            };
        }

        const inflightKey = `${targetUnderlying}:${selectedExpiry}:${strikeRange}`;
        const existingInflight = this.inflightChains.get(inflightKey);
        if (existingInflight) {
            return existingInflight;
        }

        const run = this._buildOptionChain(targetUnderlying, selectedExpiry, expiries, strikeRange);
        this.inflightChains.set(inflightKey, run);
        try {
            return await run;
        } finally {
            if (this.inflightChains.get(inflightKey) === run) {
                this.inflightChains.delete(inflightKey);
            }
        }
    }

    async _buildOptionChain(targetUnderlying, selectedExpiry, expiries, strikeRange = 12) {

        const ticks = this.getLatestTicks ? this.getLatestTicks() : {};
        const spotRef = this.instrumentService.getSpotInstrument?.(targetUnderlying) || null;
        let spotPrice = 0;
        let spotSource = 'estimated';

        if (spotRef) {
            const spotPacket = ticks[spotRef.symbol];
            if (spotPacket && !spotPacket.stale && Number(spotPacket.tick?.ltp) > 0) {
                spotPrice = Number(spotPacket.tick.ltp);
                spotSource = 'live';
            }
        }

        const rawOptions = this.instrumentService.getOptionsByUnderlyingAndExpiry(targetUnderlying, selectedExpiry);
        if (rawOptions.length === 0) {
            return {
                ok: false,
                error: `No option contracts found for "${targetUnderlying}" expiry "${selectedExpiry}".`
            };
        }

        const now = Date.now();
        const cacheKey = `${targetUnderlying}:${selectedExpiry}`;

        // Fetch official Angel One Option Greeks & PCR (cached for 60s)
        let officialGreeksMap = new Map();
        let brokerPcr = null;
        const cachedGreeks = this.greeksCache.get(cacheKey);
        let sdk = null;

        try {
            await this.sessionManager.getValidSession();
            sdk = this.sessionManager.getSdk();
        } catch (err) {
            logInfo('Option chain session note', { message: err?.message });
        }

        if (cachedGreeks && now - cachedGreeks.timestamp < 60_000) {
            officialGreeksMap = cachedGreeks.officialGreeksMap;
            brokerPcr = cachedGreeks.brokerPcr;
        } else if (sdk) {
            try {
                const [greeksRes, pcrRes] = await Promise.allSettled([
                    brokerCall('optionGreek', () => sdk.optionGreek({ name: targetUnderlying, expirydate: selectedExpiry }), {
                        retryable: true,
                        dedupeKey: `greek:${cacheKey}`,
                        cacheTtlMs: 60_000
                    }),
                    brokerCall('unspecifiedRead', () => sdk.putCallRatio(), {
                        retryable: true,
                        dedupeKey: 'pcr',
                        cacheTtlMs: 60_000
                    })
                ]);

                if (greeksRes.status === 'fulfilled' && Array.isArray(greeksRes.value?.data)) {
                    for (const item of greeksRes.value.data) {
                        const key = `${parseFloat(item.strikePrice || 0)}:${item.optionType?.toUpperCase()}`;
                        officialGreeksMap.set(key, {
                            iv: parseFloat(item.impliedVolatility || 0),
                            delta: parseFloat(item.delta || 0),
                            theta: parseFloat(item.theta || 0),
                            gamma: parseFloat(item.gamma || 0),
                            vega: parseFloat(item.vega || 0),
                            volume: parseFloat(item.tradeVolume || 0)
                        });
                    }
                }

                if (pcrRes.status === 'fulfilled' && Array.isArray(pcrRes.value?.data)) {
                    const match = pcrRes.value.data.find(x => x.tradingSymbol?.includes(targetUnderlying));
                    if (match?.pcr) {
                        brokerPcr = parseFloat(match.pcr);
                    }
                }

                this.greeksCache.set(cacheKey, {
                    officialGreeksMap,
                    brokerPcr,
                    timestamp: now
                });
            } catch (err) {
                if (cachedGreeks) {
                    officialGreeksMap = cachedGreeks.officialGreeksMap;
                    brokerPcr = cachedGreeks.brokerPcr;
                }
                logInfo('Option Greeks API note: Using real-time calculation model', { message: err?.message });
            }
        }

        // Fetch live spot quote if not in live WebSocket ticks
        const quoteCacheEntry = this.quoteCache.get(cacheKey);
        let quoteMap = (quoteCacheEntry && now - quoteCacheEntry.timestamp < this.QUOTE_TTL_MS)
            ? quoteCacheEntry.quotes
            : null;

        if (!spotPrice && spotRef && sdk) {
            const cachedSpotQuote = quoteMap?.get(`${spotRef.exchange}:${spotRef.token}`);
            if (cachedSpotQuote && Number(cachedSpotQuote.ltp) > 0) {
                spotPrice = Number(cachedSpotQuote.ltp);
                spotSource = 'quote';
            } else {
                const spotQuotes = await this.fetchMarketQuotes(sdk, [spotRef]);
                const sq = spotQuotes.get(`${spotRef.exchange}:${spotRef.token}`);
                if (sq && Number(sq.ltp) > 0) {
                    spotPrice = Number(sq.ltp);
                    spotSource = 'quote';
                }
            }
        }

        if (!spotPrice) {
            const uniqueStrikes = Array.from(new Set(rawOptions.map((o) => o.strike).filter(Number.isFinite))).sort((a, b) => a - b);
            spotPrice = uniqueStrikes[Math.floor(uniqueStrikes.length / 2)] || 0;
            if (spotPrice > 0) spotSource = 'estimated';
        }

        // Group all available raw options by strike. Only live quote availability limits individual contract values.
        const rawStrikeMap = new Map();
        for (const opt of rawOptions) {
            const strike = opt.strike;
            if (strike === null || !Number.isFinite(strike)) continue;
            if (!rawStrikeMap.has(strike)) {
                rawStrikeMap.set(strike, { strikePrice: strike, callOpt: null, putOpt: null });
            }
            if (opt.symbol.endsWith('CE')) rawStrikeMap.get(strike).callOpt = opt;
            else if (opt.symbol.endsWith('PE')) rawStrikeMap.get(strike).putOpt = opt;
        }

        const sortedRawStrikes = Array.from(rawStrikeMap.values()).sort((a, b) => a.strikePrice - b.strikePrice);
        let atmStrike = sortedRawStrikes[0]?.strikePrice || 0;
        let minDiff = Infinity;
        for (const item of sortedRawStrikes) {
            const diff = Math.abs(item.strikePrice - spotPrice);
            if (diff < minDiff) {
                minDiff = diff;
                atmStrike = item.strikePrice;
            }
        }

        const atmIdx = Math.max(0, sortedRawStrikes.findIndex((item) => item.strikePrice === atmStrike));
        const halfWindow = Math.max(5, Number(strikeRange) || 12);
        const startIdx = Math.max(0, atmIdx - halfWindow);
        const endIdx = Math.min(sortedRawStrikes.length, atmIdx + halfWindow + 1);
        const visibleRawStrikes = sortedRawStrikes.slice(startIdx, endIdx);

        // Fetch live FULL marketData quotes for contracts not already in WebSocket ticks (single <=50 NFO batch for default 12-strike window).
        if (!quoteMap && sdk) {
            const toQuote = [];
            if (!spotPrice && spotRef) toQuote.push(spotRef);
            for (const row of visibleRawStrikes) {
                if (row.callOpt && !ticks[row.callOpt.symbol]?.tick) toQuote.push(row.callOpt);
                if (row.putOpt && !ticks[row.putOpt.symbol]?.tick) toQuote.push(row.putOpt);
            }
            quoteMap = await this.fetchMarketQuotes(sdk, toQuote);
            this.quoteCache.set(cacheKey, { timestamp: now, quotes: quoteMap });
        }
        quoteMap = quoteMap || new Map();

        // Time to expiry in years
        const expiryMs = parseExpiryTimestamp(selectedExpiry);
        const diffMs = Math.max(1000, expiryMs - Date.now());
        const tYears = Math.max(0.001, diffMs / (365 * 24 * 60 * 60 * 1000));

        const buildContract = (opt, strike, typeStr) => {
            if (!opt) return null;
            const isCall = typeStr === 'CE';
            const tickPacket = ticks[opt.symbol];
            const tick = (!tickPacket?.stale && tickPacket?.tick) ? tickPacket.tick : null;
            const quote = quoteMap.get(`${opt.exchange}:${opt.token}`) || null;

            const officialGreek = officialGreeksMap.get(`${strike}:${typeStr}`);
            const greeks = officialGreek || calculateBlackScholesGreeks(spotPrice || strike, strike, tYears, 0.07, 0.14, typeStr);

            const liveLtp = Number(tick?.ltp);
            const quoteLtp = Number(quote?.ltp);
            const hasLive = Number.isFinite(liveLtp) && liveLtp > 0;
            const hasQuote = Number.isFinite(quoteLtp) && quoteLtp > 0;

            const approxPrice = Math.max(
                0.05,
                isCall
                    ? Math.max(0, (spotPrice || strike) - strike) + (greeks.vega * 2.5)
                    : Math.max(0, strike - (spotPrice || strike)) + (greeks.vega * 2.5)
            );
            const ltp = hasLive ? liveLtp : (hasQuote ? quoteLtp : approxPrice);
            const closePrice = Number(tick?.close ?? quote?.close ?? 0);
            const change = Number.isFinite(Number(quote?.netChange)) && !hasLive
                ? Number(quote.netChange)
                : (closePrice > 0 ? +(ltp - closePrice).toFixed(2) : 0);
            const changePct = Number.isFinite(Number(quote?.percentChange)) && !hasLive
                ? Number(quote.percentChange)
                : (closePrice > 0 ? +(((ltp - closePrice) / closePrice) * 100).toFixed(2) : 0);

            const oi = Number(tick?.openInterest ?? quote?.opnInterest ?? 0);
            const volume = Number(tick?.volume ?? quote?.tradeVolume ?? officialGreek?.volume ?? 0);

            const moneyness = strike === atmStrike
                ? 'ATM'
                : (isCall ? (strike < atmStrike ? 'ITM' : 'OTM') : (strike > atmStrike ? 'ITM' : 'OTM'));

            return {
                symbol: opt.symbol,
                token: opt.token,
                lotSize: opt.lotSize,
                exchange: opt.exchange,
                ltp: +ltp.toFixed(2),
                change: +change.toFixed(2),
                changePct: +changePct.toFixed(2),
                oi: Number.isFinite(oi) ? oi : 0,
                changeOi: 0,
                volume: Number.isFinite(volume) ? volume : 0,
                iv: greeks.iv,
                delta: greeks.delta,
                theta: greeks.theta,
                gamma: greeks.gamma,
                vega: greeks.vega,
                moneyness,
                estimated: !hasLive && !hasQuote,
                tradable: hasLive || hasQuote
            };
        };

        const visibleStrikes = visibleRawStrikes.map((row) => ({
            strikePrice: row.strikePrice,
            isAtm: row.strikePrice === atmStrike,
            call: buildContract(row.callOpt, row.strikePrice, 'CE'),
            put: buildContract(row.putOpt, row.strikePrice, 'PE')
        }));

        let totalCallOI = 0;
        let totalPutOI = 0;
        for (const item of visibleStrikes) {
            if (item.call) totalCallOI += (item.call.oi || 0);
            if (item.put) totalPutOI += (item.put.oi || 0);
        }

        const calculatedPcr = totalCallOI > 0 ? +(totalPutOI / totalCallOI).toFixed(2) : 1.0;
        const pcr = brokerPcr !== null ? brokerPcr : calculatedPcr;

        let maxPain = atmStrike;
        let minLoss = Infinity;
        for (const sTarget of visibleStrikes) {
            const S = sTarget.strikePrice;
            let totalLoss = 0;
            for (const item of visibleStrikes) {
                const K = item.strikePrice;
                if (item.call && S > K) totalLoss += (S - K) * (item.call.oi || 0);
                if (item.put && K > S) totalLoss += (K - S) * (item.put.oi || 0);
            }
            if (totalLoss < minLoss) {
                minLoss = totalLoss;
                maxPain = S;
            }
        }

        const hasEstimatedValues = spotSource === 'estimated'
            || visibleStrikes.some((s) => s.call?.estimated || s.put?.estimated);
        return {
            ok: true,
            underlying: targetUnderlying,
            spotPrice: +spotPrice.toFixed(2),
            spotSource,
            hasEstimatedValues,
            lastUpdated: now,
            expiry: selectedExpiry,
            expiries,
            atmStrike,
            maxPain,
            pcr,
            totalCallOI,
            totalPutOI,
            strikes: visibleStrikes
        };
    }
}
