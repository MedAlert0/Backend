/**
 * Turns a medication's schedule rules into concrete dispense_event rows.
 * Medications due at the same date/time share one dispense_event (one cup),
 * each linked through dispense_event_medication.
 *
 * Only future, still-pending events are touched, so history is never rewritten.
 */

const PENDING_STATUS_ID = 1;
const DEFAULT_HORIZON_DAYS = 90; // how far ahead events are generated

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function diffDays(fromStr, toStr) {
  return Math.round((new Date(`${toStr}T00:00:00Z`) - new Date(`${fromStr}T00:00:00Z`)) / 86400000);
}

// "interval" with intervalDays = N means every N days, counted from the start date.
function isDueOn(schedule, startDate, date) {
  if (schedule.frequency === 'interval') {
    const every = Math.max(1, schedule.interval_days || 1);
    return diffDays(startDate, date) % every === 0;
  }
  return true; // daily
}

// Remove a medication from all future pending events and drop events left empty.
async function clearFutureEvents(conn, medicationId) {
  await conn.execute(
    `DELETE dem FROM dispense_event_medication dem
     JOIN dispense_event de ON de.id = dem.dispense_event_id
     WHERE dem.medication_id = ? AND de.status_id = ? AND de.scheduled_datetime > NOW()`,
    [medicationId, PENDING_STATUS_ID]
  );
  await conn.execute(
    `DELETE de FROM dispense_event de
     LEFT JOIN dispense_event_medication dem ON dem.dispense_event_id = de.id
     WHERE dem.id IS NULL AND de.status_id = ? AND de.scheduled_datetime > NOW()`,
    [PENDING_STATUS_ID]
  );
}

async function regenerateEvents(conn, medicationId, horizonDays = DEFAULT_HORIZON_DAYS) {
  await clearFutureEvents(conn, medicationId);

  const [[med]] = await conn.execute(
    `SELECT id, compartment, dosage_per_intake, is_active,
            DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date
     FROM medication WHERE id = ?`,
    [medicationId]
  );
  if (!med || !med.is_active) return;

  const [schedules] = await conn.execute(
    `SELECT TIME_FORMAT(ms.intake_time, '%H:%i:%s') AS intake_time, ft.name AS frequency, ms.interval_days
     FROM medication_schedule ms JOIN frequency_type ft ON ft.id = ms.frequency_type_id
     WHERE ms.medication_id = ?`,
    [medicationId]
  );
  if (!schedules.length) return;

  const [[{ now, today }]] = await conn.query(
    "SELECT DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS now, DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today"
  );

  const from = med.start_date > today ? med.start_date : today;
  const horizonEnd = addDays(today, horizonDays);
  const to = med.end_date && med.end_date < horizonEnd ? med.end_date : horizonEnd;

  for (let date = from; date <= to; date = addDays(date, 1)) {
    for (const schedule of schedules) {
      if (!isDueOn(schedule, med.start_date, date)) continue;
      const scheduledAt = `${date} ${schedule.intake_time}`;
      if (scheduledAt <= now) continue;

      const [[existing]] = await conn.execute(
        'SELECT id FROM dispense_event WHERE scheduled_datetime = ? AND status_id = ? LIMIT 1 FOR UPDATE',
        [scheduledAt, PENDING_STATUS_ID]
      );
      let eventId = existing && existing.id;
      if (!eventId) {
        const [ins] = await conn.execute(
          'INSERT INTO dispense_event (scheduled_datetime, status_id) VALUES (?, ?)',
          [scheduledAt, PENDING_STATUS_ID]
        );
        eventId = ins.insertId;
      }

      await conn.execute(
        `INSERT INTO dispense_event_medication (medication_id, dispense_event_id, quantity, compartment)
         VALUES (?, ?, ?, ?)`,
        [med.id, eventId, med.dosage_per_intake, med.compartment]
      );
    }
  }
}

module.exports = { regenerateEvents, clearFutureEvents };
