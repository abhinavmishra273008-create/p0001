const FIELDS = ['time', 'open', 'high', 'low', 'close', 'value', 'color', 'wickColor', 'borderColor'];

function sameRow(a, b) {
    for (const field of FIELDS) if (!Object.is(a[field], b[field])) return false;
    return true;
}

/**
 * Brings a series from the rows it has (`before`, null for a new series) to `rows`. When only the last row changed
 * or rows came after it, just those are updated. Anything else sets all rows again. True when all were set.
 */
export function applyRows(series, before, rows) {
    const last = (before?.length || 0) - 1;
    let same = 0;
    if (last >= 0 && rows.length > last) while (same < last && sameRow(before[same], rows[same])) same += 1;
    if (last >= 0 && same === last && rows[last]?.time === before[last].time) {
        try {
            for (let i = last; i < rows.length; i += 1) {
                if (i > last || !sameRow(before[i], rows[i])) series.update(rows[i]);
            }
            return false;
        } catch (error) {
            console.error('Chart series could not be updated, all its rows are set again', error);
        }
    }
    if (last < 0 && before && !rows.length) return false;
    try {
        series.setData(rows);
    } catch (error) {
        console.error('Chart series update failed', error);
    }
    return true;
}
