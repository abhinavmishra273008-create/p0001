import { logInfo } from '../../logger.js';
import { RateLimiter } from './rateLimiter.js';
export class AngelRest {
  constructor(session) { this.session = session; this.quotes = new RateLimiter(1000); this.logged = new Set(); }
  async invoke(name, ...args) { await this.session.valid(); const fn = this.session.sdk[name]; if (typeof fn !== 'function') throw new Error(`Angel SDK does not provide ${name}`); const raw = await fn.apply(this.session.sdk, args); if (!this.logged.has(name)) { this.logged.add(name); logInfo(`Angel raw ${name} response`, raw); } if (!raw?.status) throw new Error(raw?.message || `${name} failed`); return raw; }
  async quote(exchangeTokens) { await this.quotes.wait(); return this.invoke('marketData', 'FULL', exchangeTokens); }
}
