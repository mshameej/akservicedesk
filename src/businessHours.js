// Business-hours calendars: SLA deadlines count only working time (per team / region).
import { one, all } from './db.js';

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WD_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const pad = (n) => String(n).padStart(2, '0');

const formatters = new Map();
function formatter(tz) {
  if (!formatters.has(tz)) {
    formatters.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return formatters.get(tz);
}

export function isValidTimezone(tz) {
  try { formatter(tz); return true; } catch { return false; }
}

// Local calendar fields of an instant in a time zone.
export function zonedParts(ms, tz) {
  const o = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, wd: WD_INDEX[o.weekday] };
}

const offsetAt = (ms, tz) => {
  const p = zonedParts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
};

// UTC instant for a local wall-clock time in a time zone (handles DST transitions).
export function zonedToUtc(y, m, d, h, mi, tz) {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let result = guess - offsetAt(guess, tz);
  const second = offsetAt(result, tz);
  if (guess - second !== result) result = guess - second;
  return result;
}

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + (m || 0);
};

export function loadSchedule(id) {
  const s = id ? one('SELECT * FROM schedules WHERE id = ?', id) : null;
  if (!s) return null;
  return {
    ...s,
    days: new Set(String(s.work_days).split(',').filter((x) => x !== '').map(Number)),
    startMin: toMinutes(s.start_time),
    endMin: toMinutes(s.end_time),
    holidays: new Set(all('SELECT date FROM holidays WHERE schedule_id = ?', id).map((r) => r.date)),
  };
}

const localDateKey = (p) => `${p.y}-${pad(p.m)}-${pad(p.d)}`;

/** Add `minutes` of working time to `startIso` using the calendar. Falls back to clock time without one. */
export function addBusinessMinutes(startIso, minutes, schedule) {
  const start = new Date(startIso).getTime();
  if (!schedule || !schedule.days.size || schedule.endMin <= schedule.startMin) {
    return new Date(start + minutes * 60000).toISOString();
  }
  const tz = schedule.timezone;
  let cur = start;
  let remaining = minutes * 60000;
  for (let i = 0; i < 1500; i++) { // ~4 years of days: guards against calendars full of holidays
    const p = zonedParts(cur, tz);
    if (schedule.days.has(p.wd) && !schedule.holidays.has(localDateKey(p))) {
      const dayStart = zonedToUtc(p.y, p.m, p.d, Math.floor(schedule.startMin / 60), schedule.startMin % 60, tz);
      const dayEnd = zonedToUtc(p.y, p.m, p.d, Math.floor(schedule.endMin / 60), schedule.endMin % 60, tz);
      if (cur < dayStart) cur = dayStart;
      if (cur < dayEnd) {
        const available = dayEnd - cur;
        if (remaining <= available) return new Date(cur + remaining).toISOString();
        remaining -= available;
      }
    }
    const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
    cur = zonedToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, tz);
  }
  return new Date(start + minutes * 60000).toISOString();
}

/** Is the calendar inside working hours at this instant? */
export function isOpen(schedule, at = Date.now()) {
  if (!schedule) return true;
  const p = zonedParts(at, schedule.timezone);
  if (!schedule.days.has(p.wd) || schedule.holidays.has(localDateKey(p))) return false;
  const mins = p.h * 60 + p.mi;
  return mins >= schedule.startMin && mins < schedule.endMin;
}

export function describeSchedule(s) {
  if (!s) return 'Around the clock';
  const days = [...s.days].sort((a, b) => a - b);
  // Show runs of consecutive days compactly, e.g. "Sun–Thu".
  const short = (d) => WEEKDAYS[d].slice(0, 3);
  const runs = [];
  for (const d of days) {
    const last = runs.at(-1);
    if (last && last[1] === d - 1) last[1] = d; else runs.push([d, d]);
  }
  const dayText = runs.map(([a, b]) => (a === b ? short(a) : `${short(a)}–${short(b)}`)).join(', ') || 'No working days';
  return `${dayText}, ${s.start_time}–${s.end_time} (${s.timezone})`;
}

export const defaultTeam = () => one('SELECT * FROM teams WHERE is_default = 1 ORDER BY id LIMIT 1') || one('SELECT * FROM teams ORDER BY id LIMIT 1');

/** Calendar used for a ticket in this team (falls back to the default team's calendar). */
export function scheduleForTeam(teamId) {
  const team = (teamId && one('SELECT * FROM teams WHERE id = ?', teamId)) || defaultTeam();
  return loadSchedule(team?.schedule_id) || loadSchedule(defaultTeam()?.schedule_id);
}

const norm = (s) => String(s || '').trim().toLowerCase();

/** All locations served by any team, for pick lists. */
export function knownLocations() {
  const set = new Set();
  for (const t of all('SELECT locations FROM teams')) {
    for (const l of String(t.locations || '').split(',')) if (l.trim()) set.add(l.trim());
  }
  return [...set].sort();
}

/**
 * Choose the team for a new ticket:
 * 1. the team whose locations include the requester's location (regional team);
 * 2. otherwise the category's team;
 * 3. otherwise the default team.
 */
export function routeTeam(requesterLocation, categoryId) {
  const loc = norm(requesterLocation);
  if (loc) {
    for (const t of all('SELECT * FROM teams ORDER BY is_default, id')) {
      if (String(t.locations || '').split(',').map(norm).includes(loc)) return t.id;
    }
  }
  if (categoryId) {
    const c = one('SELECT team_id FROM categories WHERE id = ?', categoryId);
    if (c?.team_id) return c.team_id;
  }
  return defaultTeam()?.id ?? null;
}

// Date display uses the default calendar's time zone.
export function displayTimezone() {
  const t = defaultTeam();
  const s = t?.schedule_id ? one('SELECT timezone FROM schedules WHERE id = ?', t.schedule_id) : null;
  return s?.timezone || 'UTC';
}
