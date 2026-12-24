import { OPTION_CONFIG } from '../optionConfig.js';
import { parseExpiryTimestamp } from './instrumentMasterService.js';

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
// Indian index and stock options expire at the 15:30 IST close of the expiry day.
const EXPIRY_CLOSE_MS = 15.5 * 60 * 60 * 1000;

/** Years left to expiry for an Angel expiry string like 26DEC2026 (7 days when unknown). */
function yearsToExpiry(expiry, now = Date.now()) {
    const day = parseExpiryTimestamp(String(expiry || ''));
    if (!(day > 0)) return 7 / 365;
    return Math.max(0.0005, (day + EXPIRY_CLOSE_MS - now) / YEAR_MS);
}

export function parseStrikeSelection(selection = 'ATM') {
    const raw = String(selection || '').trim().toUpperCase();
    if (!raw || raw === 'ATM') {
        return { kind: 'ATM', offset: 0 };
    }
    const match = /^(ITM|OTM)\s*(\d+)$/.exec(raw);
    if (!match) return null;
    const offset = parseInt(match[2], 10);
    if (!Number.isInteger(offset) || offset <= 0) return null;
    return { kind: match[1], offset };
}

/**
 * Find ATM strike nearest to spotPrice from ascending sorted strikes.
 * On exact tie (e.g. 24225 between 24200 and 24250), picks the higher strike.
 */
export function findAtmStrike(sortedStrikes, spotPrice) {
    if (!Array.isArray(sortedStrikes) || sortedStrikes.length === 0) return null;
    if (!Number.isFinite(spotPrice) || spotPrice <= 0) return null;

    let atmIndex = 0;
    let minDiff = Infinity;
    for (let i = 0; i < sortedStrikes.length; i += 1) {
        const diff = Math.abs(sortedStrikes[i] - spotPrice);
        if (diff < minDiff || Math.abs(diff - minDiff) < 1e-9) {
            minDiff = diff;
            atmIndex = i;
        }
    }
    return { atmStrike: sortedStrikes[atmIndex], atmIndex };
}

export function inferStrikeStep(sortedStrikes, aroundIndex = 0) {
    if (!Array.isArray(sortedStrikes) || sortedStrikes.length < 2) return 0;
    const idx = Math.max(0, Math.min(sortedStrikes.length - 2, aroundIndex));
    const step = sortedStrikes[idx + 1] - sortedStrikes[idx];
    return step > 0 ? step : 0;
}

/**
 * Hysteresis check: re-centre only when spot moves > 1 full strike step past current ATM.
 */
export function shouldRecenterAtm(currentAtm, spotPrice, strikeStep, hysteresisStrikes = OPTION_CONFIG.HYSTERESIS_STRIKES) {
    if (!Number.isFinite(currentAtm) || currentAtm <= 0) return true;
    if (!Number.isFinite(spotPrice) || spotPrice <= 0) return false;
    if (!Number.isFinite(strikeStep) || strikeStep <= 0) return true;
    return Math.abs(spotPrice - currentAtm) > strikeStep * hysteresisStrikes;
}

/**
 * Mirrored moneyness classification for CE and PE.
 */
export function classifyStrikeMoneyness(strike, atmStrike, optionType) {
    if (strike === atmStrike) return 'ATM';
    const isCall = String(optionType).toUpperCase() === 'CE';
    if (isCall) {
        return strike < atmStrike ? 'ITM' : 'OTM';
    }
    return strike > atmStrike ? 'ITM' : 'OTM';
}

/**
 * Canonical strike-selection function.
 * Takes (underlying, expiry, CE|PE, selection) + spotPrice and returns the exact contract.
 */
