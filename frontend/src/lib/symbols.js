/** Trading symbols compare case-insensitively everywhere in the dashboard. */
export function sameSymbol(left, right) {
    return String(left || '').toUpperCase() === String(right || '').toUpperCase();
}
