// What a chart needs to be there at once after a refresh: its closed candles (IndexedDB) and its zoom (this tab only).
// Without storage (private mode) a chart waits for the server, as it did before.

const DB_NAME = 'chart-candles';
const STORE = 'candles';
const MAX_AGE_MS = 10 * 24 * 3600_000;
const MAX_CHARTS = 80;
const MAX_BARS = 6_000;
const SAVE_AFTER_MS = 1_000;

let opening = null;
const unsaved = new Map(); // key -> { candles, seconds, timer }

const done = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

function open() {
    opening ||= (async () => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'key' }).createIndex('savedAt', 'savedAt');
        const db = await done(request);
        db.onversionchange = () => db.close();
        await removeOld(db).catch(() => {});
        return db;
    })();
    return opening;
}

async function removeOld(db) {
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
    const byAge = store.index('savedAt');
    const tooMany = (await done(store.count())) - MAX_CHARTS;
    const oldest = tooMany > 0 ? await done(byAge.getAllKeys(null, tooMany)) : [];
    const expired = await done(byAge.getAllKeys(IDBKeyRange.upperBound(Date.now() - MAX_AGE_MS)));
    for (const key of new Set([...oldest, ...expired])) store.delete(key);
}

/** The bars that were closed already: the one still forming would be wrong by the time it is read again. */
export function closedBars(candles, seconds, now = Date.now()) {
    return candles.filter((bar) => (bar.time + seconds) * 1000 <= now).slice(-MAX_BARS);
}

/** The saved candles of a chart, [] when there are none. Never fails. */
export async function readCandles(key) {
    try {
        const db = await open();
        const row = await done(db.transaction(STORE).objectStore(STORE).get(key));
        return Array.isArray(row?.candles) && Date.now() - row.savedAt < MAX_AGE_MS ? row.candles : [];
    } catch {
        return [];
    }
}

/** Saves the newest candles of a chart a moment later, in one go. */
export function saveCandles(key, candles, seconds) {
    clearTimeout(unsaved.get(key)?.timer);
    unsaved.set(key, { candles, seconds, timer: setTimeout(() => void write(key), SAVE_AFTER_MS) });
}

async function write(key) {
    const entry = unsaved.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    unsaved.delete(key);
    try {
        const candles = closedBars(entry.candles, entry.seconds);
        if (!candles.length) return;
        const db = await open();
        db.transaction(STORE, 'readwrite').objectStore(STORE).put({ key, savedAt: Date.now(), candles });
    } catch {
        // No storage, or it is full.
    }
}

if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => {
        for (const key of [...unsaved.keys()]) void write(key);
    });
}

const ZOOM_KEY = 'chart:zoom';
const MAX_ZOOMS = 40;

function readZooms() {
    try {
        return new Map(JSON.parse(sessionStorage.getItem(ZOOM_KEY)) || []);
    } catch {
        return new Map();
    }
}

const zooms = readZooms();
const beforeRefresh = new Map(zooms);

/** The zoom a chart had before the page was refreshed. Given once: a chart opened again later starts at its newest bars. */
export function takeZoom(key) {
    const zoom = beforeRefresh.get(key) || null;
    beforeRefresh.delete(key);
    return zoom;
}

/**
 * The zoom to keep for a visible range. At the newest bars it is counted from the last bar. Scrolled back it is
 * counted from the last closed bar: the forming one is not saved, so it is not there yet after a refresh.
 */
export function zoomOf(bars, { from, to }) {
    const last = bars.length - 1;
    const atEnd = to >= last;
    const at = atEnd ? last : Math.max(0, last - 1);
    return { from: from - at, to: to - at, time: bars[at].time, atEnd };
}

/** The visible range of a kept zoom in `bars`, null when its bars are not there. */
export function viewOf(bars, { from, to, time, atEnd }) {
    const at = atEnd ? bars.length - 1 : bars.findLastIndex((bar) => bar.time <= time);
    return at >= 0 && to > from && at + to >= 0 ? { from: at + from, to: at + to } : null;
}

/** `zoom`: what zoomOf gives. null forgets it. */
export function saveZoom(key, zoom) {
    zooms.delete(key);
    if (zoom) zooms.set(key, zoom);
    if (zooms.size > MAX_ZOOMS) zooms.delete(zooms.keys().next().value);
    try {
        sessionStorage.setItem(ZOOM_KEY, JSON.stringify([...zooms]));
    } catch {
        // Storage not available.
    }
}
