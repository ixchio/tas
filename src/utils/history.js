/** Helpers for file history: the on/off switch and reading moments in time. */

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const UNIT_MS = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: DAY_MS, w: 7 * DAY_MS };
const UNIT_ALIASES = [
    [/^(s|secs?|seconds?)$/, 's'],
    [/^(m|mins?|minutes?)$/, 'm'],
    [/^(h|hrs?|hours?)$/, 'h'],
    [/^(d|days?)$/, 'd'],
    [/^(w|wks?|weeks?)$/, 'w'],
    [/^(mo|months?)$/, 'month'],
    [/^(y|yrs?|years?)$/, 'year']
];

/** Old versions are kept unless the user turned history off. */
export function keepsHistory(config) {
    return config?.history !== false;
}

/** Date to the UTC text form SQLite's datetime() uses. */
export function toIndexTime(date) {
    return date.toISOString().slice(0, 19).replace('T', ' ');
}

/** Index time to a Date. Index times are UTC without a zone marker. */
export function fromIndexTime(value) {
    return new Date(/[zZ]$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
}

function endOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59);
}

function subtractMonths(date, months) {
    const result = new Date(date);
    result.setMonth(result.getMonth() - months);
    // 31 March minus one month is 28/29 February, not 2 or 3 March.
    if (result.getDate() !== date.getDate()) result.setDate(0);
    return result;
}

/**
 * Read a moment such as "yesterday", "last tuesday", "3 days ago", "2h",
 * "2026-12-24" or "2026-12-24 18:30", in local time. A day without a clock
 * time means the end of that day, so "yesterday" is how things stood when
 * yesterday ended.
 */
export function parseMoment(text, now = new Date()) {
    const value = String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const unreadable = () => new Error(
        `Could not read the time "${text}". Try "yesterday", "last tuesday", "3 days ago", "2026-12-24" or "2026-12-24 18:30"`
    );
    let moment = null;

    const absolute = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(z)?)?$/);
    const relative = value.match(/^(\d+|an?) ?([a-z]+)( ago)?$/);
    const weekday = value.match(/^(?:last |on )?([a-z]+)$/);

    if (value === 'now' || value === 'today') {
        moment = now;
    } else if (value === 'yesterday') {
        moment = endOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
    } else if (absolute) {
        const [year, month, day] = absolute.slice(1, 4).map(Number);
        const [hour, minute, second] = absolute.slice(4, 7).map(part => Number(part || 0));
        const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
        if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
            throw unreadable();
        }
        if (absolute[4] === undefined) {
            moment = endOfDay(new Date(year, month - 1, day));
            // Today has not ended yet, so "today's date" means right now.
            if (moment > now && moment.toDateString() === now.toDateString()) moment = now;
        } else {
            moment = absolute[7] ? check : new Date(year, month - 1, day, hour, minute, second);
        }
    } else if (relative) {
        const amount = /^an?$/.test(relative[1]) ? 1 : Number(relative[1]);
        const unit = UNIT_ALIASES.find(([pattern]) => pattern.test(relative[2]))?.[1];
        if (!unit) throw unreadable();
        if (unit === 'month') moment = subtractMonths(now, amount);
        else if (unit === 'year') moment = subtractMonths(now, amount * 12);
        else moment = new Date(now.getTime() - amount * UNIT_MS[unit]);
    } else if (weekday) {
        if (weekday[1] === 'week') moment = new Date(now.getTime() - 7 * DAY_MS);
        else if (weekday[1] === 'month') moment = subtractMonths(now, 1);
        else if (weekday[1] === 'year') moment = subtractMonths(now, 12);
        else {
            const index = weekday[1].length < 3 ? -1 : WEEKDAYS.findIndex(name => name.startsWith(weekday[1]));
            if (index < 0) throw unreadable();
            const daysBack = (now.getDay() - index + 7) % 7 || 7;
            moment = endOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack));
        }
    }

    if (!moment || Number.isNaN(moment.getTime())) throw unreadable();
    if (moment > now) throw new Error(`"${text}" is in the future`);
    return moment;
}

/** Records at a path: that exact file, or everything inside that folder. '' is everything. */
export function recordsUnder(records, logicalPath) {
    if (logicalPath === '') return records;
    return records.filter(record =>
        record.filename === logicalPath || record.filename.startsWith(`${logicalPath}/`)
    );
}
