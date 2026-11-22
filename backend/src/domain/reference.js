export class ReferenceService {
  constructor(storage) { this.storage = storage; }
  find(symbol) { return this.storage.one('SELECT symbol,token,exchange,name,expiry,strike,instrument_type AS instrumentType,lot_size AS lotSize FROM instruments WHERE upper(symbol)=upper(?)', [symbol]); }
  search(q) { return this.storage.query(`SELECT symbol,token,exchange,name,expiry,strike,instrument_type AS instrumentType,lot_size AS lotSize FROM instruments WHERE symbol LIKE ? OR name LIKE ? ORDER BY symbol LIMIT 30`, [`%${q.toUpperCase()}%`, `%${q.toUpperCase()}%`]); }
  underlyings() { return this.storage.query(`SELECT DISTINCT name FROM instruments WHERE instrument_type IN ('OPTIDX','OPTSTK') AND name IS NOT NULL ORDER BY name`).map((x) => x.name); }
  expiries(name) { return this.storage.query(`SELECT DISTINCT expiry FROM instruments WHERE name=? AND instrument_type IN ('OPTIDX','OPTSTK') AND expiry IS NOT NULL ORDER BY expiry`, [name]).map((x) => x.expiry); }
  options(name, expiry) { return this.storage.query(`SELECT symbol,token,exchange,name,expiry,strike,instrument_type AS instrumentType,lot_size AS lotSize FROM instruments WHERE name=? AND expiry=? AND instrument_type IN ('OPTIDX','OPTSTK') ORDER BY strike`, [name, expiry]); }
}
