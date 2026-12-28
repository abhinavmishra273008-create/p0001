// What is chosen or typed on a page stays the same when the browser is refreshed: it is kept in the storage of this
// browser tab. A page that is left in the app (not refreshed) forgets it, as before. Passwords are never kept.
import { useEffect, useState } from 'react';
import { RECORDING_API, useApi } from './apiContext';

function read(key) {
    try {
        return JSON.parse(sessionStorage.getItem(key)) ?? undefined;
    } catch {
        return undefined;
    }
}

function write(key, json) {
    try {
        if (json === undefined) sessionStorage.removeItem(key);
        else sessionStorage.setItem(key, json);
    } catch {
        // storage unavailable (private mode); a refresh then starts with the defaults
    }
}

/** What was kept under this name before the refresh, or undefined. */
export function useRestored(name) {
    const key = useKey(name);
    return useState(() => read(key))[0];
}

/** Keeps `value` for the next refresh. undefined: leaves what is there. */
export function useKeep(name, value) {
    const key = useKey(name);
    const json = JSON.stringify(value);
    useEffect(() => {
        if (json !== undefined) write(key, json);
    }, [key, json]);
    // A refresh does not run this; leaving the page inside the app does.
    useEffect(() => () => write(key, undefined), [key]);
}

/** useState whose value is the same after a refresh. */
export function useKeptState(name, initial) {
    const restored = useRestored(name);
    const [value, setValue] = useState(restored === undefined ? initial : restored);
    useKeep(name, value);
    return [value, setValue];
}

/** The algo tabs of a recording and those of the live app keep their own values. */
function useKey(name) {
    return `kept:${useApi() === RECORDING_API ? 'recording:' : ''}${name}`;
}
