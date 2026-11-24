import { authenticator } from 'otplib';
import { env } from '../config.js';
import { logError, logInfo, redactObject } from '../logger.js';
import { createSmartApiSdk } from './smartApiSdk.js';

const CANDIDATE_ROOTS = [
    'https://apiconnect.angelbroking.com',
    'https://apiconnect.angelone.in'
];

export class SessionManager {
    sdk;
    tokens = null;
    inflightLogin = null;
    currentRoot = 'https://apiconnect.angelbroking.com';

    constructor() {
        this.sdk = createSmartApiSdk(env.ANGELONE_API_KEY, this.currentRoot);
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

            let lastResponse = null;
            let lastError = null;

            for (const root of CANDIDATE_ROOTS) {
                try {
                    this.currentRoot = root;
                    this.sdk = createSmartApiSdk(env.ANGELONE_API_KEY, root);
                    this.sdk.setSessionExpiryHook(() => {
                        logInfo('SmartAPI session expired hook triggered; re-login scheduled');
                        void this.forceRelogin();
                    });

                    logInfo(`Attempting SmartAPI login via ${root}...`);
                    const response = await this.sdk.generateSession(
                        env.ANGELONE_CLIENT_CODE,
                        env.ANGELONE_PIN,
                        totp
                    );

                    if (response && Object.keys(response).length > 0) {
                        lastResponse = response;
                        if (response.status && response.data?.jwtToken && response.data?.feedToken) {
                            const nextTokens = {
                                jwtToken: response.data.jwtToken,
                                feedToken: response.data.feedToken,
                                refreshToken: response.data.refreshToken,
                                updatedAt: Date.now()
                            };
                            this.tokens = nextTokens;
                            logInfo(`SmartAPI login successful via ${root}`);
                            return nextTokens;
                        }
                        // If response has error message from Angel One, stop trying other endpoints
                        if (response.message || response.errorcode) {
                            break;
                        }
                    } else {
                        logError(`SmartAPI endpoint ${root} unreachable or failed DNS/network lookup`);
                    }
                } catch (err) {
                    lastError = err;
                    logError(`SmartAPI request error against ${root}`, err);
                }
            }

            const reason = lastResponse?.message || lastResponse?.errorcode || lastError?.message || 'SmartAPI endpoint unreachable (DNS/Network failure)';
            const details = {
                reason,
                status: lastResponse?.status,
                errorCode: lastResponse?.errorcode,
                message: lastResponse?.message,
                clientCode: env.ANGELONE_CLIENT_CODE
            };
            logError('SmartAPI login failed', redactObject(details));
            throw new Error(`SmartAPI login failed: ${reason}`);
        })();

        try {
            return await this.inflightLogin;
        } catch (error) {
            logError('SmartAPI login exception', error);
            throw error;
        } finally {
            this.inflightLogin = null;
        }
    }
}
