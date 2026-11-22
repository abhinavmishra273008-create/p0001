export function SymbolDetail({ symbol, tick }) {
    if (!symbol || !tick) {
        return (<section className="panel">
        <h2 className="text-lg font-semibold">Symbol Detail</h2>
        <p className="mt-2 text-sm text-slate-400">Select a symbol from watchlist.</p>
      </section>);
    }
    const t = tick.tick;
    return (<section className="panel">
      <h2 className="text-lg font-semibold">{symbol}</h2>
      <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
        <Cell label="LTP" value={t.ltp}/>
        <Cell label="Volume" value={t.volume}/>
        <Cell label="Open" value={t.open}/>
        <Cell label="High" value={t.high}/>
        <Cell label="Low" value={t.low}/>
        <Cell label="Close" value={t.close}/>
        <Cell label="Buy Qty" value={t.totalBuyQty}/>
        <Cell label="Sell Qty" value={t.totalSellQty}/>
      </div>

      <h3 className="mt-4 text-sm font-semibold uppercase text-slate-300">5-level Depth</h3>
      <div className="mt-2 space-y-1 text-xs">
        {(t.bestFive ?? []).map((row, idx) => (<div key={idx} className="grid grid-cols-4 rounded bg-slate-950/60 px-2 py-1">
            <span>{row.flag === 1 ? 'BUY' : 'SELL'}</span>
            <span>{row.qty ?? '-'}</span>
            <span>{row.price ?? '-'}</span>
            <span>{row.orders}</span>
          </div>))}
      </div>
    </section>);
}
function Cell({ label, value }) {
    return (<div className="rounded bg-slate-950/60 p-2">
      <div className="text-xs text-slate-400">{label}</div>
      <div className="font-semibold">{value ?? '-'}</div>
    </div>);
}
