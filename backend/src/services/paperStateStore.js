// Keeps the paper accounts on disk (cash, orders, trades and positions), so that a restart goes
// on with the same account. One file for the primary account and every added account.
import { readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { logWarn } from '../logger.js';
import { StateFile } from './atomicFile.js';

export class PaperStateStore {
    constructor({ filePath = path.join(process.cwd(), '.data', 'paper-state.json') } = {}) {
        this.filePath = filePath;
        this.saved = {};
        this.brokers = new Map();
        this.file = new StateFile(filePath, () => this.toState());
    }

    async load() {
        try {
            this.saved = JSON.parse(await readFile(this.filePath, 'utf8'))?.accounts || {};
        } catch (error) {
            if (error?.code === 'ENOENT') return;
            logWarn('The saved paper account could not be read; it is kept beside the new one', { error: error?.message });
            await rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`).catch(() => {});
        }
    }

    /** Give a paper broker its saved account back, and save it from now on. True when there was one. */
    attach(id, broker) {
        const restored = broker.restoreState(this.saved[id]);
        this.brokers.set(id, broker);
        broker.onChange = () => { void this.file.save(); };
        return restored;
    }

    /** Forget the account of a removed trading account. */
    remove(id) {
        const broker = this.brokers.get(id);
        if (broker) broker.onChange = null;
        this.brokers.delete(id);
        delete this.saved[id];
        void this.file.save();
    }

    toState() {
        const accounts = { ...this.saved };
        for (const [id, broker] of this.brokers) accounts[id] = broker.toState();
        return { version: 1, savedAt: new Date().toISOString(), accounts };
    }

    /** Resolves when everything is on disk (shutdown). */
    flush() {
        return this.brokers.size > 0 ? this.file.save() : Promise.resolve();
    }
}
