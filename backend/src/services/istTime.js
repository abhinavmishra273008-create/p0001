// India has one time zone and no summer time: UTC + 5:30. All functions take a Date or milliseconds.
const IST_OFFSET_MS = 19_800_000;

const inIndia = (at) => new Date(Number(at) + IST_OFFSET_MS).toISOString();

/** '2026-12-25' */
export const istDayKey = (at = Date.now()) => inIndia(at).slice(0, 10);

/** '10:15:23.456' */
export const istClock = (at = Date.now()) => inIndia(at).slice(11, 23);

/** Minutes since midnight: 09:20 is 560. */
export const istMinutes = (at = Date.now()) => Math.floor((Number(at) + IST_OFFSET_MS) / 60_000) % 1440;
