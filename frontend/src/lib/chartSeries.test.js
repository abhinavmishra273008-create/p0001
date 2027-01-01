import { describe, expect, it } from 'vitest';
import { applyRows } from './chartSeries';

const bar = (time, close, color = 'green') => ({ time, open: 1, high: 9, low: 1, close, color });
const makeSeries = () => ({ calls: [], setData(rows) { this.calls.push(['all', rows.length]); }, update(row) { this.calls.push(['one', row.time]); } });

describe('applyRows', () => {
    const before = [bar(1, 5), bar(2, 5), bar(3, 5)];
    const run = (from, rows) => {
        const series = makeSeries();
        applyRows(series, from, rows);
        return series.calls;
    };

    it('touches only the last candle for a price', () => expect(run(before, [bar(1, 5), bar(2, 5), bar(3, 6)])).toEqual([['one', 3]]));
    it('does nothing when nothing changed', () => expect(run(before, before.map((row) => ({ ...row })))).toEqual([]));
    it('closes a candle and opens the next one without setting all rows', () => {
        expect(run(before, [bar(1, 5), bar(2, 5), bar(3, 7), bar(4, 7)])).toEqual([['one', 3], ['one', 4]]);
    });
    it('sets all rows for a new series, another chart, older candles or a repaired one', () => {
        expect(run(null, before)).toEqual([['all', 3]]);
        expect(run(before, [bar(11, 5), bar(12, 5), bar(13, 5)])).toEqual([['all', 3]]);
        expect(run(before, [bar(0, 5), ...before])).toEqual([['all', 4]]);
        expect(run(before, [bar(1, 5), bar(2, 8), bar(3, 5)])).toEqual([['all', 3]]);
        expect(run(before, [])).toEqual([['all', 0]]);
    });
    it('sees a new colour of an older candle', () => expect(run(before, [bar(1, 5, 'red'), bar(2, 5), bar(3, 5)])).toEqual([['all', 3]]));
});
