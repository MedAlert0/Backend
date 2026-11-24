const express = require('express');
const db = require('../config/db');

const router = express.Router();

const FREQUENCY_TYPE_IDS = {
  daily: 1,
  interval: 2,
};

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Intake times are entered in the patient's local time; events are stored in UTC.
const PATIENT_TIMEZONE = process.env.PATIENT_TIMEZONE || 'Europe/Berlin';
// How many days ahead events are generated. Open-ended medications are topped up
// daily by extendEventHorizon() (call it from the Scheduler).
const EVENT_HORIZON_DAYS = Number(process.env.EVENT_HORIZON_DAYS) || 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const isPositiveInt = (v) => Number.isInteger(v) && v > 0;
const isNonNegativeInt = (v) => Number.isInteger(v) && v >= 0;

// Returns an error message for the first invalid field, or null if the body is valid.
function validateMedication(body) {
  const {
    name, compartment, dosagePerIntake, safe_timeframeHours,
    startDate, endDate, scheduled_amount, inserted_amount,
    frequencyType, intervalDays, intakeTimes,
  } = body;

  if (typeof name !== 'string' || !name.trim()) return 'name is required.';
  if (!isPositiveInt(compartment)) return 'compartment must be a positive integer.';
  if (!isPositiveInt(dosagePerIntake)) return 'dosagePerIntake must be a positive integer.';
  if (!isNonNegativeInt(safe_timeframeHours)) return 'safe_timeframeHours must be a non-negative integer.';
  if (!DATE_PATTERN.test(startDate ?? '')) return 'startDate must be in YYYY-MM-DD format.';
  if (endDate != null && !DATE_PATTERN.test(endDate)) return 'endDate must be in YYYY-MM-DD format.';
  if (endDate != null && endDate < startDate) return 'endDate cannot be before startDate.';
  if (!isNonNegativeInt(scheduled_amount)) return 'scheduled_amount must be a non-negative integer.';
  if (!isNonNegativeInt(inserted_amount)) return 'inserted_amount must be a non-negative integer.';
  if (!(frequencyType in FREQUENCY_TYPE_IDS)) {
    return `frequencyType must be one of: ${Object.keys(FREQUENCY_TYPE_IDS).join(', ')}.`;
  }
  if (frequencyType === 'interval' && !isPositiveInt(intervalDays)) {
    return 'intervalDays must be a positive integer for interval schedules.';
  }
  if (!Array.isArray(intakeTimes) || intakeTimes.length === 0) {
    return 'intakeTimes must be a non-empty array.';
  }
  if (!intakeTimes.every((t) => TIME_PATTERN.test(t))) {
    return 'Each intake time must be in HH:MM format.';
  }
  if (new Set(intakeTimes).size !== intakeTimes.length) {
    return 'intakeTimes must not contain duplicates.';
  }
  return null;
}

const FREQUENCY_TYPE_NAMES = Object.fromEntries(
  Object.entries(FREQUENCY_TYPE_IDS).map(([name, id]) => [id, name])
);

// Parses a positive integer id from a query string value, or returns null.
function parseId(value) {
  const id = Number(value);
  return isPositiveInt(id) ? id : null;
}

// safe_timeframe is a TIME column, so convert hours to HH:MM:SS.
const toSafeTimeframe = (hours) => `${String(hours).padStart(2, '0')}:00:00`;

// No unique constraint on compartment, so check for another active medication explicitly.
async function isCompartmentOccupied(conn, compartment, excludeId = null) {
  const [rows] = await conn.execute(
    `SELECT id FROM medication
     WHERE compartment = ? AND is_active = 1 AND id <> ?
     LIMIT 1 FOR UPDATE`,
    [compartment, excludeId ?? 0]
  );
  return rows.length > 0;
}

async function insertSchedules(conn, medicationId, frequencyType, intervalDays, intakeTimes) {
  const frequencyTypeId = FREQUENCY_TYPE_IDS[frequencyType];
  const scheduleIntervalDays = frequencyType === 'interval' ? intervalDays : 0;
  for (const intakeTime of intakeTimes) {
    await conn.execute(
      `INSERT INTO medication_schedule
         (medication_id, intake_time, frequency_type_id, interval_days)
       VALUES (?, ?, ?, ?)`,
      [medicationId, intakeTime, frequencyTypeId, scheduleIntervalDays]
    );
  }
}

// ---------------------------------------------------------------------------
// Date / timezone helpers (no external dependency)
// ---------------------------------------------------------------------------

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

