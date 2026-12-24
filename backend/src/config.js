import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });

const envSchema = z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().default(8080),
    FRONTEND_ORIGIN: z.string().default('http://localhost:5173'),
    DASHBOARD_PASSWORD: z.string().min(8),
    COOKIE_SECRET: z.string().min(16),
    ANGELONE_API_KEY: z.string().min(1),
    ANGELONE_CLIENT_CODE: z.string().min(1),
    ANGELONE_PIN: z.string().min(1),
    ANGELONE_TOTP_SECRET: z.string().min(1),
    ACCOUNT_ENCRYPTION_KEY: z.string().min(32, 'ACCOUNT_ENCRYPTION_KEY is required and must be at least 32 characters')
        .refine((key) => !key.startsWith('generate-with') && key !== 'change-this-encryption-key', 'replace the placeholder from .env.example with a generated key'),
    ENABLE_TRADING: z.string().default('false'),
    // Shadow mode: log exact validated Angel One live order payloads to .data/shadow-orders.jsonl without sending real orders.
    SHADOW_MODE: z.string().default('false'),
    // Record every raw tick to .data/ticks/<SYMBOL>-<IST date>.jsonl for replay (scripts/replayTicks.js).
    TICK_RECORD: z.string().default('false'),
    MAX_ORDER_QTY: z.coerce.number().int().nonnegative().default(0),
    MAX_ORDER_VALUE: z.coerce.number().nonnegative().default(0),
    // Configurable max slippage guard (default 1.0% marketable LIMIT protection & entry spread cap; 0 pts = no fixed-point cap).
    MAX_SLIPPAGE_PCT: z.coerce.number().min(0.05).max(10).default(1.0),
    MAX_SLIPPAGE_PTS: z.coerce.number().min(0).default(0),
    INSTRUMENT_MASTER_URL: z.string().url().default('https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json'),
    TRUST_PROXY: z.string().default('false'),
    PAPER_TRADING_COINS: z.coerce.number().positive().default(10000),
});
const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
    throw new Error(`Invalid environment variables: ${parsed.error.issues.map((i) => i.path.join('.') + ':' + i.message).join(', ')}`);
}
export const allowedOrigins = (parsed.data.FRONTEND_ORIGIN || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
export const env = {
    ...parsed.data,
    ENABLE_TRADING: parsed.data.ENABLE_TRADING === 'true',
    SHADOW_MODE: parsed.data.SHADOW_MODE === 'true',
    TICK_RECORD: parsed.data.TICK_RECORD === 'true',
    TRUST_PROXY: parsed.data.TRUST_PROXY === 'true',
};
