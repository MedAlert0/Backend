const db = require('../config/db');
const { HttpError } = require('../middleware/errorHandler');
const { regenerateEvents, clearFutureEvents } = require('../services/scheduleGenerator');
const {
  isValidDate,
  isValidTime,
  requireString,
  requireInt,
  parseIdParam
} = require('../utils/validation');

const FREQUENCY_TYPES = ['daily', 'interval'];

// Converts hours (e.g. 2 or 1.5) to a MySQL TIME string ("02:00:00", "01:30:00").
function hoursToTime(hours) {
  const totalMinutes = Math.round(hours * 60);
  const h = String(Math.floor(totalMinutes / 60)).padStart(2, '0');
  const m = String(totalMinutes % 60).padStart(2, '0');
  return `${h}:${m}:00`;
}

// Validates and normalises the medication request body shared by POST and PUT.
function parseMedicationBody(body, { includeCurrentAmount }) {
  const name = requireString(body, 'name');
  const compartment = requireInt(body, 'compartment', { min: 1 });
  const dosagePerIntake = requireInt(body, 'dosagePerIntake', { min: 1 });

  let safeTimeframe = null;
  if (body.safe_timeframeHours !== undefined && body.safe_timeframeHours !== null) {
    const hours = body.safe_timeframeHours;
    if (typeof hours !== 'number' || hours < 0 || hours >= 24) {
      throw new HttpError(400, "Field 'safe_timeframeHours' must be a number between 0 and 24.");
    }
    safeTimeframe = hoursToTime(hours);
  }

  if (!isValidDate(body.startDate)) {
    throw new HttpError(400, "Field 'startDate' is required and must be in YYYY-MM-DD format.");
  }
  const startDate = body.startDate;
  let endDate = null;
  if (body.endDate !== undefined && body.endDate !== null) {
    if (!isValidDate(body.endDate)) throw new HttpError(400, "Field 'endDate' must be in YYYY-MM-DD format.");
    if (body.endDate < startDate) throw new HttpError(400, "Field 'endDate' cannot be before 'startDate'.");
    endDate = body.endDate;
  }

  const scheduledAmount = requireInt(body, 'scheduled_amount', { min: 0, optional: true });
  const insertedAmount = requireInt(body, 'inserted_amount', { min: 0, optional: true });
  let currentAmount = includeCurrentAmount
    ? requireInt(body, 'current_amount', { min: 0, optional: true })
    : null;
  // A freshly registered medication holds exactly what was inserted.
  if (currentAmount === null) currentAmount = insertedAmount;

  const frequencyType = body.frequencyType;
  if (!FREQUENCY_TYPES.includes(frequencyType)) {
    throw new HttpError(400, `Field 'frequencyType' must be one of: ${FREQUENCY_TYPES.join(', ')}.`);
  }
  let intervalDays = 0;
  if (frequencyType === 'interval') {
    intervalDays = requireInt(body, 'intervalDays', { min: 1 });
  }

  const intakeTimes = body.intakeTimes;
  if (!Array.isArray(intakeTimes) || intakeTimes.length === 0 || !intakeTimes.every(isValidTime)) {
    throw new HttpError(400, "Field 'intakeTimes' must be a non-empty array of HH:MM times.");
  }

  return {
    name,
    compartment,
    dosagePerIntake,
    safeTimeframe,
    startDate,
    endDate,
    scheduledAmount,
    insertedAmount,
    currentAmount,
    frequencyType,
    intervalDays,
    intakeTimes: [...new Set(intakeTimes)]
  };
}

async function assertCompartmentFree(conn, compartment, excludeId, message) {
  const [rows] = await conn.execute(
    'SELECT id FROM medication WHERE compartment = ? AND is_active = 1 AND id <> ? FOR UPDATE',
    [compartment, excludeId || 0]
  );
  if (rows.length) throw new HttpError(409, message);
}

async function replaceSchedules(conn, medicationId, med) {
  const [[freq]] = await conn.execute('SELECT id FROM frequency_type WHERE name = ?', [med.frequencyType]);
  if (!freq) throw new Error(`frequency_type '${med.frequencyType}' is missing from the database.`);

  await conn.execute('DELETE FROM medication_schedule WHERE medication_id = ?', [medicationId]);
  for (const time of med.intakeTimes) {
    await conn.execute(
      `INSERT INTO medication_schedule (medication_id, intake_time, frequency_type_id, interval_days)
       VALUES (?, ?, ?, ?)`,
      [medicationId, `${time}:00`, freq.id, med.intervalDays]
    );
  }
}

