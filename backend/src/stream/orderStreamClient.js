import WebSocket from 'ws';
import { env } from '../config.js';
import { logInfo, logWarn } from '../logger.js';

const ORDER_STREAM_URL = 'wss://tns.angelone.in/smart-order-update';
const PING_MS = 30_000;

export class OrderStreamClient {
    constructor(sessionManager, callbacks = {}) {
        this.sessionManager = sessionManager;
        this.callbacks = callbacks;
        this.ws = null;
        this.running = false;
        this.pingTimer = null;
        this.reconnectTimer = null;
        this.reconnectAttempt = 0;
        this.forbiddenUntil = 0;
        this.state = 'DISCONNECTED';
        this.lastMessageAt = 0;
    }

    start() {
        if (this.running) return;
        this.running = true;
        void this.connect();
    }

    stop() {
        this.running = false;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.stopPing();
        if (this.ws) {
            this.ws.removeAllListeners();
            this.ws.close();
            this.ws = null;
        }
        this.setState('DISCONNECTED');
    }

    getState() {
        return this.state;
    }

    setState(state) {
        if (this.state === state) return;
        this.state = state;
        this.callbacks.onStatus?.(state);
    }

    async connect() {
        if (!this.running) return;
        if (this.forbiddenUntil > Date.now()) {
            this.setState('DEGRADED');
            this.scheduleReconnect();
            return;
        }
        if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

        try {
            const session = await this.sessionManager.getValidSession();
            this.setState('RECONNECTING');
            this.ws = new WebSocket(ORDER_STREAM_URL, {
                headers: {
                    Authorization: session.jwtToken,
                    'x-api-key': env.ANGELONE_API_KEY,
                    'x-client-code': env.ANGELONE_CLIENT_CODE,
                    'x-feed-token': session.feedToken
                }
            });

            this.ws.on('open', () => {
                this.reconnectAttempt = 0;
                this.lastMessageAt = Date.now();
                this.setState('CONNECTED');
                this.startPing();
                logInfo('Angel One order status stream connected');
            });

            this.ws.on('pong', () => {
                this.lastMessageAt = Date.now();
            });

            this.ws.on('message', (raw) => {
                this.lastMessageAt = Date.now();
                let payload;
                try {
                    payload = JSON.parse(raw.toString());
                } catch {
                    return;
                }
                this.callbacks.onUpdate?.(payload);
            });

            this.ws.on('ping', () => this.ws?.pong());
            this.ws.on('close', () => {
                this.stopPing();
                this.setState(this.forbiddenUntil > Date.now() ? 'DEGRADED' : 'DISCONNECTED');
                if (this.running) this.scheduleReconnect();
            });
            this.ws.on('error', (error) => {
                if (this.forbiddenUntil > Date.now()) return;
                logWarn('Angel One order status stream error', { error: error?.message });
            });
            this.ws.on('unexpected-response', (_request, response) => {
                if (response?.statusCode === 403) {
                    this.forbiddenUntil = Date.now() + 300_000;
                    this.setState('DEGRADED');
                    logWarn('Angel One order status stream unavailable (403). Using broker polling fallback.', {
                        retryAfterMs: 300_000
                    });
                    this.callbacks.onUnavailable?.('HTTP_403');
                    this.stopPing();
                    this.scheduleReconnect();
                }
            });
        } catch (error) {
            logWarn('Angel One order status stream connect failed', { error: error?.message });
            this.scheduleReconnect();
        }
    }

    startPing() {
        this.stopPing();
        this.pingTimer = setInterval(() => {
            if (this.ws?.readyState !== WebSocket.OPEN) return;
            if (this.lastMessageAt > 0 && Date.now() - this.lastMessageAt > PING_MS * 2 + 5_000) {
                logWarn('Angel One order status stream heartbeat timeout (>65s); forcing reconnect.');
                try {
                    this.ws.terminate();
                } catch {
                    // ignore terminate error
                }
                return;
            }
            this.ws.ping();
        }, PING_MS);
    }

    stopPing() {
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = null;
    }

    scheduleReconnect() {
        if (!this.running || this.reconnectTimer) return;
        if (this.forbiddenUntil > Date.now()) {
            this.setState('DEGRADED');
            const delay = Math.max(1_000, this.forbiddenUntil - Date.now());
            this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                void this.connect();
            }, delay);
            return;
        }
        this.setState('RECONNECTING');
        const delay = Math.min(30_000, 1_000 * (2 ** this.reconnectAttempt));
        this.reconnectAttempt += 1;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            void this.connect();
        }, delay);
    }
}
