import { authenticator } from 'otplib';
import { env } from '../config.js';
import { logError, logInfo, redactObject } from '../logger.js';
import { createSmartApiSdk } from './smartApiSdk.js';
export class SessionManager {
    sdk;
    tokens = null;
    inflightLogin = null;
    constructor() {
        this.sdk = createSmartApiSdk(env.ANGELONE_API_KEY);
        this.sdk.setSessionExpiryHook(() => {
            logInfo('SmartAPI session expired hook triggered; re-login scheduled');
            void this.forceRelogin();
        });
    }
    async getValidSession() {
        if (this.tokens) {
            return this.tokens;
        }
        return this.login();
    }
    async forceRelogin() {
        this.tokens = null;
        return this.login();
    }
    getSdk() {
        return this.sdk;
    }
    async login() {
        if (this.inflightLogin) {
            return this.inflightLogin;
        }
        this.inflightLogin = (async () => {
            const totp = authenticator.generate(env.ANGELONE_TOTP_SECRET);
            const response = await this.sdk.generateSession(env.ANGELONE_CLIENT_CODE, env.ANGELONE_PIN, totp);
            if (!response?.status || !response?.data?.jwtToken || !response?.data?.feedToken) {
                logError('SmartAPI login failed', redactObject(response));
                throw new Error('SmartAPI login failed');
            }
            const nextTokens = {
                jwtToken: response.data.jwtToken,
                feedToken: response.data.feedToken,
                refreshToken: response.data.refreshToken,
                updatedAt: Date.now()
            };
            this.tokens = nextTokens;
            logInfo('SmartAPI login successful');
            return nextTokens;
        })();
        try {
            return await this.inflightLogin;
        }
        catch (error) {
            logError('SmartAPI login exception', error);
            throw error;
        }
        finally {
            this.inflightLogin = null;
        }
    }
}
