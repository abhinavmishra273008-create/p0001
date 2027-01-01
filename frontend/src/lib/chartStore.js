import { useSyncExternalStore } from 'react';

/** A value outside React: a new one renders only the components that read it, never the chart around them. */
export function createStore(value) {
    const listeners = new Set();
    return {
        get: () => value,
        set(next) {
            if (Object.is(value, next)) return;
            value = next;
            for (const listener of [...listeners]) listener();
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
    };
}

export const useStore = (store) => useSyncExternalStore(store.subscribe, store.get);
