const db = require('../config/db');
const { HttpError } = require('../middleware/errorHandler');
const { isValidDate } = require('../utils/validation');

const MAX_RANGE_DAYS = 366;

// GET /api/schedule?from=YYYY-MM-DD&to=YYYY-MM-DD
async function getSchedule(req, res) {
  const { from, to } = req.query;
  if (!isValidDate(from) || !isValidDate(to)) {
    throw new HttpError(400, "Query parameters 'from' and 'to' are required in YYYY-MM-DD format.");
  }
  if (to < from) throw new HttpError(400, "'to' cannot be before 'from'.");
  const rangeDays = (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000;
  if (rangeDays > MAX_RANGE_DAYS) {
    throw new HttpError(400, `Date range cannot exceed ${MAX_RANGE_DAYS} days.`);
  }

  const [rows] = await db.execute(
    `SELECT de.id AS event_id,
            DATE_FORMAT(de.scheduled_datetime, '%Y-%m-%d') AS date,
            DATE_FORMAT(de.scheduled_datetime, '%H:%i') AS time,
            ds.name AS status,
            DATE_FORMAT(de.resolved_at, '%Y-%m-%dT%H:%i:%s') AS resolved_at,
            m.id AS medication_id, m.name AS medication_name,
            COALESCE(dem.compartment, m.compartment) AS compartment,
            dem.quantity
     FROM dispense_event de
     JOIN dispense_status ds ON ds.id = de.status_id
     JOIN dispense_event_medication dem ON dem.dispense_event_id = de.id
     JOIN medication m ON m.id = dem.medication_id
     WHERE de.scheduled_datetime >= ? AND de.scheduled_datetime < DATE_ADD(?, INTERVAL 1 DAY)
     ORDER BY de.scheduled_datetime, de.id, compartment`,
    [from, to]
  );

  // Group rows: day -> dose (event) -> pills
  const days = [];
  const dayIndex = new Map();
  const doseIndex = new Map();

  for (const row of rows) {
    let day = dayIndex.get(row.date);
    if (!day) {
      day = { date: row.date, doses: [] };
      dayIndex.set(row.date, day);
      days.push(day);
    }

    let dose = doseIndex.get(row.event_id);
    if (!dose) {
      dose = {
        eventId: row.event_id,
        time: row.time,
        status: row.status,
        resolvedAt: row.resolved_at,
        pills: []
      };
      doseIndex.set(row.event_id, dose);
      day.doses.push(dose);
    }

    dose.pills.push({
      id: row.medication_id,
      name: row.medication_name,
      compartment: row.compartment,
      quantity: row.quantity
    });
  }

  res.json({ days });
}

module.exports = { getSchedule };
