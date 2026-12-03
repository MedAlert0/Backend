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
async function transition(eventId, fromNames, toName) {
  const ids = await getStatusIds();
  const [result] = await db.query(
    `UPDATE intake_event
     SET status_id = ?, status_updated_at = ?
     WHERE id = ? AND status_id IN (?)`,
    [ids[toName], toSqlDateTime(Date.now()), eventId, fromNames.map((n) => ids[n])]
  );
  return result.affectedRows > 0;
}

module.exports = { BOX_TRANSITIONS, getStatusIds, transition };
