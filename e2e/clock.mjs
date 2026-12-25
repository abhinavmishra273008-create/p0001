// Offsets Date by a constant: the clock runs at real speed, only the start time differs.
export function installClock(offset) {
    if (!offset) return;
    const Real = Date;
    const now = () => Real.now() + offset;
    globalThis.Date = new Proxy(Real, {
        construct: (T, args, NT) => Reflect.construct(T, args.length ? args : [now()], NT),
        apply: () => new Real(now()).toString(),
        get: (T, p) => (p === 'now' ? now : Reflect.get(T, p))
    });
}

/** Offset so that "now" reads as HH:MM[:SS] IST on the given IST date. */
export function offsetFor(hhmm, day = '2026-12-24') {
    const t = hhmm.length === 5 ? `${hhmm}:00` : hhmm;
    return Date.parse(`${day}T${t}+05:30`) - Date.now();
}
