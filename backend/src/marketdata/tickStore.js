export class TickStore {
  constructor() { this.ticks = new Map(); }
  set(instrument, tick) { this.ticks.set(instrument.symbol, { instrument, tick, receivedAt: Date.now() }); }
  get(symbol) { return this.ticks.get(symbol) ?? null; }
  all() { return Object.fromEntries(this.ticks); }
}
