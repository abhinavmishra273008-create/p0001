/** Behind the price of a paper fill that had no bid or ask, so it got the last traded price. */
export function LtpNote({ show }) {
    if (!show) return null;
    return (
        <span className="ml-1 rounded bg-amber-500/15 px-1 font-sans text-[9px] font-semibold text-amber-300" title="There was no bid or ask at that moment, so this order was filled at the last traded price (LTP).">
            LTP, no bid/ask
        </span>
    );
}