export function resolveOptionContract({
    instrumentService,
    underlying,
    expiry,
    optionType,
    selection = 'ATM',
    spotPrice
}) {
    if (!instrumentService) {
        return { ok: false, error: 'Instrument service unavailable.' };
    }
    const type = String(optionType || '').trim().toUpperCase();
    if (type !== 'CE' && type !== 'PE') {
        return { ok: false, error: `Invalid optionType "${optionType}". Must be CE or PE.` };
    }
    if (!Number.isFinite(spotPrice) || spotPrice <= 0) {
        return { ok: false, error: `Spot price is missing or invalid for ${underlying}. Cannot resolve strike safely.` };
    }
    const parsedSel = parseStrikeSelection(selection);
    if (!parsedSel) {
        return { ok: false, error: `Invalid strike selection "${selection}". Use ATM, ITM N, or OTM N.` };
    }

    const rawOptions = instrumentService.getOptionsByUnderlyingAndExpiry(underlying, expiry);
    if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
        return { ok: false, error: `No option contracts found for ${underlying} expiry ${expiry}.` };
    }

    const byStrike = new Map();
    for (const opt of rawOptions) {
        if (!Number.isFinite(opt.strike) || opt.strike <= 0) continue;
        if (!opt.symbol.endsWith(type)) continue;
        if (!byStrike.has(opt.strike)) {
            byStrike.set(opt.strike, opt);
        }
    }

    const sortedStrikes = Array.from(byStrike.keys()).sort((a, b) => a - b);
    const atmResult = findAtmStrike(sortedStrikes, spotPrice);
    if (!atmResult) {
        return { ok: false, error: `Unable to determine ATM strike for ${underlying}.` };
    }

    const { atmStrike, atmIndex } = atmResult;
    let targetIndex = atmIndex;
    if (parsedSel.kind === 'ITM') {
        targetIndex = type === 'CE' ? atmIndex - parsedSel.offset : atmIndex + parsedSel.offset;
    } else if (parsedSel.kind === 'OTM') {
        targetIndex = type === 'CE' ? atmIndex + parsedSel.offset : atmIndex - parsedSel.offset;
    }

    if (targetIndex < 0 || targetIndex >= sortedStrikes.length) {
        return {
            ok: false,
            error: `Requested strike "${selection}" (${type}) is out of available strike range for ${underlying} ${expiry}.`
        };
    }

    const targetStrike = sortedStrikes[targetIndex];
    const opt = byStrike.get(targetStrike);
    const strikeStep = inferStrikeStep(sortedStrikes, atmIndex);

    return {
        ok: true,
        contract: {
            token: opt.token,
            symbol: opt.symbol,
            strike: targetStrike,
            lotSize: opt.lotSize || 1,
            exchange: opt.exchange,
            exchangeType: opt.exchangeType,
            expiry: opt.expiry,
            optionType: type,
            moneyness: classifyStrikeMoneyness(targetStrike, atmStrike, type),
            atmStrike,
            strikeStep,
            offsetFromAtm: targetIndex - atmIndex
        }
    };
}

function normalCdfApprox(x) {
    const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429;
    const p = 0.3275911;
    const sign = x < 0 ? -1 : 1;
    const absX = Math.abs(x) / Math.SQRT2;
    const t = 1.0 / (1.0 + p * absX);
    const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-absX * absX);
    return 0.5 * (1.0 + sign * y);
}

function estimateBsDelta(spot, strike, tYears, optionType, sigma = 0.15, r = 0.07) {
    if (tYears <= 0.0001 || spot <= 0 || strike <= 0 || sigma <= 0) {
        return optionType === 'CE' ? (spot >= strike ? 0.85 : 0.15) : (spot <= strike ? -0.85 : -0.15);
    }
    const d1 = (Math.log(spot / strike) + (r + 0.5 * sigma * sigma) * tYears) / (sigma * Math.sqrt(tYears));
    const nd1 = normalCdfApprox(d1);
    return optionType === 'CE' ? nd1 : nd1 - 1;
}

/**
 * Resolves the CE or PE option contract closest to a target absolute Delta (e.g. 0.30, 0.50).
 * Uses live OptionChainService Greeks when available and falls back to Black-Scholes delta.
 */
