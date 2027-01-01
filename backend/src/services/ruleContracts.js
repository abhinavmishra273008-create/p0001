// Finds the option contracts a strike rule trades now ("ATM call of the nearest expiry"). Both algos use it.
import {
    resolveOptionContract,
    resolveOptionContractByDelta,
    resolveOptionContractByStrike
} from './optionStrikeService.js';

// The at-the-money strike moves with the index, so a contract is looked up again after this time.
const LOOK_UP_MS = 5_000;
// The same after a look-up that found nothing, e.g. because there is no index price yet.
const FAILED_LOOK_UP_MS = 1_000;
const SPOT_ASK_MS = 5_000;

const SPOT_NAMES = {
    NIFTY: 'Nifty 50',
    BANKNIFTY: 'Nifty Bank',
    FINNIFTY: 'Nifty Fin Service',
    MIDCPNIFTY: 'NIFTY MID SELECT',
    SENSEX: 'SENSEX'
};

// More selections than this are never in use at the same time; the strike preview adds one per input.
const MAX_LOOK_UPS = 200;

/** Which side a leg trades: 'CE' or 'PE', null when its rule has a fixed symbol. */
export function legOptionType(rule, legKey) {
    if (!rule?.strikeSelection?.enabled) return null;
    if (legKey.endsWith(':PE')) return 'PE';
    if (legKey.endsWith(':CE')) return 'CE';
    return rule.strikeSelection.optionType === 'PE' ? 'PE' : 'CE';
}

export class RuleContracts {
    constructor({ instrumentService, optionChainService = null, getLatestTicks }) {
        this.instrumentService = instrumentService;
        this.optionChainService = optionChainService;
        this.getLatestTicks = getLatestTicks;
        this.lookUps = new Map(); // selection -> { until, answer }: rules with the same selection share it
        this.byRule = new Map(); // rule id -> what forRule() found last
        this.pins = new Map(); // `${rule id}:${CE | PE}` -> the contract this side stays on
        this.askedSpot = new Map(); // underlying -> { at, price: promise }
    }

    spotInstrument(underlying = 'NIFTY') {
        const name = String(underlying || 'NIFTY').trim().toUpperCase();
        return this.instrumentService.getSpotInstrument(name)
            || this.instrumentService.getBySymbol(SPOT_NAMES[name] || name)
            || null;
    }

    /** Last index (stock) price of the live feed, 0 when there was none yet. */
    spotPrice(underlying) {
        const symbol = this.spotInstrument(underlying)?.symbol;
        return Number(this.getLatestTicks()[symbol]?.tick?.ltp) || 0;
    }

    /** The same from Angel's quotes, for the time before the first tick. CE and PE ask together: both wait for one answer. */
    askSpotPrice(underlying, expiry) {
        const last = this.askedSpot.get(underlying);
        if (last && Date.now() - last.at < SPOT_ASK_MS) return last.price;
        const price = this.quoteSpotPrice(underlying, expiry);
        this.askedSpot.set(underlying, { at: Date.now(), price });
        return price;
    }

    async quoteSpotPrice(underlying, expiry) {
        const chain = await this.optionChainService?.getOptionChain(underlying, expiry, 12).catch(() => null);
        // An estimated price is never traded on.
        return chain?.ok && chain.spotSource !== 'estimated' ? Number(chain.spotPrice) || 0 : 0;
    }

