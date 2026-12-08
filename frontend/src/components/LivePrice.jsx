import { memo, useRef } from 'react';

/**
 * Price cell that flashes green on an uptick and red on a downtick.
 * The flash restarts by changing the element key, so no timers or extra
 * renders are needed and many cells can flash at once cheaply.
 */
function LivePriceImpl({ value, digits = 2, prefix = '₹', className = '', placeholder = '-' }) {
    const lastRef = useRef({ value: null, dir: 'flat', seq: 0 });
    const n = Number(value);
    const valid = Number.isFinite(n) && n > 0;

    const state = lastRef.current;
    if (valid && state.value !== null && n !== state.value) {
        state.dir = n > state.value ? 'up' : 'down';
        state.seq += 1;
    }
    if (valid) state.value = n;

    if (!valid) return <span className={className}>{placeholder}</span>;

    const flash = state.seq > 0 ? (state.dir === 'up' ? 'price-flash-up' : 'price-flash-down') : '';
    return (
        <span key={state.seq} className={`price-flash ${flash} ${className}`}>
            {prefix}{n.toFixed(digits)}
        </span>
    );
}

export const LivePrice = memo(LivePriceImpl);