export async function resolveOptionContractByDelta({
    instrumentService,
    optionChainService = null,
    underlying,
    expiry,
    optionType,
    targetDelta = 0.5,
    spotPrice = 0
}) {
    if (!instrumentService) {
        return { ok: false, error: 'Instrument service unavailable.' };
    }
    const type = String(optionType || '').trim().toUpperCase();
    if (type !== 'CE' && type !== 'PE') {
        return { ok: false, error: `Invalid optionType "${optionType}". Must be CE or PE.` };
    }
    const absTarget = Math.min(0.99, Math.max(0.01, Math.abs(Number(targetDelta) || 0.5)));

    let chainRows = [];
    let chainSpot = Number(spotPrice || 0);
    let chainAtm = 0;
    let chainHadOnlyEstimated = false;
    if (optionChainService?.getOptionChain) {
        try {
            const chain = await optionChainService.getOptionChain(underlying, expiry, 12);
            const rows = Array.isArray(chain?.rows) && chain.rows.length > 0
                ? chain.rows
                : (Array.isArray(chain?.strikes) ? chain.strikes : []);
            const isEstimatedSpot = chain?.spotSource === 'estimated';
            if (rows.length > 0) {
                const liveRows = rows.filter((row) => {
                    const leg = type === 'CE' ? (row.ce || row.call) : (row.pe || row.put);
                    return leg && leg.estimated !== true;
                });
                if (liveRows.length > 0 && !isEstimatedSpot) {
                    chainRows = liveRows;
                    if (Number(chain.spotPrice) > 0) chainSpot = Number(chain.spotPrice);
                    if (Number(chain.atmStrike) > 0) chainAtm = Number(chain.atmStrike);
                } else if (isEstimatedSpot || liveRows.length === 0) {
                    // Never trade on estimated option chain values!
                    chainHadOnlyEstimated = true;
                }
            }
        } catch {
            // Fall back to Black-Scholes delta over instrument directory only when live spotPrice is provided
        }
    }

    if (chainHadOnlyEstimated && !(Number(spotPrice) > 0)) {
        return { ok: false, error: `ESTIMATED_OPTION_DATA_BLOCKED: option chain for ${underlying} contains only estimated values (no live quote); trading blocked.` };
    }

    if (chainRows.length > 0) {
        let bestRow = null;
        let bestLeg = null;
        let bestDiff = Infinity;
        for (const row of chainRows) {
            const leg = type === 'CE' ? (row.ce || row.call) : (row.pe || row.put);
            if (!leg?.symbol || !leg?.token) continue;
            const delta = Number(leg.delta);
            if (!Number.isFinite(delta) || delta === 0) continue;
            const diff = Math.abs(Math.abs(delta) - absTarget);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestRow = row;
                bestLeg = leg;
            }
        }
        if (bestRow && bestLeg) {
            const inst = instrumentService.getBySymbol?.(bestLeg.symbol);
            return {
                ok: true,
                contract: {
                    token: String(bestLeg.token),
                    symbol: bestLeg.symbol,
                    strike: Number(bestRow.strikePrice),
                    lotSize: inst?.lotSize || bestLeg.lotSize || 1,
                    exchange: inst?.exchange || bestLeg.exchange || 'NFO',
                    exchangeType: inst?.exchangeType || 2,
                    expiry: inst?.expiry || expiry,
                    optionType: type,
                    delta: Number(bestLeg.delta),
                    moneyness: classifyStrikeMoneyness(Number(bestRow.strikePrice), chainAtm || chainSpot, type),
                    atmStrike: chainAtm
                }
            };
        }
    }

    if (!Number.isFinite(chainSpot) || chainSpot <= 0) {
        return { ok: false, error: `Spot price is missing or invalid for ${underlying}. Cannot resolve delta strike.` };
    }

    const rawOptions = instrumentService.getOptionsByUnderlyingAndExpiry(underlying, expiry) || [];
    const candidates = rawOptions.filter((opt) => Number.isFinite(opt.strike) && opt.strike > 0 && opt.symbol.endsWith(type));
    if (candidates.length === 0) {
        return { ok: false, error: `No option contracts found for ${underlying} expiry ${expiry}.` };
    }

    const sortedStrikes = Array.from(new Set(candidates.map((c) => c.strike))).sort((a, b) => a - b);
    const atmStrike = findAtmStrike(sortedStrikes, chainSpot)?.atmStrike || sortedStrikes[0];
    const tYears = yearsToExpiry(candidates[0]?.expiry || expiry);

    let bestOpt = null;
    let bestDelta = 0;
    let bestDiff = Infinity;
    for (const opt of candidates) {
        const delta = estimateBsDelta(chainSpot, opt.strike, tYears, type);
        const diff = Math.abs(Math.abs(delta) - absTarget);
        if (diff < bestDiff) {
            bestDiff = diff;
            bestOpt = opt;
            bestDelta = +delta.toFixed(3);
        }
    }

    return {
        ok: true,
        contract: {
            token: bestOpt.token,
            symbol: bestOpt.symbol,
            strike: bestOpt.strike,
            lotSize: bestOpt.lotSize || 1,
            exchange: bestOpt.exchange,
            exchangeType: bestOpt.exchangeType,
            expiry: bestOpt.expiry,
            optionType: type,
            delta: bestDelta,
            moneyness: classifyStrikeMoneyness(bestOpt.strike, atmStrike, type),
            atmStrike
        }
    };
}