    /** Resolves to { ok: true, contract } or { ok: false, code, error }. */
    async resolve(selection, optionType) {
        const underlying = String(selection.underlying || 'NIFTY').trim().toUpperCase();
        const chosen = String(selection.expiry || '').trim().toUpperCase();
        const listed = this.instrumentService.getOptionExpiries(underlying);
        if (listed.length === 0) return { ok: false, code: 'NO_EXPIRY', error: `No option expiries found for ${underlying}` };
        // Nothing chosen means the nearest expiry of the day. A chosen one is never replaced by another.
        if (chosen && !listed.includes(chosen)) {
            return { ok: false, code: 'NO_EXPIRY', error: `The expiry ${chosen} of ${underlying} has passed or is not listed. Choose another expiry and save the rule.` };
        }
        const wanted = { instrumentService: this.instrumentService, underlying, expiry: chosen || listed[0], optionType };
        let spotPrice = this.spotPrice(underlying);
        if (selection.mode === 'EXACT_STRIKE') return resolveOptionContractByStrike({ ...wanted, strikePrice: selection.strikePrice, spotPrice });
        if (!(spotPrice > 0)) spotPrice = await this.askSpotPrice(underlying, wanted.expiry);
        if (selection.mode === 'DELTA') {
            return resolveOptionContractByDelta({ ...wanted, optionChainService: this.optionChainService, targetDelta: selection.targetDelta ?? 0.5, spotPrice });
        }
        return resolveOptionContract({ ...wanted, selection: selection.moneyness || 'ATM', spotPrice });
    }

    lookUp(selection, optionType) {
        const { underlying, expiry, mode, moneyness, targetDelta, strikePrice } = selection;
        const key = JSON.stringify([optionType, underlying, expiry, mode, moneyness, targetDelta, strikePrice]);
        const last = this.lookUps.get(key);
        if (last && Date.now() < last.until) return last.answer;
        const entry = { until: Infinity };
        entry.answer = this.resolve(selection, optionType)
            .catch((error) => ({ ok: false, code: 'FAILED', error: error.message }))
            .then((answer) => {
                entry.until = Date.now() + (answer.ok ? LOOK_UP_MS : FAILED_LOOK_UP_MS);
                return answer;
            });
        if (this.lookUps.size >= MAX_LOOK_UPS) this.lookUps.clear();
        this.lookUps.set(key, entry);
        return entry.answer;
    }

    /**
     * The contracts of a strike selection now: { CE, PE, errors: { CE, PE } }. null where it asks for none, or
     * where none can be found; errors then has { code, error }.
     */
    async find(selection) {
        const found = { CE: null, PE: null, errors: {} };
        const types = selection.optionType === 'BOTH' ? ['CE', 'PE'] : [selection.optionType === 'PE' ? 'PE' : 'CE'];
        await Promise.all(types.map(async (type) => {
            const answer = await this.lookUp(selection, type);
            if (answer.ok) found[type] = answer.contract;
            else found.errors[type] = answer;
        }));
        return found;
    }

    /** find() for a rule. The answer is kept for a moment, because this is asked at every price. */
    async forRule(rule) {
        const known = this.byRule.get(rule.id);
        if (known?.selection === rule.strikeSelection && Date.now() < known.until) return known;
        const found = await this.find(rule.strikeSelection);
        for (const type of ['CE', 'PE']) {
            const pinned = this.pins.get(`${rule.id}:${type}`);
            if (!pinned) continue;
            found[type] = pinned;
            delete found.errors[type];
        }
        const failed = Object.keys(found.errors).length > 0;
        const entry = { ...found, selection: rule.strikeSelection, until: Date.now() + (failed ? FAILED_LOOK_UP_MS : LOOK_UP_MS) };
        this.byRule.set(rule.id, entry);
        return entry;
    }

    /** This side of a rule stays on `contract`, also when the at-the-money strike moves. */
    pin(ruleId, type, contract) {
        this.pins.set(`${ruleId}:${type}`, contract);
        const known = this.byRule.get(ruleId);
        if (!known) return;
        known[type] = contract;
        delete known.errors[type];
    }

    /** This side is chosen anew. */
    unpin(ruleId, type) {
        if (this.pins.delete(`${ruleId}:${type}`)) this.byRule.delete(ruleId);
    }

    /** What forRule() found last, for screens and subscriptions. */
    known(ruleId) {
        return this.byRule.get(ruleId) || null;
    }

    forget(ruleId) {
        this.byRule.delete(ruleId);
    }
}
