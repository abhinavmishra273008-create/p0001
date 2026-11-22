import Database from 'better-sqlite3';
import path from 'node:path';
import { mkdirSync } from 'node:fs';

export class Storage {
  constructor(file = path.join(process.cwd(), '.data', 'dashboard.sqlite')) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS watchlist(symbol TEXT PRIMARY KEY, token TEXT NOT NULL, exchange TEXT NOT NULL, added_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS candles(symbol TEXT NOT NULL, interval TEXT NOT NULL, time INTEGER NOT NULL, open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL, status TEXT NOT NULL, PRIMARY KEY(symbol, interval, time));
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS orders_audit(id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, payload TEXT NOT NULL, response TEXT, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS instruments(symbol TEXT PRIMARY KEY, token TEXT NOT NULL, exchange TEXT NOT NULL, name TEXT, expiry TEXT, strike REAL, instrument_type TEXT, lot_size INTEGER, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS instruments_token ON instruments(exchange, token); CREATE INDEX IF NOT EXISTS instruments_option ON instruments(name, expiry, strike);`);
  }
  saveInstrument(row) { this.db.prepare(`INSERT INTO instruments VALUES (@symbol,@token,@exchange,@name,@expiry,@strike,@instrumentType,@lotSize,@updatedAt) ON CONFLICT(symbol) DO UPDATE SET token=excluded.token,exchange=excluded.exchange,name=excluded.name,expiry=excluded.expiry,strike=excluded.strike,instrument_type=excluded.instrument_type,lot_size=excluded.lot_size,updated_at=excluded.updated_at`).run(row); }
  query(sql, params = []) { return this.db.prepare(sql).all(...params); }
  one(sql, params = []) { return this.db.prepare(sql).get(...params) ?? null; }
  saveCandle(symbol, interval, candle) { this.db.prepare(`INSERT INTO candles VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(symbol,interval,time) DO UPDATE SET open=excluded.open,high=excluded.high,low=excluded.low,close=excluded.close,volume=excluded.volume,status=excluded.status`).run(symbol, interval, candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume, candle.status); }
  candles(symbol, interval, from = 0) { return this.query('SELECT time,open,high,low,close,volume,status FROM candles WHERE symbol=? AND interval=? AND time>=? ORDER BY time', [symbol, interval, from]); }
  close() { this.db.close(); }
}
