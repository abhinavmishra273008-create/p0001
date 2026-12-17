import { useEffect, useState } from 'react';

const show = (value) => (value == null || !Number.isFinite(Number(value)) ? '' : String(value));

/**
 * Number input that lets the user type freely (empty, "0.", "0.3") and passes only valid
 * numbers inside [min, max] to `onChange`. On blur an out-of-range or empty entry is
 * clamped (or restored), so the field never silently jumps while typing.
 */
export function NumberField({ value, onChange, min, max, step = 'any', integer = false, className = '', ...rest }) {
    const [text, setText] = useState(show(value));
    const [focused, setFocused] = useState(false);

    useEffect(() => {
        if (!focused) setText(show(value));
    }, [value, focused]);

    const inRange = (n) => (min == null || n >= Number(min)) && (max == null || n <= Number(max));
    const clamp = (n) => {
        let next = integer ? Math.round(n) : n;
        if (min != null) next = Math.max(Number(min), next);
        if (max != null) next = Math.min(Number(max), next);
        return next;
    };

    return (
        <input
            type="number"
            inputMode={integer ? 'numeric' : 'decimal'}
            min={min}
            max={max}
            step={step}
            value={text}
            onFocus={() => setFocused(true)}
            onChange={(event) => {
                const raw = event.target.value;
                setText(raw);
                if (raw.trim() === '') return;
                const n = Number(raw);
                if (Number.isFinite(n) && inRange(n) && (!integer || Number.isInteger(n))) onChange(n);
            }}
            onBlur={() => {
                setFocused(false);
                const n = Number(text);
                if (text.trim() === '' || !Number.isFinite(n)) {
                    setText(show(value));
                    return;
                }
                const next = clamp(n);
                setText(show(next));
                if (next !== Number(value)) onChange(next);
            }}
            className={className}
            {...rest}
        />
    );
}