function todayInTimezone(timeZone) {
  const p = zonedParts(Date.now(), timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

const addDays = (dateStr, n) =>
  new Date(Date.parse(`${dateStr}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

const daysBetween = (fromStr, toStr) =>
  Math.round((Date.parse(`${toStr}T00:00:00Z`) - Date.parse(`${fromStr}T00:00:00Z`)) / DAY_MS);

// Does a schedule entry fire on the given date?
function occursOn(schedule, startDate, dateStr) {
  if (schedule.frequencyType !== 'interval') return true; // daily
  return daysBetween(startDate, dateStr) % schedule.intervalDays === 0;
}

// ---------------------------------------------------------------------------
// Intake events
// ---------------------------------------------------------------------------

let upcomingStatusId = null;
async function getUpcomingStatusId(conn) {
  if (upcomingStatusId != null) return upcomingStatusId;
  const [rows] = await conn.execute(
    "SELECT id FROM intake_status WHERE LOWER(name) = 'upcoming' LIMIT 1"
  );
  if (rows.length === 0) throw new Error("intake_status 'upcoming' is missing.");
  upcomingStatusId = rows[0].id;
  return upcomingStatusId;
}

// Creates (or joins) the intake events for one medication, from max(today, startDate)
// up to min(endDate, today + EVENT_HORIZON_DAYS). Events at the same moment are shared:
// a medication taken at 12:00 is added to the existing 12:00 event instead of a new one.
// Idempotent, so it is safe to run again for the same medication.
//
// med: { id, compartment, dosagePerIntake, startDate, endDate,
//        schedules: [{ time: 'HH:MM', frequencyType, intervalDays }] }
async function generateEvents(conn, med) {
  const nowMs = Date.now();
  const today = todayInTimezone(PATIENT_TIMEZONE);
  const horizonEnd = addDays(today, EVENT_HORIZON_DAYS);
  const from = med.startDate > today ? med.startDate : today;
  const to = med.endDate && med.endDate < horizonEnd ? med.endDate : horizonEnd;

  const datetimes = new Set();
  for (let date = from; date <= to; date = addDays(date, 1)) {
    for (const schedule of med.schedules) {
      if (!occursOn(schedule, med.startDate, date)) continue;
      const utcMs = localToUtcMs(date, schedule.time, PATIENT_TIMEZONE);
      if (utcMs <= nowMs) continue; // never attach to past or in-progress events
      datetimes.add(toSqlDateTime(utcMs));
    }
  }
  if (datetimes.size === 0) return 0;

  const statusId = await getUpcomingStatusId(conn);
  const nowSql = toSqlDateTime(nowMs);
  const eventTimes = [...datetimes];

  // Find-or-create every event (needs UNIQUE on intake_event.scheduled_datetime).
  await conn.query(
    `INSERT INTO intake_event (scheduled_datetime, status_id, status_updated_at)
     VALUES ?
     ON DUPLICATE KEY UPDATE id = id`,
    [eventTimes.map((dt) => [dt, statusId, nowSql])]
  );

  const [events] = await conn.query(
    'SELECT id FROM intake_event WHERE scheduled_datetime IN (?)',
    [eventTimes]
  );

  await conn.query(
    `INSERT INTO intake_event_medication
       (intake_event_id, medication_id, quantity, compartment)
     VALUES ?
     ON DUPLICATE KEY UPDATE quantity = VALUES(quantity), compartment = VALUES(compartment)`,
    [events.map((e) => [e.id, med.id, med.dosagePerIntake, med.compartment])]
  );

  return events.length;
}

// Removes a medication from its future, still-upcoming events and deletes events
// that no longer contain any medication. Past events (taken / missed / failed) and
// events already in progress (pending / lid_opened) are kept as history.
async function removeFutureEvents(conn, medicationId) {
  const statusId = await getUpcomingStatusId(conn);
  const nowSql = toSqlDateTime(Date.now());

  const [rows] = await conn.query(
    `SELECT iem.intake_event_id AS id
     FROM intake_event_medication iem
     JOIN intake_event e ON e.id = iem.intake_event_id
     WHERE iem.medication_id = ? AND e.status_id = ? AND e.scheduled_datetime > ?
     FOR UPDATE`,
    [medicationId, statusId, nowSql]
  );
  if (rows.length === 0) return 0;
  const eventIds = rows.map((r) => r.id);

  await conn.query(
    'DELETE FROM intake_event_medication WHERE medication_id = ? AND intake_event_id IN (?)',
    [medicationId, eventIds]
  );

  // Events shared with another medication stay; empty ones go.
  await conn.query(
    `DELETE FROM intake_event
     WHERE id IN (?)
       AND NOT EXISTS (
         SELECT 1 FROM intake_event_medication iem WHERE iem.intake_event_id = intake_event.id
       )`,
    [eventIds]
  );

  return eventIds.length;
}

// Builds the schedule list generateEvents() expects from a request body.
const schedulesFromBody = (frequencyType, intervalDays, intakeTimes) =>
  intakeTimes.map((time) => ({
    time,
    frequencyType,
    intervalDays: frequencyType === 'interval' ? intervalDays : 0,
  }));

// Daily job: extend the event window of every active medication by one more day.
// Call once a day from the Scheduler, e.g. require('./routes/medications').extendEventHorizon().
async function extendEventHorizon() {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const today = todayInTimezone(PATIENT_TIMEZONE);

    const [medications] = await conn.query(
      `SELECT id, compartment, dosage_per_intake AS dosagePerIntake,
              DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate,
              DATE_FORMAT(end_date, '%Y-%m-%d') AS endDate
       FROM medication
       WHERE is_active = 1 AND (end_date IS NULL OR end_date >= ?)`,
      [today]
    );
    if (medications.length === 0) {
      await conn.commit();
      return 0;
    }

    const [schedules] = await conn.query(
      `SELECT medication_id, TIME_FORMAT(intake_time, '%H:%i') AS time,
              frequency_type_id, interval_days
       FROM medication_schedule WHERE medication_id IN (?)`,
      [medications.map((m) => m.id)]
    );

    let total = 0;
    for (const med of medications) {
      med.schedules = schedules
        .filter((s) => s.medication_id === med.id)
        .map((s) => ({
          time: s.time,
          frequencyType: FREQUENCY_TYPE_NAMES[s.frequency_type_id],
          intervalDays: s.interval_days ?? 0,
        }));
      total += await generateEvents(conn, med);
    }

    await conn.commit();
    return total;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// GET /api/medications
router.get('/medications', async (req, res) => {
  try {
    const [medications] = await db.query(
      `SELECT id, name, compartment,
              dosage_per_intake AS dosagePerIntake,
              TIME_TO_SEC(safe_timeframe) / 3600 AS safeTimeframeHours,
              DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate,
              DATE_FORMAT(end_date, '%Y-%m-%d') AS endDate,
              scheduled_amount, inserted_amount, current_amount
       FROM medication
       WHERE is_active = 1
       ORDER BY compartment`
    );

    const [schedules] = await db.query(
      `SELECT s.medication_id,
              TIME_FORMAT(s.intake_time, '%H:%i') AS time,
              s.frequency_type_id, s.interval_days
       FROM medication_schedule s
       JOIN medication m ON m.id = s.medication_id
       WHERE m.is_active = 1
       ORDER BY s.intake_time`
    );

    const schedulesByMedication = new Map();
    for (const s of schedules) {
      if (!schedulesByMedication.has(s.medication_id)) schedulesByMedication.set(s.medication_id, []);
      schedulesByMedication.get(s.medication_id).push({
        time: s.time,
        frequencyType: FREQUENCY_TYPE_NAMES[s.frequency_type_id],
        intervalDays: s.interval_days ?? 0,
      });
    }

    res.json({
      medications: medications.map((m) => ({
        id: m.id,
        name: m.name,
        compartment: m.compartment,
        dosagePerIntake: m.dosagePerIntake,
        safe_timeframeHours: m.safeTimeframeHours == null ? null : Number(m.safeTimeframeHours),
        startDate: m.startDate,
        endDate: m.endDate,
        scheduled_amount: m.scheduled_amount,
        inserted_amount: m.inserted_amount,
        current_amount: m.current_amount,
        schedules: schedulesByMedication.get(m.id) ?? [],
      })),
    });
  } catch (err) {
    console.error('GET /medications failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/medications
router.post('/medications', async (req, res) => {
  const validationError = validateMedication(req.body);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  const {
    name, compartment, dosagePerIntake, safe_timeframeHours,
    startDate, endDate, scheduled_amount, inserted_amount,
    frequencyType, intervalDays, intakeTimes,
  } = req.body;

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    if (await isCompartmentOccupied(conn, compartment)) {
      await conn.rollback();
      return res.status(409).json({
        error: `Compartment ${compartment} is already assigned to an active medication.`,
      });
    }

    const [medicationResult] = await conn.execute(
      `INSERT INTO medication
         (name, compartment, dosage_per_intake, safe_timeframe,
          start_date, end_date, scheduled_amount, inserted_amount, current_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [name.trim(), compartment, dosagePerIntake, toSafeTimeframe(safe_timeframeHours),
        startDate, endDate ?? null, scheduled_amount, inserted_amount, inserted_amount]
    );
    const medicationId = medicationResult.insertId;

    await insertSchedules(conn, medicationId, frequencyType, intervalDays, intakeTimes);

    await generateEvents(conn, {
      id: medicationId,
      compartment,
      dosagePerIntake,
      startDate,
      endDate: endDate ?? null,
      schedules: schedulesFromBody(frequencyType, intervalDays, intakeTimes),
    });

    await conn.commit();

    res.status(201).json({
      message: 'Medication registered',
      medicationId,
    });
  } catch (err) {
    console.error('POST /medications failed:', err);
    if (conn) await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    if (conn) conn.release();
  }
});

// PUT /api/medications?id=1
router.put('/medications', async (req, res) => {
  const id = parseId(req.query.id);
  if (id == null) {
    return res.status(400).json({ error: 'id query parameter must be a positive integer.' });
  }

  const validationError = validateMedication(req.body)
    ?? (req.body.current_amount !== undefined && !isNonNegativeInt(req.body.current_amount)
      ? 'current_amount must be a non-negative integer.'
      : null);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  const {
    name, compartment, dosagePerIntake, safe_timeframeHours,
    startDate, endDate, scheduled_amount, inserted_amount, current_amount,
    frequencyType, intervalDays, intakeTimes,
  } = req.body;

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    const [existing] = await conn.execute(
      'SELECT id FROM medication WHERE id = ? AND is_active = 1 FOR UPDATE',
      [id]
    );
    if (existing.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: `Medication with ID ${id} does not exist.` });
    }

    if (await isCompartmentOccupied(conn, compartment, id)) {
      await conn.rollback();
      return res.status(409).json({
        error: `Compartment ${compartment} is already assigned to another active medication.`,
      });
    }

    // current_amount is optional; keep the stored value when it is omitted.
    await conn.execute(
      `UPDATE medication
       SET name = ?, compartment = ?, dosage_per_intake = ?, safe_timeframe = ?,
           start_date = ?, end_date = ?, scheduled_amount = ?, inserted_amount = ?,
           current_amount = COALESCE(?, current_amount)
       WHERE id = ?`,
      [name.trim(), compartment, dosagePerIntake, toSafeTimeframe(safe_timeframeHours),
        startDate, endDate ?? null, scheduled_amount, inserted_amount,
        current_amount ?? null, id]
    );

    // Replace the whole schedule with the one from the request.
    await conn.execute('DELETE FROM medication_schedule WHERE medication_id = ?', [id]);
    await insertSchedules(conn, id, frequencyType, intervalDays, intakeTimes);

    // Rebuild the future events: take the medication out of every upcoming event,
    // then add it back at the new times / dose / compartment. History is untouched.
    await removeFutureEvents(conn, id);
    await generateEvents(conn, {
      id,
      compartment,
      dosagePerIntake,
      startDate,
      endDate: endDate ?? null,
      schedules: schedulesFromBody(frequencyType, intervalDays, intakeTimes),
    });

    await conn.commit();

    res.json({ message: 'Medication updated successfully', medicationId: id });
  } catch (err) {
    console.error('PUT /medications failed:', err);
    if (conn) await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    if (conn) conn.release();
  }
});

// DELETE /api/medications?id=1
// Soft delete: a hard delete would cascade and erase the medication's intake history.
// The medication is removed from its future events only; past events keep it.
router.delete('/medications', async (req, res) => {
  const id = parseId(req.query.id);
  if (id == null) {
    return res.status(400).json({ error: 'id query parameter must be a positive integer.' });
  }

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    const [result] = await conn.execute(
      'UPDATE medication SET is_active = 0 WHERE id = ? AND is_active = 1',
      [id]
    );
    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: `Medication with ID ${id} does not exist.` });
    }

    await removeFutureEvents(conn, id);

    await conn.commit();
    res.json({ message: 'Medication successfully removed', medicationId: id });
  } catch (err) {
    console.error('DELETE /medications failed:', err);
    if (conn) await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    if (conn) conn.release();
  }
});

module.exports = router;
module.exports.extendEventHorizon = extendEventHorizon;
module.exports.generateEvents = generateEvents;
module.exports.removeFutureEvents = removeFutureEvents;
module.exports._internal = { localToUtcMs, toSqlDateTime, occursOn, addDays, daysBetween };