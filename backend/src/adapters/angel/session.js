import { authenticator } from 'otplib';
import { createRequire } from 'node:module';
import { env } from '../../config.js';
import { logError, logInfo } from '../../logger.js';
const require = createRequire(import.meta.url);
const SmartAPI = require('smartapi-javascript').SmartAPI;
export class AngelSession {
  constructor() { this.sdk = new SmartAPI({ api_key: env.ANGELONE_API_KEY }); this.tokens = null; this.inflight = null; this.sdk.setSessionExpiryHook(() => void this.refresh()); }
  async valid() { return this.tokens ?? this.login(); }
  async refresh() { this.tokens = null; return this.login(); }
  async login() { if (this.inflight) return this.inflight; this.inflight = (async () => { const raw = await this.sdk.generateSession(env.ANGELONE_CLIENT_CODE, env.ANGELONE_PIN, authenticator.generate(env.ANGELONE_TOTP_SECRET)); if (!raw?.status || !raw?.data?.jwtToken || !raw?.data?.feedToken) { logError('Angel login raw response', raw); throw new Error(raw?.message || 'Angel login failed'); } this.tokens = { jwtToken: raw.data.jwtToken, feedToken: raw.data.feedToken }; logInfo('Angel session established'); return this.tokens; })(); try { return await this.inflight; } finally { this.inflight = null; } }
}
