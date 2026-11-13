import { createChart } from 'lightweight-charts';
import { useEffect, useRef } from 'react';

export function CandleChart({ candles, interval = 'ONE_MINUTE', onIntervalChange }) {
    const hostRef = useRef(null);
    const chartRef = useRef(null);
    const seriesRef = useRef(null);

    const intervals = [
        { label: '1m', value: 'ONE_MINUTE' },
        { label: '5m', value: 'FIVE_MINUTE' },
        { label: '15m', value: 'FIFTEEN_MINUTE' },
        { label: '1D', value: 'ONE_DAY' }
    ];

    useEffect(() => {
        if (!hostRef.current) return;

        const chart = createChart(hostRef.current, {
            height: 320,
            layout: {
                textColor: '#cbd5e1',
                background: { color: '#020617' }
            },
            grid: {
                vertLines: { color: '#1e293b' },
                horzLines: { color: '#1e293b' }
            },
            timeScale: {
                borderColor: '#334155',
                timeVisible: true,
                secondsVisible: false
            }
        });

        const series = chart.addCandlestickSeries({
            upColor: '#10b981',
            downColor: '#ef4444',
            borderVisible: false,
            wickUpColor: '#10b981',
            wickDownColor: '#ef4444'
        });

        chartRef.current = chart;
        seriesRef.current = series;

        const resize = () => {
            if (!hostRef.current) return;
            chart.applyOptions({ width: hostRef.current.clientWidth });
        };

        resize();
        window.addEventListener('resize', resize);

        return () => {
            window.removeEventListener('resize', resize);
            chart.remove();
            chartRef.current = null;
            seriesRef.current = null;
        };
    }, []);

    useEffect(() => {
        if (seriesRef.current && Array.isArray(candles)) {
            // Sort by time ascending to prevent lightweight-charts assertion errors
            const sorted = [...candles].sort((a, b) => a.time - b.time);
            seriesRef.current.setData(sorted);
        }
    }, [candles]);

    return (
        <div className="space-y-2">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                <span className="text-xs text-slate-400 font-medium">Candlestick Chart</span>
                {onIntervalChange && (
                    <div className="flex gap-1">
                        {intervals.map((item) => (
                            <button
                                key={item.value}
                                onClick={() => onIntervalChange(item.value)}
                                className={`px-2 py-0.5 text-[11px] font-semibold rounded transition-colors ${
                                    interval === item.value
                                        ? 'bg-cyan-500 text-slate-950'
                                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                                }`}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                )}
            </div>
            <div ref={hostRef} className="w-full" />
        </div>
    );
}
