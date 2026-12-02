import crypto from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

export class SecureAccountStore {
    constructor({ filePath, encryptionKey }) {
        this.filePath = filePath || path.join(process.cwd(), '.data', 'trading-accounts.enc.json');
        this.key = crypto.createHash('sha256').update(encryptionKey || 'change-this-encryption-key').digest();
    }

    encrypt(value) {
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
        try {
            const raw = await readFile(this.filePath, 'utf8');
            return this.decrypt(JSON.parse(raw));
        } catch (error) {
            if (error?.code === 'ENOENT') return [];
            throw new Error('Stored trading account data could not be decrypted');
        }
    }

    async save(accounts) {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tempPath = `${this.filePath}.tmp`;
        await writeFile(tempPath, JSON.stringify(this.encrypt(accounts)), { mode: 0o600 });
        await rename(tempPath, this.filePath);
    }
}
