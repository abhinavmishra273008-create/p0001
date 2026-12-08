import { TONE_TEXT, dayChange, formatPct, formatSigned } from '../lib/priceTone';
import { LivePrice } from './LivePrice';

export function SymbolDetail({ symbol, tick }) {
    if (!symbol || !tick?.tick) {
        return (<section className="panel">
        <h2 className="text-lg font-semibold">Symbol Detail</h2>
        <p className="mt-2 text-sm text-slate-400">{symbol ? 'Waiting for the first live tick...' : 'Select a symbol from watchlist.'}</p>
      </section>);
    }
    const t = tick.tick;
    const stale = Boolean(tick.stale);
    const { change, changePct, tone } = dayChange(t.ltp, t.close);
    const ltpTone = stale ? 'text-slate-400' : TONE_TEXT[tone];
    // SmartStream flag: 1 = bid (buy side), 0 = ask (sell side).
    const depth = Array.isArray(t.bestFive) ? t.bestFive : [];
    const bids = depth.filter((row) => row.flag === 1);
    const asks = depth.filter((row) => row.flag !== 1);

    return (<section className="panel">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold">{symbol}</h2>
        {stale && <span className="text-[10px] font-semibold text-amber-400">STALE</span>}
      </div>
      <div className={`mt-1 flex items-baseline gap-2 ${ltpTone}`}>
        <span className="text-2xl font-bold"><LivePrice value={t.ltp}/></span>
        <span className="text-sm font-semibold tabular-nums">
          {change === null ? '—' : `${formatSigned(change)} ${formatPct(changePct)}`}
        </span>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
        <Cell label="Volume" value={t.volume}/>
        <Cell label="Prev Close" value={t.close}/>
        <Cell label="Open" value={t.open}/>
        <Cell label="High" value={t.high} className="text-emerald-300"/>
        <Cell label="Low" value={t.low} className="text-rose-300"/>
        <Cell label="Avg Price" value={t.avgTradedPrice}/>
        <Cell label="Total Buy Qty" value={t.totalBuyQty} className="text-emerald-300"/>
        <Cell label="Total Sell Qty" value={t.totalSellQty} className="text-rose-300"/>
      </div>

      <h3 className="mt-4 text-sm font-semibold uppercase text-slate-300">5-level Depth</h3>
      {depth.length === 0 ? (
        <p className="mt-2 text-xs text-slate-500">Depth is not available for this instrument.</p>
      ) : (
        <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
          <DepthSide title="Bid" rows={bids} tone="text-emerald-400" />
          <DepthSide title="Ask" rows={asks} tone="text-rose-400" />
        </div>
      )}
    </section>);
}

function DepthSide({ title, rows, tone }) {
    return (<div className="space-y-1">
      <div className="grid grid-cols-3 px-2 text-[10px] uppercase text-slate-500">
        <span>{title}</span><span className="text-right">Qty</span><span className="text-right">Orders</span>
      </div>
      {rows.map((row, idx) => (<div key={idx} className="grid grid-cols-3 rounded bg-slate-950/60 px-2 py-1 tabular-nums">
          <span className={`font-semibold ${tone}`}>{row.price ?? '-'}</span>
          <span className="text-right">{row.qty ?? '-'}</span>
          <span className="text-right text-slate-400">{row.orders}</span>
        </div>))}
    </div>);
}

function Cell({ label, value, className = '' }) {
    return (<div className="rounded bg-slate-950/60 p-2">
      <div className="text-xs text-slate-400">{label}</div>
      <div className={`font-semibold tabular-nums ${className}`}>{value ?? '-'}</div>
    </div>);
}
