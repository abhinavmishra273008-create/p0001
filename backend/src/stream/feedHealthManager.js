import EventEmitter from 'node:events';
import { logInfo, logWarn } from '../logger.js';

export const FEED_STATES = {
    CONNECTING: 'CONNECTING',
    LIVE: 'LIVE',
    STALE: 'STALE',
    RECONNECTING: 'RECONNECTING',
    DEGRADED: 'DEGRADED',
    DISCONNECTED: 'DISCONNECTED'
};

export class FeedHealthManager extends EventEmitter {
    state = FEED_STATES.DISCONNECTED;
    lastTickTimestamp = 0;
    disconnectionStartTime = null;
    staleCheckTimer = null;
    STALE_THRESHOLD_MS = 10_000;

    constructor() {
        super();
    }

    start() {
        if (this.staleCheckTimer) clearInterval(this.staleCheckTimer);
        this.staleCheckTimer = setInterval(() => this.checkStaleness(), 1000);
    }

    stop() {
        if (this.staleCheckTimer) {
            clearInterval(this.staleCheckTimer);
            this.staleCheckTimer = null;
        }
    }

    getState() {
        return {
            state: this.state,
            lastTickTime: this.lastTickTimestamp,
            disconnectionStartTime: this.disconnectionStartTime,
            isStale: this.state === FEED_STATES.STALE
        };
    }

    /**
     * Called when a valid tick is received
     */
    onTickReceived() {
        this.lastTickTimestamp = Date.now();
        if (this.state === FEED_STATES.STALE || this.state === FEED_STATES.CONNECTING) {
            this.setState(FEED_STATES.LIVE);
        }
    }

    /**
     * Called when SmartStream state changes
     */
    onBrokerStateChange(brokerState) {
        if (brokerState === 'CONNECTED') {
            const wasDisconnected = this.disconnectionStartTime !== null;
            const gapStart = this.disconnectionStartTime;
            const gapEnd = Date.now();
            this.disconnectionStartTime = null;

            this.setState(FEED_STATES.LIVE);

            if (wasDisconnected) {
                logInfo('Broker feed reconnected, triggering gap reconciliation', { gapStart, gapEnd });
                this.emit('reconnected', { gapStart, gapEnd });
            }
        } else if (brokerState === 'RECONNECTING') {
            if (!this.disconnectionStartTime) {
                this.disconnectionStartTime = Date.now();
            }
            this.setState(FEED_STATES.RECONNECTING);
        } else if (brokerState === 'DISCONNECTED') {
            if (!this.disconnectionStartTime) {
                this.disconnectionStartTime = Date.now();
            }
            this.setState(FEED_STATES.DISCONNECTED);
        }
    }

    checkStaleness() {
        if (this.state !== FEED_STATES.LIVE) {
            return;
        }

        const now = Date.now();
        if (this.lastTickTimestamp > 0 && now - this.lastTickTimestamp > this.STALE_THRESHOLD_MS) {
            logWarn('Market feed stale: no ticks received for > 10s', {
                lastTickAgeMs: now - this.lastTickTimestamp
            });
            this.setState(FEED_STATES.STALE);
        }
    }

    setState(newState) {
        if (this.state !== newState) {
            const prevState = this.state;
            this.state = newState;
            logInfo('Feed health state transition', { from: prevState, to: newState });
            this.emit('state:change', { from: prevState, to: newState, timestamp: Date.now() });
        }
    }
}
