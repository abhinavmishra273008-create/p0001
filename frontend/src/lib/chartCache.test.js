import { expect, it } from 'vitest';
import { closedBars, readCandles, saveZoom, takeZoom, viewOf, zoomOf } from './chartCache';

it('never saves the candle that is still forming', () => {
    const bars = [{ time: 60 }, { time: 120 }, { time: 180 }];
    expect(closedBars(bars, 60, 200_000)).toEqual([{ time: 60 }, { time: 120 }]);
    expect(closedBars(bars, 60, 240_000)).toHaveLength(3);
});

it('works without browser storage', async () => {
    expect(await readCandles('X:ONE_MINUTE')).toEqual([]);
    saveZoom('X', { from: -10, to: 5, time: 60 });
    expect(takeZoom('X')).toBeNull(); // only the zoom of before a refresh is given back
});

it('keeps the view where it is over many refreshes', () => {
    const bars = Array.from({ length: 300 }, (_, i) => ({ time: i * 60 }));
    for (const first of [{ from: 200, to: 290 }, { from: 200, to: 304 }, { from: 200, to: 298.5 }]) {
        let view = first;
        for (let refresh = 0; refresh < 20; refresh += 1) {
            const zoom = zoomOf(bars, view);
            view = viewOf(bars.slice(0, -1), zoom); // the forming candle is not there yet
            if (zoom.atEnd) view = { from: view.from + 1, to: view.to + 1 }; // the chart follows its newest candle
        }
        expect(view).toEqual(first);
    }
});
