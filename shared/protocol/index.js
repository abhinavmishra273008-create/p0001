import { z } from 'zod';

export const intervalSchema = z.enum(['ONE_MINUTE', 'TWO_MINUTE', 'THREE_MINUTE', 'FIVE_MINUTE', 'TEN_MINUTE', 'FIFTEEN_MINUTE', 'THIRTY_MINUTE', 'ONE_HOUR', 'ONE_DAY']);
export const candleSchema = z.object({ time: z.number().int().positive(), open: z.number(), high: z.number(), low: z.number(), close: z.number(), volume: z.number().nullable(), status: z.enum(['finalized', 'provisional']) });
export const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chart:subscribe'), symbol: z.string().min(1), interval: intervalSchema }),
  z.object({ type: z.literal('chart:unsubscribe'), symbol: z.string().min(1), interval: intervalSchema.optional() })
]);
export const serverMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bootstrap'), watchlist: z.array(z.object({ symbol: z.string(), token: z.string(), exchange: z.string() })), ticks: z.record(z.any()), feedState: z.string() }),
  z.object({ type: z.literal('ticks'), ticks: z.record(z.any()), feedState: z.string() }),
  z.object({ type: z.literal('chart:init'), symbol: z.string(), interval: intervalSchema, candles: z.array(candleSchema) }),
  z.object({ type: z.literal('chart:update'), symbol: z.string(), interval: intervalSchema, candle: candleSchema }),
  z.object({ type: z.literal('error'), message: z.string() })
]);
