import { z } from 'zod';
import { intervalSchema } from '../../../shared/protocol/index.js';
export async function registerRoutes(app, services) {
  app.setErrorHandler((error, _request, reply) => reply.code(error.statusCode ?? 500).send({ error: error.message || 'Internal server error' }));
  app.get('/api/health', async () => ({ feedState: services.feedState(), marketStatus: { state: 'unknown', reason: 'Official exchange calendar has not been fetched' }, tradingEnabled: services.tradingEnabled }));
  app.get('/api/instruments/search', async (request) => ({ data: services.reference.search(z.object({ q: z.string().min(1) }).parse(request.query).q) }));
  app.get('/api/options/underlyings', async () => ({ data: services.reference.underlyings() }));
  app.get('/api/options/expiries', async (request) => { const { underlying } = z.object({ underlying: z.string().min(1) }).parse(request.query); return { data: services.reference.expiries(underlying) }; });
  app.get('/api/options/chain', async (request) => { const { underlying, expiry } = z.object({ underlying: z.string().min(1), expiry: z.string().min(1) }).parse(request.query); return services.options.chain(underlying, expiry); });
  app.post('/api/candles', async (request) => { const body = z.object({ symbol: z.string().min(1), interval: intervalSchema }).parse(request.body); const instrument = services.reference.find(body.symbol); if (!instrument) throw Object.assign(new Error('Instrument not found'), { statusCode: 404 }); const range = services.history.lookback(body.interval); return { data: await services.history.get(instrument, body.interval, range.fromdate, range.todate) }; });
  app.get('/api/watchlist', async () => ({ data: services.watchlist(), ticks: services.ticks.all() }));
  app.post('/api/watchlist', async (request) => { const { symbol } = z.object({ symbol: z.string().min(1) }).parse(request.body); const instrument = services.reference.find(symbol); if (!instrument) throw Object.assign(new Error('Instrument not found'), { statusCode: 404 }); services.addWatchlist(instrument); return { data: instrument }; });
  app.delete('/api/watchlist/:symbol', async (request) => { services.removeWatchlist(z.object({ symbol: z.string().min(1) }).parse(request.params).symbol); return { ok: true }; });
  app.get('/api/ipo', async () => { throw Object.assign(new Error('IPO data unavailable: an authenticated official NSE/BSE provider has not been configured'), { statusCode: 503 }); });
  app.get('/api/account/snapshot', async () => { throw Object.assign(new Error('Account data unavailable: live broker response has not yet been observed and mapped'), { statusCode: 503 }); });
}
