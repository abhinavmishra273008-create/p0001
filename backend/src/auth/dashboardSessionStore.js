import crypto from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_PATH = path.join(process.cwd(), '.data', 'dashboard-sessions.json');

// Dashboard login sessions, persisted so a backend restart (node --watch, redeploy)
// does not invalidate every browser's token. Only SHA-256 hashes of tokens hit disk.
export function createDashboardSessionStore({ ttlMs, filePath = DEFAULT_PATH, onError = () => {} }) {
    const sessions = new Map(); // tokenHash -> expiresAt
    let saveTimer = null;

    const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

    async function flush() {
        saveTimer = null;
        try {
            await mkdir(path.dirname(filePath), { recursive: true });
            const tempPath = `${filePath}.tmp`;
            await writeFile(tempPath, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
            await rename(tempPath, filePath);
        } catch (error) {
            onError(error);
        }
    }

    function scheduleSave() {
        if (!saveTimer) saveTimer = setTimeout(() => void flush(), 250);
    }

    return {
        async load() {
            try {
                const raw = JSON.parse(await readFile(filePath, 'utf8'));
                const now = Date.now();
                for (const [hash, expiresAt] of Object.entries(raw || {})) {
                    if (typeof expiresAt === 'number' && expiresAt > now) sessions.set(hash, expiresAt);
                }
            } catch (error) {
                if (error?.code !== 'ENOENT') onError(error);
            }
        },
        create() {
            const token = crypto.randomUUID();
            sessions.set(hashToken(token), Date.now() + ttlMs);
            scheduleSave();
            return token;
        },
        has(token) {
            if (!token) return false;
            const key = hashToken(token);
            const expiresAt = sessions.get(key);
            if (!expiresAt) return false;
            if (expiresAt <= Date.now()) {
                sessions.delete(key);
                scheduleSave();
                return false;
            }
            return true;
        },
        delete(token) {
            if (token && sessions.delete(hashToken(token))) scheduleSave();
        },
        deleteAllExcept(keepToken) {
            const keep = hashToken(keepToken);
            for (const key of sessions.keys()) {
                if (key !== keep) sessions.delete(key);
            }
            scheduleSave();
        }
    };
}
