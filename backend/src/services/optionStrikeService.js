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
        return { ok: false, code: 'NO_SPOT', error: `There is no live price of ${underlying} yet, so its strike cannot be chosen.` };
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
            code: 'NOT_LISTED',
            error: `There is no strike "${selection}" (${type}) for ${underlying} ${expiry}.`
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
 * The CE or PE contract whose delta is closest to the target (e.g. 0.30), out of all strikes of the expiry.
 * Deltas are Angel's option Greeks; for a strike without one it is worked out from the live index price.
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
    const type = String(optionType || '').trim().toUpperCase();
    if (type !== 'CE' && type !== 'PE') {
        return { ok: false, error: `Invalid optionType "${optionType}". Must be CE or PE.` };
    }
    const contracts = instrumentService.getOptionsByUnderlyingAndExpiry(underlying, expiry)
        .filter((opt) => opt.strike > 0 && opt.symbol.endsWith(type));
    if (contracts.length === 0) {
        return { ok: false, code: 'NOT_LISTED', error: `No option contracts found for ${underlying} expiry ${expiry}.` };
    }
    const greeks = await optionChainService?.loadGreeks(underlying, expiry).catch(() => null);
    const tYears = yearsToExpiry(expiry);
    const deltaOf = (strike) => {
        const official = greeks?.byContract.get(`${strike}:${type}`)?.delta;
        if (official) return official;
        return spotPrice > 0 ? estimateBsDelta(spotPrice, strike, tYears, type) : NaN;
    };

    const target = Math.min(0.99, Math.max(0.01, Math.abs(Number(targetDelta) || 0.5)));
    let best = null;
    for (const contract of contracts) {
        const delta = deltaOf(contract.strike);
        const distance = Math.abs(Math.abs(delta) - target);
        if (Number.isFinite(distance) && !(distance >= best?.distance)) best = { contract, delta, distance };
    }
    if (!best) {
        return { ok: false, code: 'NO_SPOT', error: `There is no live price of ${underlying} and there are no Greeks yet, so the strike cannot be chosen by delta.` };
    }
    const atmStrike = findAtmStrike(contracts.map((contract) => contract.strike), spotPrice)?.atmStrike ?? 0;
    return { ok: true, contract: { ...describeContract(best.contract, type, atmStrike), delta: +best.delta.toFixed(3) } };
}

function describeContract(contract, optionType, atmStrike) {
    return {
        token: contract.token,
        symbol: contract.symbol,
        strike: contract.strike,
        lotSize: contract.lotSize || 1,
        exchange: contract.exchange,
        exchangeType: contract.exchangeType,
        expiry: contract.expiry,
        optionType,
        moneyness: atmStrike > 0 ? classifyStrikeMoneyness(contract.strike, atmStrike, optionType) : null,
        atmStrike
    };
}

/** The contract with exactly this strike. A strike that is not listed is never replaced by another one. */
export function resolveOptionContractByStrike({
    instrumentService,
    underlying,
    expiry,
    optionType,
    strikePrice,
    spotPrice = 0
}) {
    const type = String(optionType || '').trim().toUpperCase();
    if (type !== 'CE' && type !== 'PE') {
        return { ok: false, error: `Invalid optionType "${optionType}". Must be CE or PE.` };
    }
    const target = Number(strikePrice);
    if (!Number.isFinite(target) || target <= 0) {
        return { ok: false, code: 'NOT_LISTED', error: 'Strike price must be a positive number.' };
    }
    const contracts = instrumentService.getOptionsByUnderlyingAndExpiry(underlying, expiry)
        .filter((opt) => opt.strike > 0 && opt.symbol.endsWith(type));
    if (contracts.length === 0) {
        return { ok: false, code: 'NOT_LISTED', error: `No option contracts found for ${underlying} expiry ${expiry}.` };
    }
    const contract = contracts.find((opt) => Math.abs(opt.strike - target) < 1e-6);
    if (!contract) {
        const strikes = contracts.map((opt) => opt.strike);
        const near = [strikes.findLast((strike) => strike < target), strikes.find((strike) => strike > target)].filter(Boolean);
        return { ok: false, code: 'NOT_LISTED', error: `Strike ${target} is not listed for ${underlying} ${expiry}. Nearest: ${near.join(' and ')}.` };
    }
    const atmStrike = findAtmStrike(contracts.map((opt) => opt.strike), spotPrice)?.atmStrike ?? 0;
    return { ok: true, contract: describeContract(contract, type, atmStrike) };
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
