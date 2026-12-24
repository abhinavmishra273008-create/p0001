import WebSocket from 'ws';
import { env } from '../config.js';
import { logInfo } from '../logger.js';
import { parseMarketDataPacket } from './parser.js';
const STREAM_URL = 'wss://smartapisocket.angelone.in/smart-stream';
// After AngelOne answers 429 (too many connects), wait at least this long before trying again.
const RATE_LIMIT_WAIT_MS = 60_000;
const MAX_CONNECTIONS_PER_CLIENT = 3;
const MAX_SUBSCRIPTIONS = 1000;
const PING_MS = 30_000;
export class SmartStreamClient {
    sessionManager;
    callbacks;
    static connectionCountByClient = new Map();
    ws = null;
    pingTimer = null;
    reconnectTimer = null;
    reconnectAttempt = 0;
    rateLimitedUntil = 0;
    state = 'DISCONNECTED';
    subscriptions = new Map();
    running = false;
    connectPromise = null;
    hasCountedConnection = false;
    lastMessageAt = 0;
    constructor(sessionManager, callbacks) {
        this.sessionManager = sessionManager;
        this.callbacks = callbacks;
    }
    start() {
        if (this.running) {
            return;
        }
        this.running = true;
        void this.connect();
    }
    stop() {
        this.running = false;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
        if (this.ws) {
            this.ws.removeAllListeners();
            this.ws.close();
            this.ws = null;
        }
        if (this.hasCountedConnection) {
            this.decrementConnectionCount();
            this.hasCountedConnection = false;
        }
        this.updateState('DISCONNECTED');
    }
    getState() {
        return this.state;
    }
    getSubscriptions() {
        return Array.from(this.subscriptions.values());
    }
    async upsertSubscription(symbol, mode) {
        const key = this.makeKey(symbol.exchangeType, symbol.token);
        const existing = this.subscriptions.get(key);
        if (existing && existing.mode === mode) {
            return;
        }
        if (existing && existing.mode !== mode) {
            await this.sendSubscription(0, [{ exchangeType: symbol.exchangeType, tokens: [symbol.token] }], existing.mode);
            this.subscriptions.delete(key);
        }
        if (!existing && this.subscriptions.size >= MAX_SUBSCRIPTIONS) {
            throw new Error('Subscription limit exceeded (max 1000)');
        }
        this.subscriptions.set(key, { symbol, mode });
        await this.sendSubscription(1, [{ exchangeType: symbol.exchangeType, tokens: [symbol.token] }], mode);
    }
    async removeSubscription(symbol) {
        const key = this.makeKey(symbol.exchangeType, symbol.token);
        const existing = this.subscriptions.get(key);
        if (!existing) {
            return;
        }
        this.subscriptions.delete(key);
        await this.sendSubscription(0, [{ exchangeType: symbol.exchangeType, tokens: [symbol.token] }], existing.mode);
    }
    async connect() {
        if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
            return;
        }
        if (this.connectPromise) {
            return this.connectPromise;
        }
        this.connectPromise = this.openConnection().finally(() => {
            this.connectPromise = null;
        });
        return this.connectPromise;
    }
    async openConnection() {
        try {
            const session = await this.sessionManager.getValidSession();
            const currentCount = SmartStreamClient.connectionCountByClient.get(env.ANGELONE_CLIENT_CODE) ?? 0;
            if (currentCount >= MAX_CONNECTIONS_PER_CLIENT) {
                throw new Error('Max 3 stream connections per client code reached');
            }
            this.updateState('RECONNECTING');
            this.ws = new WebSocket(STREAM_URL, {
                headers: {
                    Authorization: session.jwtToken,
                    'x-api-key': env.ANGELONE_API_KEY,
                    'x-client-code': env.ANGELONE_CLIENT_CODE,
                    'x-feed-token': session.feedToken
                }
            });
            this.ws.on('open', () => {
                if (!this.hasCountedConnection) {
                    const active = SmartStreamClient.connectionCountByClient.get(env.ANGELONE_CLIENT_CODE) ?? 0;
                    SmartStreamClient.connectionCountByClient.set(env.ANGELONE_CLIENT_CODE, active + 1);
                    this.hasCountedConnection = true;
                }
                this.reconnectAttempt = 0;
                this.lastMessageAt = Date.now();
                this.updateState('CONNECTED');
                this.startPing();
                void this.resubscribeAll();
            });
            this.ws.on('message', (data, isBinary) => {
                this.lastMessageAt = Date.now();
                if (!isBinary) {
                    this.handleTextMessage(data.toString());
                    return;
                }
                this.handleBinaryMessage(data);
            });
            this.ws.on('close', () => {
                this.stopPing();
                if (this.hasCountedConnection) {
                    this.decrementConnectionCount();
                    this.hasCountedConnection = false;
                }
                this.updateState('DISCONNECTED');
                if (this.running) {
                    this.scheduleReconnect();
                }
            });
            this.ws.on('error', (error) => {
                // 429 = AngelOne is rate-limiting connects; retrying fast only extends the block.
                if (/\b429\b/.test(String(error?.message))) this.rateLimitedUntil = Date.now() + RATE_LIMIT_WAIT_MS;
                this.callbacks.onError(`Stream error: ${error.message}`);
            });
        }
        catch (error) {
            this.callbacks.onError(error instanceof Error ? error.message : 'Unknown stream connect error');
            this.scheduleReconnect();
        }
    }
    scheduleReconnect() {
        if (!this.running || this.reconnectTimer) {
            return;
        }
        this.updateState('RECONNECTING');
        const base = Math.min(30_000, 1_000 * 2 ** this.reconnectAttempt);
        const jitter = Math.floor(Math.random() * 500);
        const rateLimitWait = Math.max(0, (this.rateLimitedUntil || 0) - Date.now());
        const wait = Math.max(base, rateLimitWait) + jitter;
        this.reconnectAttempt += 1;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            void this.connect();
        }, wait);
    }
    startPing() {
        this.stopPing();
        this.pingTimer = setInterval(() => {
            if (this.ws?.readyState !== WebSocket.OPEN) return;
            // Detect half-open / zombie WebSocket (e.g. silent Wi-Fi drop or laptop screen lock):
            // if 2+ ping intervals pass with zero pongs or ticks, force-close so auto-reconnect runs.
            if (this.lastMessageAt > 0 && Date.now() - this.lastMessageAt > PING_MS * 2 + 5_000) {
                this.callbacks.onError('SmartStream heartbeat timeout (no pong/ticks for >65s); forcing reconnect.');
                try {
                    this.ws.terminate();
                } catch {
                    // ignore terminate error
                }
                return;
            }
            this.ws.send('ping');
        }, PING_MS);
    }
    stopPing() {
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
    }
    async resubscribeAll() {
        const grouped = new Map();
        for (const sub of this.subscriptions.values()) {
            const key = `${sub.mode}:${sub.symbol.exchangeType}`;
            const existing = grouped.get(key);
            if (existing) {
                existing.tokens.push(sub.symbol.token);
            }
            else {
                grouped.set(key, {
                    mode: sub.mode,
                    exchangeType: sub.symbol.exchangeType,
                    tokens: [sub.symbol.token]
                });
            }
        }
        for (const entry of grouped.values()) {
            await this.sendSubscription(1, [{ exchangeType: entry.exchangeType, tokens: entry.tokens }], entry.mode);
        }
    }
    async sendSubscription(action, tokenList, mode) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return;
        }
        const payload = {
            correlationID: `corr-${Date.now()}`,
            action,
            params: {
                mode,
                tokenList
            }
        };
        this.ws.send(JSON.stringify(payload));
    }
    handleTextMessage(text) {
        if (text === 'pong') {
            return;
        }
        try {
            const parsed = JSON.parse(text);
            if (!parsed.errorCode) {
                return;
            }
            if (parsed.errorCode === 'E1001') {
                this.callbacks.onError(`SmartStream invalid payload: ${parsed.errorMessage ?? ''}`);
            }
            else if (parsed.errorCode === 'E1002') {
                this.callbacks.onError('SmartStream subscription limit exceeded by broker');
            }
            else {
                this.callbacks.onError(`SmartStream error ${parsed.errorCode}: ${parsed.errorMessage ?? 'unknown'}`);
            }
        }
        catch {
            logInfo('Ignoring text message from stream', { text });
        }
    }
    handleBinaryMessage(buffer) {
        if (buffer.length < 2) {
            this.callbacks.onError('Tick parse error: truncated');
            return;
        }
        const mode = buffer.readUInt8(0);
        const tentativeExchangeType = buffer.length > 1 ? buffer.readUInt8(1) : 0;
        const tokenSlice = buffer.length >= 27 ? buffer.subarray(2, 27) : Buffer.alloc(0);
        const nulIdx = tokenSlice.indexOf(0);
        const token = tokenSlice.subarray(0, nulIdx >= 0 ? nulIdx : tokenSlice.length).toString('utf8');
        const symbolRef = this.subscriptions.get(this.makeKey(tentativeExchangeType, token))?.symbol;
        const result = parseMarketDataPacket(buffer, Boolean(symbolRef?.isCurrency));
        if (!result.ok) {
            this.callbacks.onError(`Tick parse error: ${result.error.reason}`);
            return;
        }
        const effectiveSymbol = symbolRef ?? {
            symbol: `${tentativeExchangeType}:${token}`,
            token,
            exchangeType: tentativeExchangeType,
            exchange: 'UNKNOWN'
        };
        // Docs suggest sequence number can be ignored for index feeds. We pass it through untouched.
        if (mode === 1 || mode === 2 || mode === 3) {
            this.callbacks.onTick(effectiveSymbol, result.data);
        }
    }
    updateState(next) {
        if (this.state !== next) {
            this.state = next;
            this.callbacks.onStatus(next);
        }
    }
    makeKey(exchangeType, token) {
        return `${exchangeType}:${token}`;
    }
    decrementConnectionCount() {
        const current = SmartStreamClient.connectionCountByClient.get(env.ANGELONE_CLIENT_CODE) ?? 0;
        if (current <= 1) {
            SmartStreamClient.connectionCountByClient.delete(env.ANGELONE_CLIENT_CODE);
            return;
        }
        SmartStreamClient.connectionCountByClient.set(env.ANGELONE_CLIENT_CODE, current - 1);
    }
}
