// The three times of a rule: when it starts to buy, when it stops to buy, and when it sells what is still open.

/** The last useful minute: stocks and their options trade until 15:40, MCX until 23:55. */
export const LATEST_END = '15:40';
export const LATEST_END_MCX = '23:55';

const NAMES = { startTime: 'Start Time', noNewEntryAfter: 'Stop New Entries', squareOffTime: 'Square-Off Time' };

/** '09:20' -> 560, null when the text is not a time. */
export function minutesOf(text) {
    const [, hours, minutes] = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '')) || [];
    return hours ? Number(hours) * 60 + Number(minutes) : null;
}

/** What is wrong with these times, in words for the screen. Empty when they are fine. */
export function scheduleErrors(schedule, latestEnd = LATEST_END) {
    const unreadable = Object.keys(NAMES).filter((key) => minutesOf(schedule[key]) === null);
    if (unreadable.length > 0) return unreadable.map((key) => `${NAMES[key]} is not a valid time. Use HH:MM, for example 09:20.`);
    const late = ['noNewEntryAfter', 'squareOffTime'].filter((key) => minutesOf(schedule[key]) > minutesOf(latestEnd));
    if (late.length > 0) return late.map((key) => `${NAMES[key]} ${schedule[key]} is too late. The latest possible time is ${latestEnd} IST.`);
    const { startTime, noNewEntryAfter, squareOffTime } = schedule;
    const errors = [];
    if (minutesOf(startTime) >= minutesOf(noNewEntryAfter)) errors.push(`Start Time (${startTime}) must be before Stop New Entries (${noNewEntryAfter}).`);
    if (minutesOf(noNewEntryAfter) > minutesOf(squareOffTime)) errors.push(`Stop New Entries (${noNewEntryAfter}) must not be after Square-Off Time (${squareOffTime}).`);
    return errors;
}

/** The times of a rule as they are used: a missing or unreadable one is replaced, a too late end is moved forward. */
export function usableSchedule(schedule, defaults, latestEnd = LATEST_END) {
    const usable = { ...defaults, ...schedule };
    for (const key of Object.keys(NAMES)) {
        if (minutesOf(usable[key]) === null) usable[key] = defaults[key];
        if (minutesOf(usable[key]) > minutesOf(latestEnd)) usable[key] = latestEnd;
    }
    return usable;
}
