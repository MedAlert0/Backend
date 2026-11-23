const express = require('express');
const db = require('../config/db');

const router = express.Router();

const FREQUENCY_TYPE_IDS = {
  daily: 1,
  interval: 2,
};

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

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
router.delete('/medications', async (req, res) => {
  const id = parseId(req.query.id);
  if (id == null) {
    return res.status(400).json({ error: 'id query parameter must be a positive integer.' });
  }

  try {
    const [result] = await db.execute(
      'UPDATE medication SET is_active = 0 WHERE id = ? AND is_active = 1',
      [id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: `Medication with ID ${id} does not exist.` });
    }
    res.json({ message: 'Medication successfully removed', medicationId: id });
  } catch (err) {
    console.error('DELETE /medications failed:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
