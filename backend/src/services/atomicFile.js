// Writes whole files so that a crash never leaves one half written: the text goes to a temporary
// file first, which then takes the place of the old one.
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { logWarn } from '../logger.js';

// OneDrive and virus scanners hold a file for a moment now and then; shortly after it works.
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [20, 50, 100, 200, 400];
// Pause between two saves of a state that keeps changing.
const SAVE_PAUSE_MS = 50;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let tempNumber = 0;

export async function writeFileAtomic(filePath, text, { mode = 0o600 } = {}) {
    await mkdir(path.dirname(filePath), { recursive: true });
    tempNumber += 1;
    const tempPath = `${filePath}.${process.pid}-${tempNumber}.tmp`;
    await writeFile(tempPath, text, { mode });
    for (let attempt = 0; ; attempt += 1) {
        try {
            await rename(tempPath, filePath);
            return;
        } catch (error) {
            if (!BUSY_CODES.has(error?.code) || attempt >= RETRY_DELAYS_MS.length) {
                await unlink(tempPath).catch(() => {});
                throw error;
            }
            await sleep(RETRY_DELAYS_MS[attempt]);
        }
    }
}

/** A state kept in a JSON file: every save() writes the newest state, one write at a time. */
export class StateFile {
    /** @param {() => object} getState the state to write, read at the moment of writing */
    constructor(filePath, getState) {
        this.filePath = filePath;
        this.getState = getState;
        this.writing = null;
        this.changed = false;
    }

    /** Resolves when the state of now (or a newer one) is on disk. Never rejects. */
    save() {
        this.changed = true;
        if (!this.writing) this.writing = this.writeWhileChanged();
        return this.writing;
    }

    async writeWhileChanged() {
        // Changes made at the same moment go into one write.
        await new Promise((resolve) => setImmediate(resolve));
        while (this.changed) {
            this.changed = false;
            try {
                await writeFileAtomic(this.filePath, JSON.stringify(this.getState()));
            } catch (error) {
                logWarn('A state file could not be saved', { file: path.basename(this.filePath), error: error?.message });
            }
            if (this.changed) await sleep(SAVE_PAUSE_MS);
        }
        this.writing = null;
    }
}