async function withTransaction(work) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// GET /api/medications
async function listMedications(req, res) {
  const [meds] = await db.query(
    `SELECT id, name, compartment, dosage_per_intake,
            TIME_TO_SEC(safe_timeframe) / 3600 AS safe_timeframe_hours,
            DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date,
            scheduled_count, inserted_count, current_count
     FROM medication WHERE is_active = 1 ORDER BY compartment`
  );

  const [schedules] = await db.query(
    `SELECT ms.medication_id, TIME_FORMAT(ms.intake_time, '%H:%i') AS time,
            ft.name AS frequency_type, ms.interval_days
     FROM medication_schedule ms
     JOIN frequency_type ft ON ft.id = ms.frequency_type_id
     JOIN medication m ON m.id = ms.medication_id AND m.is_active = 1
     ORDER BY ms.intake_time`
  );

  const medications = meds.map((m) => ({
    id: m.id,
    name: m.name,
    compartment: m.compartment,
    dosagePerIntake: m.dosage_per_intake,
    safe_timeframeHours: m.safe_timeframe_hours === null ? null : Number(m.safe_timeframe_hours),
    startDate: m.start_date,
    endDate: m.end_date,
    scheduled_amount: m.scheduled_count,
    inserted_amount: m.inserted_count,
    current_amount: m.current_count,
    schedules: schedules
      .filter((s) => s.medication_id === m.id)
      .map((s) => ({ time: s.time, frequencyType: s.frequency_type, intervalDays: s.interval_days || 0 }))
  }));

  res.json({ medications });
}

// POST /api/medications
async function createMedication(req, res) {
  const med = parseMedicationBody(req.body, { includeCurrentAmount: false });

  const medicationId = await withTransaction(async (conn) => {
    await assertCompartmentFree(
      conn,
      med.compartment,
      null,
      `Compartment ${med.compartment} is already assigned to an active medication.`
    );

    const [result] = await conn.execute(
      `INSERT INTO medication
         (name, compartment, dosage_per_intake, start_date, end_date,
          scheduled_count, inserted_count, current_count, safe_timeframe)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        med.name, med.compartment, med.dosagePerIntake, med.startDate, med.endDate,
        med.scheduledAmount, med.insertedAmount, med.currentAmount, med.safeTimeframe
      ]
    );

    await replaceSchedules(conn, result.insertId, med);
    await regenerateEvents(conn, result.insertId);
    return result.insertId;
  });

  res.status(201).json({ message: 'Medication registered', medicationId });
}

// PUT /api/medications?id=1
async function updateMedication(req, res) {
  const id = parseIdParam(req.query.id);
  const med = parseMedicationBody(req.body, { includeCurrentAmount: true });

  await withTransaction(async (conn) => {
    const [[existing]] = await conn.execute(
      'SELECT id FROM medication WHERE id = ? AND is_active = 1 FOR UPDATE',
      [id]
    );
    if (!existing) throw new HttpError(404, `Medication with ID ${id} does not exist.`);

    await assertCompartmentFree(
      conn,
      med.compartment,
      id,
      `Compartment ${med.compartment} is already assigned to another active medication.`
    );

    await conn.execute(
      `UPDATE medication SET
         name = ?, compartment = ?, dosage_per_intake = ?, start_date = ?, end_date = ?,
         scheduled_count = ?, inserted_count = ?, current_count = ?, safe_timeframe = ?
       WHERE id = ?`,
      [
        med.name, med.compartment, med.dosagePerIntake, med.startDate, med.endDate,
        med.scheduledAmount, med.insertedAmount, med.currentAmount, med.safeTimeframe, id
      ]
    );

    await replaceSchedules(conn, id, med);
    await regenerateEvents(conn, id);
  });

  res.json({ message: 'Medication updated successfully', medicationId: id });
}

// DELETE /api/medications?id=1
// Soft delete: keeps dose history intact, frees the compartment and drops future pending doses.
async function deleteMedication(req, res) {
  const id = parseIdParam(req.query.id);

  await withTransaction(async (conn) => {
    const [result] = await conn.execute(
      'UPDATE medication SET is_active = 0 WHERE id = ? AND is_active = 1',
      [id]
    );
    if (result.affectedRows === 0) throw new HttpError(404, `Medication with ID ${id} does not exist.`);
    await clearFutureEvents(conn, id);
  });

  res.json({ message: 'Medication successfully removed', medicationId: id });
}

module.exports = { listMedications, createMedication, updateMedication, deleteMedication };
