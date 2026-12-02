import crypto from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_PATH = path.join(process.cwd(), '.data', 'dashboard-auth.json');

export function hashDashboardPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
    return {
        salt,
        hash,
        updatedAt: new Date().toISOString()
    };
}

export function verifyDashboardPassword(password, record) {
    if (!record?.salt || !record?.hash) return false;
    const actual = crypto.scryptSync(String(password), record.salt, 32);
    const expected = Buffer.from(record.hash, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
}

export async function loadDashboardAuth(fallbackPassword, filePath = DEFAULT_PATH) {
    try {
        const raw = JSON.parse(await readFile(filePath, 'utf8'));
        if (raw?.salt && raw?.hash) return raw;
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            throw new Error('Dashboard password store could not be read');
        }
    }
    const seeded = hashDashboardPassword(fallbackPassword);
    await saveDashboardAuth(seeded, filePath);
    return seeded;
}

export async function saveDashboardAuth(record, filePath = DEFAULT_PATH) {
    await mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp`;
    await writeFile(tempPath, JSON.stringify(record), { mode: 0o600 });
    await rename(tempPath, filePath);
}
