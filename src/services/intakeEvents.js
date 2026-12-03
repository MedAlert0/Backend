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

// Moves an event to `taken` and subtracts its pills from each medication's
// current_amount, in one transaction, so the pills are counted exactly once.
// current_amount never goes below 0. Returns false (and changes nothing) when the
// event was not in one of `fromNames`.
async function markTaken(eventId, fromNames) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    if (!(await transition(eventId, fromNames, 'taken', conn))) {
      await conn.rollback();
      return false;
    }

    const [pills] = await conn.query(
      `SELECT m.id, m.name, m.current_amount AS currentAmount, iem.quantity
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

    for (const p of pills) {
      if (p.currentAmount == null) continue;
      const left = Math.max(p.currentAmount - p.quantity, 0);
      console.log(`Medication ${p.id} (${p.name}): ${p.currentAmount} - ${p.quantity} = ${left} pills left.`);
      if (p.currentAmount < p.quantity) {
        console.warn(`Medication ${p.id} (${p.name}) had only ${p.currentAmount} pills for a dose of ${p.quantity}: the count is off.`);
      }
    }
    return true;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { BOX_TRANSITIONS, getStatusIds, transition, markTaken };
