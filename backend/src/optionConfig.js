export const OPTION_CONFIG = {
    // Visible & subscribed strike windows around ATM
    DISPLAY_STRIKE_RANGE: 10,     // ATM +/- 10 strikes = 21 rows
    SUBSCRIBE_STRIKE_RANGE: 12,   // ATM +/- 12 strikes = 25 rows (prevents blank rows on shift)
    HYSTERESIS_STRIKES: 1,        // Re-centre only after spot moves > 1 full strike past current ATM

    // Spread thresholds (computed on mid price = (bid + ask) / 2)
    SPREAD_WARN_PCT: 0.02,        // 2% of mid price
    SPREAD_WARN_MIN_RS: 1,        // Minimum Rs 1 threshold so cheap OTM options don't false-alarm
    SPREAD_STRONG_WARN_RS: 5,     // Strong warning at >= Rs 5 spread

    // Volume threshold (in lots = dayVolume / lotSize)
    MIN_VOLUME_LOTS: 100,         // Soft warning below 100 lots

    // Stale quote thresholds (measured by receive time in ms)
    STALE_QUOTE_MS: 10_000,       // 10 seconds
    FAR_STRIKE_OFFSET: 3          // > 3 strikes from ATM checks whole WebSocket silence instead of per-strike tick
};
