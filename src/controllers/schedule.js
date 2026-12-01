const express = require('express');
const db = require('../config/db');
const {
  PATIENT_TIMEZONE, localToUtcMs, toSqlDateTime, addDays, daysBetween,
  isValidDate, utcSqlToLocal,
} = require('../utils/time');

const router = express.Router();

const MAX_SCHEDULE_RANGE_DAYS = 366;

// GET /api/schedule?from=YYYY-MM-DD&to=YYYY-MM-DD
// Both dates are inclusive and in the patient's local time. Every date in the range
// is returned, with an empty doses array on days without events.
router.get('/schedule', async (req, res) => {
  const { from, to } = req.query;
  if (!isValidDate(from)) return res.status(400).json({ error: 'from must be a valid date in YYYY-MM-DD format.' });
  if (!isValidDate(to)) return res.status(400).json({ error: 'to must be a valid date in YYYY-MM-DD format.' });
  if (to < from) return res.status(400).json({ error: 'to cannot be before from.' });
  if (daysBetween(from, to) + 1 > MAX_SCHEDULE_RANGE_DAYS) {
    return res.status(400).json({ error: `The range cannot be longer than ${MAX_SCHEDULE_RANGE_DAYS} days.` });
  }

  // Local midnight of `from` up to (not including) local midnight after `to`, in UTC.
  const rangeStart = toSqlDateTime(localToUtcMs(from, '00:00', PATIENT_TIMEZONE));
  const rangeEnd = toSqlDateTime(localToUtcMs(addDays(to, 1), '00:00', PATIENT_TIMEZONE));

  try {
    // Inactive medications are included on purpose: their past events are history.
    const [rows] = await db.query(
      `SELECT e.id AS eventId,
              DATE_FORMAT(e.scheduled_datetime, '%Y-%m-%d %H:%i:%s') AS scheduledUtc,
              LOWER(s.name) AS status,
              DATE_FORMAT(e.status_updated_at, '%Y-%m-%dT%H:%i:%sZ') AS statusUpdatedAt,
              m.id AS medicationId, m.name AS medicationName,
              iem.compartment, iem.quantity
       FROM intake_event e
       JOIN intake_status s ON s.id = e.status_id
       JOIN intake_event_medication iem ON iem.intake_event_id = e.id
       JOIN medication m ON m.id = iem.medication_id
       WHERE e.scheduled_datetime >= ? AND e.scheduled_datetime < ?
       ORDER BY e.scheduled_datetime, iem.compartment`,
      [rangeStart, rangeEnd]
    );

    // One entry per date in the range, in order.
    const days = [];
    const dayByDate = new Map();
    for (let date = from; date <= to; date = addDays(date, 1)) {
      const day = { date, doses: [] };
      days.push(day);
      dayByDate.set(date, day);
    }

    // Rows are one per (event, medication); fold them into one dose per event.
    const doseByEventId = new Map();
    for (const row of rows) {
      let dose = doseByEventId.get(row.eventId);
      if (!dose) {
        const { date, time } = utcSqlToLocal(row.scheduledUtc);
        const day = dayByDate.get(date);
        if (!day) continue; // cannot happen with the range above, but be safe
        dose = {
          eventId: row.eventId,
          time,
          status: row.status,
          status_updated_at: row.statusUpdatedAt,
          pills: [],
        };
        doseByEventId.set(row.eventId, dose);
        day.doses.push(dose);
      }
      dose.pills.push({
        id: row.medicationId,
        name: row.medicationName,
        compartment: row.compartment,
        quantity: row.quantity,
      });
    }

    res.json({ days });
  } catch (err) {
    console.error('GET /schedule problem:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;