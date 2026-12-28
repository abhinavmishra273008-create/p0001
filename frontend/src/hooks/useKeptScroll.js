import { useEffect } from 'react';

const KEY = 'kept:scroll';
const GIVE_UP_MS = 5_000;

/** After a refresh the page is at the same height again, as soon as enough of it is drawn. */
export function useKeptScroll(ready, page) {
    useEffect(() => {
        const save = () => {
            try {
                sessionStorage.setItem(KEY, JSON.stringify({ page, y: window.scrollY }));
            } catch {
                // storage unavailable (private mode)
            }
        };
        window.addEventListener('pagehide', save);
        return () => window.removeEventListener('pagehide', save);
    }, [page]);

    useEffect(() => {
        if (!ready) return undefined;
        let kept = null;
        try {
            kept = JSON.parse(sessionStorage.getItem(KEY));
            sessionStorage.removeItem(KEY);
        } catch {
            // nothing was kept
        }
        if (!kept || kept.page !== page || !(kept.y > 0)) return undefined;
        const until = Date.now() + GIVE_UP_MS;
        const timer = setInterval(() => {
            if (document.documentElement.scrollHeight - window.innerHeight >= kept.y) window.scrollTo(0, kept.y);
            else if (Date.now() < until) return;
            stop();
        }, 100);
        // The user is faster: the page stays where they go.
        const byHand = ['wheel', 'touchstart', 'keydown', 'mousedown'];
        const stop = () => {
            clearInterval(timer);
            for (const name of byHand) window.removeEventListener(name, stop);
        };
        for (const name of byHand) window.addEventListener(name, stop, { passive: true });
        return stop;
    }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps
}
