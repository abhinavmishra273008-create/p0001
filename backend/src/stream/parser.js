const MODE_LENGTH = {
    1: 51,
    2: 123,
    3: 379
};
const PRICE_DIVISOR_EQUITY = 100n;
const PRICE_DIVISOR_CURRENCY = 10000000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
function isSafeBigInt(value) {
    const abs = value < 0n ? -value : value;
    return abs <= MAX_SAFE;
}
function toSafeNumber(value) {
    if (!isSafeBigInt(value)) {
        return null;
    }
    return Number(value);
}
function toPrice(value, isCurrency) {
    const divisor = isCurrency ? PRICE_DIVISOR_CURRENCY : PRICE_DIVISOR_EQUITY;
    const abs = value < 0n ? -value : value;
    if (abs > MAX_SAFE * divisor) {
        return null;
    }
    return Number(value) / Number(divisor);
}
function readToken(buffer) {
    const tokenSlice = buffer.subarray(2, 27);
    const nulIndex = tokenSlice.indexOf(0);
    const end = nulIndex >= 0 ? nulIndex : tokenSlice.length;
    return tokenSlice.subarray(0, end).toString('utf8');
}
function readBestFive(buffer, isCurrency) {
    const depth = [];
    for (let i = 0; i < 10; i += 1) {
        const start = 147 + i * 20;
        const flag = buffer.readInt16LE(start);
        const qty = buffer.readBigInt64LE(start + 2);
        const price = buffer.readBigInt64LE(start + 10);
        const orders = buffer.readInt16LE(start + 18);
        depth.push({
            flag,
            qty: toSafeNumber(qty),
            price: toPrice(price, isCurrency),
            orders
        });
    }
    return depth;
}
export function parseMarketDataPacket(buffer, isCurrency = false) {
    try {
        if (!Buffer.isBuffer(buffer)) {
            return { ok: false, error: { reason: 'invalid_type', detail: 'Input is not a buffer' } };
        }
        if (buffer.length < 1) {
            return { ok: false, error: { reason: 'truncated', detail: 'Buffer has no mode byte' } };
        }
        const mode = buffer.readUInt8(0);
        if (!(mode in MODE_LENGTH)) {
            return { ok: false, error: { reason: 'invalid_mode', detail: `Unsupported mode ${mode}` } };
        }
        const expectedLength = MODE_LENGTH[mode];
        if (buffer.length < expectedLength) {
            return {
                ok: false,
                error: { reason: 'truncated', detail: `Expected ${expectedLength} bytes, got ${buffer.length}` }
            };
        }
        if (buffer.length > expectedLength) {
            return {
                ok: false,
                error: { reason: 'oversized', detail: `Expected ${expectedLength} bytes, got ${buffer.length}` }
            };
        }
        const exchangeType = buffer.readUInt8(1);
        const token = readToken(buffer);
        const sequenceNumber = buffer.readBigInt64LE(27);
        const exchangeTimestamp = buffer.readBigInt64LE(35);
        const ltpRaw = buffer.readBigInt64LE(43);
        const data = {
            mode: mode,
            exchangeType,
            token,
            sequenceNumber: sequenceNumber.toString(),
            exchangeTimestamp: toSafeNumber(exchangeTimestamp) ?? 0,
            ltp: toPrice(ltpRaw, isCurrency)
        };
        if (mode >= 2) {
            data.lastTradedQty = toSafeNumber(buffer.readBigInt64LE(51));
            data.avgTradedPrice = toPrice(buffer.readBigInt64LE(59), isCurrency);
            data.volume = toSafeNumber(buffer.readBigInt64LE(67));
            data.totalBuyQty = toSafeNumber(BigInt(Math.round(buffer.readDoubleLE(75))));
            data.totalSellQty = toSafeNumber(BigInt(Math.round(buffer.readDoubleLE(83))));
            data.open = toPrice(buffer.readBigInt64LE(91), isCurrency);
            data.high = toPrice(buffer.readBigInt64LE(99), isCurrency);
            data.low = toPrice(buffer.readBigInt64LE(107), isCurrency);
            data.close = toPrice(buffer.readBigInt64LE(115), isCurrency);
        }
        if (mode === 3) {
            data.lastTradedTimestamp = toSafeNumber(buffer.readBigInt64LE(123));
            data.openInterest = toSafeNumber(buffer.readBigInt64LE(131));
            data.bestFive = readBestFive(buffer, isCurrency);
            data.upperCircuit = toPrice(buffer.readBigInt64LE(347), isCurrency);
            data.lowerCircuit = toPrice(buffer.readBigInt64LE(355), isCurrency);
            data.yearHigh = toPrice(buffer.readBigInt64LE(363), isCurrency);
            data.yearLow = toPrice(buffer.readBigInt64LE(371), isCurrency);
        }
        return { ok: true, data };
    }
    catch (error) {
        return {
            ok: false,
            error: {
                reason: 'malformed',
                detail: error instanceof Error ? error.message : 'Unknown parsing error'
            }
        };
    }
}
