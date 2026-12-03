// Date / timezone helpers shared by the medication and schedule controllers.
// No external dependency.

// Intake times are entered in the patient's local time; events are stored in UTC.
const PATIENT_TIMEZONE = process.env.PATIENT_TIMEZONE || 'Europe/Berlin';
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Wall-clock parts of a UTC instant in the given timezone.
function zonedParts(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  return Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
}

// Offset (ms) of the timezone from UTC at the given instant, e.g. +3600000 for CET.
function timezoneOffsetMs(utcMs, timeZone) {
  const p = zonedParts(utcMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// 'YYYY-MM-DD' + 'HH:MM' in the patient's timezone -> UTC epoch ms (DST-aware).
function localToUtcMs(dateStr, timeStr, timeZone) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  const firstGuess = wall - timezoneOffsetMs(wall, timeZone);
  return wall - timezoneOffsetMs(firstGuess, timeZone);
}

// UTC epoch ms -> 'YYYY-MM-DD HH:MM:SS' for a DATETIME column.
const toSqlDateTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

// UTC epoch ms -> '2026-11-10T08:00:00Z' (ISO 8601 without milliseconds, as in the MQTT spec).
const toIsoSeconds = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function todayInTimezone(timeZone) {
  const p = zonedParts(Date.now(), timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

const addDays = (dateStr, n) =>
  new Date(Date.parse(`${dateStr}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

const daysBetween = (fromStr, toStr) =>
  Math.round((Date.parse(`${toStr}T00:00:00Z`) - Date.parse(`${fromStr}T00:00:00Z`)) / DAY_MS);

// A YYYY-MM-DD string that is also a real calendar date (rejects 2026-02-31).
const isValidDate = (s) =>
  typeof s === 'string' && DATE_PATTERN.test(s)
  && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && addDays(s, 0) === s;

// 'YYYY-MM-DD HH:MM:SS' (UTC, from the DB) -> { date, time } in the patient's timezone.
function utcSqlToLocal(sqlDateTime, timeZone = PATIENT_TIMEZONE) {
  const p = zonedParts(Date.parse(`${sqlDateTime.replace(' ', 'T')}Z`), timeZone);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    time: `${pad(p.hour)}:${pad(p.minute)}`,
  };
}

module.exports = {
  PATIENT_TIMEZONE,
  DAY_MS,
  zonedParts,
  localToUtcMs,
  toSqlDateTime,
  toIsoSeconds,
  todayInTimezone,
  addDays,
  daysBetween,
  isValidDate,
  utcSqlToLocal,
};