/**
 * Resolves an exact strike price contract for an underlying, expiry, and CE/PE optionType.
 */
export function resolveOptionContractByStrike({
    instrumentService,
    underlying,
    expiry,
    optionType,
    strikePrice,
    spotPrice = 0
}) {
    if (!instrumentService) {
        return { ok: false, error: 'Instrument service unavailable.' };
    }
    const type = String(optionType || '').trim().toUpperCase();
    if (type !== 'CE' && type !== 'PE') {
        return { ok: false, error: `Invalid optionType "${optionType}". Must be CE or PE.` };
    }
    const target = Number(strikePrice);
    if (!Number.isFinite(target) || target <= 0) {
        return { ok: false, error: 'Strike price must be a positive number.' };
    }

    const rawOptions = instrumentService.getOptionsByUnderlyingAndExpiry(underlying, expiry) || [];
    const candidates = rawOptions.filter((opt) => Number.isFinite(opt.strike) && opt.strike > 0 && opt.symbol.endsWith(type));
    if (candidates.length === 0) {
        return { ok: false, error: `No option contracts found for ${underlying} expiry ${expiry}.` };
    }

    let bestOpt = candidates.find((opt) => Math.abs(opt.strike - target) < 1e-6);
    if (!bestOpt) {
        bestOpt = candidates.reduce((best, opt) => (
            Math.abs(opt.strike - target) < Math.abs(best.strike - target) ? opt : best
        ), candidates[0]);
    }
    const sortedStrikes = Array.from(new Set(candidates.map((c) => c.strike))).sort((a, b) => a - b);
    const atmStrike = spotPrice > 0 ? (findAtmStrike(sortedStrikes, spotPrice)?.atmStrike || bestOpt.strike) : bestOpt.strike;

    return {
        ok: true,
        contract: {
            token: bestOpt.token,
            symbol: bestOpt.symbol,
            strike: bestOpt.strike,
            lotSize: bestOpt.lotSize || 1,
            exchange: bestOpt.exchange,
            exchangeType: bestOpt.exchangeType,
            expiry: bestOpt.expiry,
            optionType: type,
            moneyness: classifyStrikeMoneyness(bestOpt.strike, atmStrike, type),
            atmStrike
        }
    };
}

export function extractBidAskFromTick(tick) {
    if (!tick) return { bid: 0, ask: 0 };
    if (Number.isFinite(Number(tick.bid)) && Number.isFinite(Number(tick.ask))) {
        return { bid: Number(tick.bid), ask: Number(tick.ask) };
    }
    const depth = Array.isArray(tick.bestFive) ? tick.bestFive : [];
    if (depth.length === 0) return { bid: 0, ask: 0 };

    const bids = depth.filter((d, idx) => (d.flag === 1 || (d.flag !== 0 && idx < 5)) && Number(d.price) > 0);
    const asks = depth.filter((d, idx) => (d.flag === 0 || (d.flag !== 1 && idx >= 5)) && Number(d.price) > 0);

    const bestBid = bids.length > 0 ? Math.max(...bids.map((b) => Number(b.price))) : 0;
    const bestAsk = asks.length > 0 ? Math.min(...asks.map((a) => Number(a.price))) : 0;
    return { bid: bestBid, ask: bestAsk };
}

