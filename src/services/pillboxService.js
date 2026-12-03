// State of the pill box (online, fault), reported on state/online and state/fault.
// There is a single pill box: its state is row id 1 of the pill_box table.
const db = require('../config/db');
const { toSqlDateTime } = require('../utils/time');

const ROW_ID = 1;

// Stores whether the box is connected. The time only changes when the value does,
// because the retained message is delivered again on every backend reconnect.
async function setOnline(online) {
  await db.query(
    `UPDATE pill_box
     SET online_updated_at = IF(online <=> ?, online_updated_at, ?),
         online = ?
     WHERE id = ?`,
    [online, toSqlDateTime(Date.now()), online, ROW_ID]
  );
}

// Stores an active fault. Returns true only when it is a new fault (different
// `since`), so a fault re-published after a reconnect never notifies twice.
async function setFault(sinceMs) {
  const since = toSqlDateTime(sinceMs);
  const [result] = await db.query(
    `UPDATE pill_box
     SET fault_active = 1, fault_since = ?
     WHERE id = ? AND NOT (fault_active = 1 AND fault_since <=> ?)`,
    [since, ROW_ID, since]
  );
  return result.affectedRows > 0;
}

async function clearFault() {
  await db.query(
    'UPDATE pill_box SET fault_active = 0, fault_since = NULL WHERE id = ?',
    [ROW_ID]
  );
}

async function getState() {
  const [rows] = await db.query(
    `SELECT online,
            DATE_FORMAT(online_updated_at, '%Y-%m-%dT%H:%i:%sZ') AS onlineUpdatedAt,
            fault_active AS faultActive,
            DATE_FORMAT(fault_since, '%Y-%m-%dT%H:%i:%sZ') AS faultSince
     FROM pill_box WHERE id = ?`,
    [ROW_ID]
  );
  if (rows.length === 0) throw new Error('pill_box row is missing.');
  const r = rows[0];
  return {
    online: r.online === 1,
    onlineUpdatedAt: r.onlineUpdatedAt,
    fault: r.faultActive === 1
      ? { active: true, since: r.faultSince }
      : { active: false },
  };
}

module.exports = { setOnline, setFault, clearFault, getState };
