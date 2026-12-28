import { authenticator } from 'otplib';
import { env } from '../config.js';
import { logError, logInfo, redactObject } from '../logger.js';
import { createSmartApiSdk } from './smartApiSdk.js';
import { brokerCall } from '../broker/angelRateGate.js';
import { angelHeaders, jwtExpiryMs } from '../broker/angelHttp.js';

const CANDIDATE_ROOTS = [
    'https://apiconnect.angelone.in',
    'https://apiconnect.angelbroking.com'
];
const GENERATE_TOKENS_URL = 'https://apiconnect.angelone.in/rest/auth/angelbroking/jwt/v1/generateTokens';
const REFRESH_SKEW_MS = 2 * 60 * 1000;

export class SessionManager {
    sdk;
    tokens = null;
    inflight = null;
    currentRoot = CANDIDATE_ROOTS[0];

    constructor(credentials = {}) {
        this.credentials = {
            apiKey: credentials.apiKey || env.ANGELONE_API_KEY,
            clientCode: credentials.clientCode || env.ANGELONE_CLIENT_CODE,
            pin: credentials.pin || env.ANGELONE_PIN,
            totpSecret: credentials.totpSecret || env.ANGELONE_TOTP_SECRET
        };
        this.sdk = createSmartApiSdk(this.credentials.apiKey, this.currentRoot);
        this.bindExpiryHook(this.sdk);
    }

    bindExpiryHook(sdk) {
        sdk.setSessionExpiryHook(() => {
            logInfo('SmartAPI session expired hook triggered; refresh scheduled');
            void this.forceRelogin();
        });
    }

    applyTokens(next) {
        this.tokens = next;
        if (!this.sdk || !next) return;
        this.sdk.access_token = next.jwtToken;
        this.sdk.refresh_token = next.refreshToken;
        this.sdk.feed_token = next.feedToken;
    }

    isExpiring(tokens, now = Date.now()) {
        if (!tokens?.jwtToken) return true;
        const exp = jwtExpiryMs(tokens.jwtToken);
        if (exp) return now >= exp - REFRESH_SKEW_MS;
        return now - (tokens.updatedAt || 0) > 8 * 60 * 60 * 1000;
    }

    async getValidSession() {
        if (this.tokens && !this.isExpiring(this.tokens)) {
            return this.tokens;
        }
        if (this.inflight) return this.inflight;
        this.inflight = (async () => {
            if (this.tokens?.refreshToken) {
                try {
                    return await this.refresh();
                } catch (error) {
                    logError('SmartAPI refresh failed; falling back to login', error);
                }
            }
            return this.login();
        })().finally(() => {
            this.inflight = null;
        });
        return this.inflight;
    }

    async forceRelogin() {
        this.tokens = null;
        return this.getValidSession();
    }

    getSdk() {
        return this.sdk;
    }

    async refresh() {
        const current = this.tokens;
        if (!current?.jwtToken || !current?.refreshToken) {
            throw new Error('No refresh token');
        }
        const body = await brokerCall('generateTokens', async () => {
            const response = await fetch(GENERATE_TOKENS_URL, {
                method: 'POST',
                headers: await angelHeaders(current.jwtToken),
                body: JSON.stringify({ refreshToken: current.refreshToken })
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok || payload?.status === false) {
                const error = new Error(payload?.message || 'generateTokens failed');
                error.status = response.status;
                error.rateLimited = response.status === 403 || response.status === 429;
                throw error;
            }
            return payload;
        }, { retryable: true });

        if (!body?.data?.jwtToken || !body?.data?.feedToken) {
            throw new Error(body?.message || 'generateTokens returned no jwt');
        }
        const next = {
            jwtToken: body.data.jwtToken,
            feedToken: body.data.feedToken,
            refreshToken: body.data.refreshToken || current.refreshToken,
            updatedAt: Date.now()
        };
        this.applyTokens(next);
        logInfo('SmartAPI jwt refreshed');
        return next;
    }

    async login() {
        // Without an account the app still plays recordings (docs/RECORDINGS.md). Angel One is not asked then.
        if (Object.values(this.credentials).some((value) => !value || value.startsWith('your-'))) throw new Error('No Angel One account is set in backend/.env');
        let lastResponse = null;
        let lastError = null;

        for (const root of CANDIDATE_ROOTS) {
            try {
                this.currentRoot = root;
                this.sdk = createSmartApiSdk(this.credentials.apiKey, root);
                this.bindExpiryHook(this.sdk);
                const totp = authenticator.generate(this.credentials.totpSecret);
                logInfo(`Attempting SmartAPI login via ${root}...`);
                const response = await brokerCall('login', () => this.sdk.generateSession(
                    this.credentials.clientCode,
                    this.credentials.pin,
                    totp
                ), { retryable: false });

                if (response && Object.keys(response).length > 0) {
                    lastResponse = response;
                    if (response.status && response.data?.jwtToken && response.data?.feedToken) {
                        const nextTokens = {
                            jwtToken: response.data.jwtToken,
                            feedToken: response.data.feedToken,
                            refreshToken: response.data.refreshToken,
                            updatedAt: Date.now()
                        };
                        this.applyTokens(nextTokens);
                        logInfo(`SmartAPI login successful via ${root}`);
                        return nextTokens;
                    }
                    if (response.message || response.errorcode) break;
                } else {
                    logError(`SmartAPI endpoint ${root} unreachable or failed DNS/network lookup`);
                }
            } catch (err) {
                lastError = err;
                logError(`SmartAPI request error against ${root}`, err);
            }
        }

        const reason = lastResponse?.message || lastResponse?.errorcode || lastError?.message || 'SmartAPI endpoint unreachable (DNS/Network failure)';
        logError('SmartAPI login failed', redactObject({
            reason,
            status: lastResponse?.status,
            errorCode: lastResponse?.errorcode,
            message: lastResponse?.message,
            clientCode: this.credentials.clientCode
        }));
        throw new Error(`SmartAPI login failed: ${reason}`);
    }
}