/**
 * Pre-order validation for option trades.
 * Hard blocks: missing contract, market closed, socket disconnected, bid=0 or ask=0.
 * Warnings: spread on mid price, volume < 100 lots, stale quote (>10s).
 */
export function validateOptionOrderPrecheck({
    contract,
    tickPacket,
    feedState,
    marketOpen = true,
    strikeOffsetFromAtm = 0,
    now = Date.now(),
    config = OPTION_CONFIG
}) {
    const warnings = [];

    if (!contract) {
        return { allowed: false, blockReason: 'Option contract is missing or unresolved.', warnings };
    }
    if (!marketOpen) {
        return { allowed: false, blockReason: 'Market is closed. Option order blocked.', warnings };
    }
    const wsState = feedState?.state || 'DISCONNECTED';
    if (wsState === 'DISCONNECTED' || wsState === 'RECONNECTING') {
        return { allowed: false, blockReason: `WebSocket is ${wsState}. Live quote required before placing option order.`, warnings };
    }

    const tick = tickPacket?.tick || tickPacket;
    if (!tick) {
        return { allowed: false, blockReason: `No live quote available for ${contract.symbol}.`, warnings };
    }

    const { bid, ask } = extractBidAskFromTick(tick);
    if (bid <= 0 || ask <= 0) {
        return { allowed: false, blockReason: `Invalid bid/ask quote for ${contract.symbol} (bid=${bid}, ask=${ask}).`, warnings };
    }

    // 1. Stale quote check (by receive time)
    const tickReceivedAt = Number(tickPacket?.updatedAt || 0);
    const isFarStrike = Math.abs(strikeOffsetFromAtm) > config.FAR_STRIKE_OFFSET;
    if (isFarStrike) {
        const wsLastTick = Number(feedState?.lastTickTime || 0);
        if (!wsLastTick || (now - wsLastTick) > config.STALE_QUOTE_MS) {
            warnings.push({
                code: 'STALE_WS_FEED',
                severity: 'warning',
                message: `WebSocket feed has been silent for over ${config.STALE_QUOTE_MS / 1000}s.`
            });
        }
    } else if (!tickReceivedAt || (now - tickReceivedAt) > config.STALE_QUOTE_MS) {
        warnings.push({
            code: 'STALE_QUOTE',
            severity: 'warning',
            message: `Quote for ${contract.symbol} is older than ${config.STALE_QUOTE_MS / 1000}s.`
        });
    }

    // 2. Spread check on mid price
    const mid = (bid + ask) / 2;
    const spread = ask - bid;
    if (spread >= config.SPREAD_STRONG_WARN_RS) {
        warnings.push({
            code: 'WIDE_SPREAD_STRONG',
            severity: 'strong',
            message: `Wide bid-ask spread on ${contract.symbol}: ₹${spread.toFixed(2)} (bid ₹${bid}, ask ₹${ask}).`
        });
    } else if (spread > Math.max(config.SPREAD_WARN_PCT * mid, config.SPREAD_WARN_MIN_RS)) {
        warnings.push({
            code: 'WIDE_SPREAD',
            severity: 'warning',
            message: `Bid-ask spread ₹${spread.toFixed(2)} exceeds ${(config.SPREAD_WARN_PCT * 100).toFixed(0)}% of mid price (₹${mid.toFixed(2)}).`
        });
    }

    // 3. Volume check in lots
    const lotSize = Math.max(1, Number(contract.lotSize || 1));
    const dayVolume = Number(tick.volume || 0);
    const volumeLots = dayVolume / lotSize;
    if (volumeLots < config.MIN_VOLUME_LOTS) {
        warnings.push({
            code: 'LOW_VOLUME',
            severity: 'warning',
            message: `Low day volume on ${contract.symbol}: ${Math.floor(volumeLots)} lots (< ${config.MIN_VOLUME_LOTS} lots).`
        });
    }

    return {
        allowed: true,
        blockReason: null,
        warnings,
        metrics: { bid, ask, mid, spread, volumeLots }
    };
}
