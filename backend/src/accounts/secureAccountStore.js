import crypto from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

export function validateEncryptionKey(rawKey) {
    const clean = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!clean) {
        return 'ACCOUNT_ENCRYPTION_KEY_MISSING: Set ACCOUNT_ENCRYPTION_KEY (at least 32 characters) in backend/.env.';
    }
    if (clean.length < 32 || clean.startsWith('generate-with') || clean === 'change-this-encryption-key') {
        return 'ACCOUNT_ENCRYPTION_KEY_INVALID: ACCOUNT_ENCRYPTION_KEY must be at least 32 random characters and not a placeholder.';
    }
    return null;
}

export class SecureAccountStore {
    constructor({ filePath, encryptionKey }) {
        this.filePath = filePath || path.join(process.cwd(), '.data', 'trading-accounts.enc.json');
        this.keyError = validateEncryptionKey(encryptionKey);
        this.key = this.keyError
            ? null
            : crypto.createHash('sha256').update(encryptionKey.trim()).digest();
    }

    assertKey() {
        if (!this.key) {
            throw new Error(this.keyError || 'ACCOUNT_ENCRYPTION_KEY_MISSING');
        }
    }

    encrypt(value) {
        this.assertKey();
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
        const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
        const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return {
            iv: iv.toString('base64'),
            tag: cipher.getAuthTag().toString('base64'),
            data: encrypted.toString('base64')
        };
    }

    decrypt(payload) {
        this.assertKey();
        const decipher = crypto.createDecipheriv(
            'aes-256-gcm',
            this.key,
            Buffer.from(payload.iv, 'base64')
        );
        decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
        const decrypted = Buffer.concat([
            decipher.update(Buffer.from(payload.data, 'base64')),
            decipher.final()
        ]);
        return JSON.parse(decrypted.toString('utf8'));
    }

    async load() {
        let raw;
        try {
            raw = await readFile(this.filePath, 'utf8');
        } catch (error) {
            if (error?.code === 'ENOENT') return [];
            throw new Error('Stored trading account data could not be read');
        }
        this.assertKey();
        try {
            return this.decrypt(JSON.parse(raw));
        } catch (error) {
            if (String(error?.message || '').startsWith('ACCOUNT_ENCRYPTION_KEY_')) throw error;
            throw new Error('Stored trading account data could not be decrypted with the configured ACCOUNT_ENCRYPTION_KEY');
        }
    }

    async save(accounts) {
        this.assertKey();
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tempPath = `${this.filePath}.tmp`;
        await writeFile(tempPath, JSON.stringify(this.encrypt(accounts)), { mode: 0o600 });
        await rename(tempPath, this.filePath);
    }
}
