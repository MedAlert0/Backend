// Intake event status ids and transitions, shared by the scheduler and the MQTT handler.
//
//   upcoming --> pending --> started --> taken
//                   |           |
//                   +-----------+------> missed
//
// See docs/mqtt-spec.md, "Dose status lifecycle".
const db = require('../config/db');
const { toSqlDateTime } = require('../utils/time');

const STATUS_NAMES = ['upcoming', 'pending', 'started', 'taken', 'missed'];

// Statuses the pill box may report on event/status, and the statuses an event
// must currently be in for the report to apply. Anything else is ignored.
const BOX_TRANSITIONS = {
  started: ['pending'],
  taken: ['pending', 'started'], // from pending in case `started` was lost
  missed: ['pending', 'started'],
};

// Looked up by name once, so the ids in the database don't matter.
let statusIds = null;
async function getStatusIds() {
  if (statusIds) return statusIds;
  const [rows] = await db.query('SELECT id, LOWER(name) AS name FROM intake_status');
  const ids = Object.fromEntries(rows.map((r) => [r.name, r.id]));
  for (const name of STATUS_NAMES) {
    if (ids[name] == null) throw new Error(`intake_status '${name}' is missing.`);
  }
  statusIds = ids;
  return statusIds;
}

// Moves an event to `toName` only if it is currently in one of `fromNames`.
// Returns true when the event changed. A repeated or out-of-order update changes
// nothing, so callers can safely send a notification only when this returns true.
// Pass `conn` to run it inside a transaction.
async function transition(eventId, fromNames, toName, conn = db) {
  const ids = await getStatusIds();
  const [result] = await conn.query(
    `UPDATE intake_event
     SET status_id = ?, status_updated_at = ?
     WHERE id = ? AND status_id IN (?)`,
    [ids[toName], toSqlDateTime(Date.now()), eventId, fromNames.map((n) => ids[n])]
  );
  return result.affectedRows > 0;
}

// A medication is low when this many doses or fewer are left.
const LOW_STOCK_DOSES = Number(process.env.LOW_STOCK_DOSES) || 3;

// 'empty' / 'low' when going from `before` to `after` pills crosses that line,
// otherwise null. Only the crossing counts, so each alert is sent once and a
// refill (which moves the count back above the line) re-arms it.
// Empty = not enough pills left for one dose.
//
// `firstDoseAfterFill`: the compartment was just filled (current_amount still
// equals inserted_amount). It then counts as starting above every line, so a
// compartment filled with only a few doses (e.g. 9 pills of a 3-pill dose) still
// gets its alert on the first dose instead of never.
function stockAlert(before, after, dosePerIntake, firstDoseAfterFill = false) {
  if (firstDoseAfterFill) before = Infinity;
  const emptyBelow = dosePerIntake;
  const lowAtOrBelow = dosePerIntake * LOW_STOCK_DOSES;
  if (before >= emptyBelow && after < emptyBelow) return 'empty';
  if (before > lowAtOrBelow && after <= lowAtOrBelow) return 'low';
  return null;
}

// Moves an event to `taken` and subtracts its pills from each medication's
// current_amount, in one transaction, so the pills are counted exactly once.
// current_amount never goes below 0.
// Returns null (and changes nothing) when the event was not in one of `fromNames`,
// otherwise the stock alerts it caused: [{ medicationId, name, left, alert }].
async function markTaken(eventId, fromNames) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    if (!(await transition(eventId, fromNames, 'taken', conn))) {
      await conn.rollback();
      return null;
    }

    const [pills] = await conn.query(
      `SELECT m.id, m.name, m.current_amount AS currentAmount,
              m.inserted_amount AS insertedAmount,
              m.dosage_per_intake AS dosePerIntake, iem.quantity
       FROM intake_event_medication iem
       JOIN medication m ON m.id = iem.medication_id
       WHERE iem.intake_event_id = ?
       FOR UPDATE`,
      [eventId]
    );
    await conn.query(
      `UPDATE medication m
       JOIN intake_event_medication iem ON iem.medication_id = m.id
       SET m.current_amount = GREATEST(CAST(m.current_amount AS SIGNED) - iem.quantity, 0)
       WHERE iem.intake_event_id = ?`,
      [eventId]
    );
    await conn.commit();

    const alerts = [];
    for (const p of pills) {
      if (p.currentAmount == null) continue;
      const left = Math.max(p.currentAmount - p.quantity, 0);
      console.log(`Medication ${p.id} (${p.name}): ${p.currentAmount} - ${p.quantity} = ${left} pills left.`);
      if (p.currentAmount < p.quantity) {
        console.warn(`Medication ${p.id} (${p.name}) had only ${p.currentAmount} pills for a dose of ${p.quantity}: the count is off.`);
      }
      const alert = stockAlert(p.currentAmount, left, p.dosePerIntake,
        p.currentAmount === p.insertedAmount);
      if (alert) alerts.push({ medicationId: p.id, name: p.name, left, alert });
    }
    return alerts;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { BOX_TRANSITIONS, getStatusIds, transition, markTaken, stockAlert };
