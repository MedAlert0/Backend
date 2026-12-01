// Scheduler: drives intake events through their lifecycle.
//
//   upcoming --(scheduled time reached)--> pending   + dispense command to the ESP32
//   pending / started --(safe window expires)--> missed  + missed notification
//
// pending -> started -> taken / problem is reported by the ESP32 over pills/status
// and handled in mqttService.
//
// Jobs:
//   - every minute: dispatch due events, expire overdue ones
//   - once a day:   extend the event horizon and push the upcoming schedule to the device
//   - on every MQTT (re)connect: push the upcoming schedule to the device
const cron = require('node-cron');
const db = require('../config/db');
const mqttService = require('./mqttService');
const notificationService = require('./notificationService');
const { PATIENT_TIMEZONE, toSqlDateTime } = require('../utils/time');

// Used when an event's medications have no (or a zero) safe_timeframe.
const DEFAULT_SAFE_TIMEFRAME_MINUTES = Number(process.env.DEFAULT_SAFE_TIMEFRAME_MINUTES) || 60;
// How far ahead the schedule pushed to the device reaches.
const SCHEDULE_PUSH_HOURS = Number(process.env.SCHEDULE_PUSH_HOURS) || 24;
// Daily maintenance time in the patient's timezone (cron syntax).
const DAILY_JOB_CRON = process.env.DAILY_JOB_CRON || '5 0 * * *';

const MINUTE_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// Status ids (looked up by name once, like the medication controller does)
// ---------------------------------------------------------------------------

let statusIds = null;
async function getStatusIds() {
  if (statusIds) return statusIds;
  const [rows] = await db.query('SELECT id, LOWER(name) AS name FROM intake_status');
  const ids = Object.fromEntries(rows.map((r) => [r.name, r.id]));
  for (const name of ['upcoming', 'pending', 'started', 'missed']) {
    if (ids[name] == null) throw new Error(`intake_status '${name}' is missing.`);
  }
  statusIds = ids;
  return statusIds;
}

// ---------------------------------------------------------------------------
// Event queries
// ---------------------------------------------------------------------------

// Events in the given statuses, with their safe window in minutes. The window of a
// shared event is the strictest (smallest) one of its medications, so no pill is
// ever dispensed past its own safe timeframe.
async function findEvents(statusIdList, { from, to }) {
  const conditions = ['e.status_id IN (?)'];
  const params = [statusIdList];
  if (from) { conditions.push('e.scheduled_datetime >= ?'); params.push(from); }
  if (to) { conditions.push('e.scheduled_datetime <= ?'); params.push(to); }

  const [rows] = await db.query(
    `SELECT e.id,
            e.status_id AS statusId,
            DATE_FORMAT(e.scheduled_datetime, '%Y-%m-%dT%H:%i:%sZ') AS scheduledIso,
            MIN(NULLIF(TIME_TO_SEC(m.safe_timeframe), 0)) AS windowSeconds
     FROM intake_event e
     JOIN intake_event_medication iem ON iem.intake_event_id = e.id
     JOIN medication m ON m.id = iem.medication_id
     WHERE ${conditions.join(' AND ')}
     GROUP BY e.id, e.status_id, e.scheduled_datetime
     ORDER BY e.scheduled_datetime`,
    params
  );

  return rows.map((r) => {
    const scheduledMs = Date.parse(r.scheduledIso);
    const windowMinutes = r.windowSeconds
      ? Math.round(Number(r.windowSeconds) / 60)
      : DEFAULT_SAFE_TIMEFRAME_MINUTES;
    return {
      id: r.id,
      statusId: r.statusId,
      scheduledIso: r.scheduledIso,
      scheduledMs,
      windowMinutes,
      expiresMs: scheduledMs + windowMinutes * MINUTE_MS,
    };
  });
}

// Compartment / quantity pairs per event id.
async function findActions(eventIds) {
  const actionsByEvent = new Map(eventIds.map((id) => [id, []]));
  if (eventIds.length === 0) return actionsByEvent;

  const [rows] = await db.query(
    `SELECT intake_event_id AS eventId, compartment, quantity
     FROM intake_event_medication
     WHERE intake_event_id IN (?)
     ORDER BY compartment`,
    [eventIds]
  );
  for (const r of rows) {
    actionsByEvent.get(r.eventId).push({ compartment: r.compartment, quantity: r.quantity });
  }
  return actionsByEvent;
}

// Moves an event to a new status only if it is still in one of the expected ones,
// so a status reported by the device in the meantime is never overwritten.
async function transition(eventId, fromStatusIds, toStatusId) {
  const [result] = await db.query(
    `UPDATE intake_event
     SET status_id = ?, status_updated_at = ?
     WHERE id = ? AND status_id IN (?)`,
    [toStatusId, toSqlDateTime(Date.now()), eventId, fromStatusIds]
  );
  return result.affectedRows > 0;
}

// Same shape as the pills/intake payload the ESP32 already understands.
const toDevicePayload = (event, actions) => ({
  eventid: event.id,
  timestamp: event.scheduledIso,
  safeTimeframeMinutes: event.windowMinutes,
  actions,
});

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

// upcoming -> pending for every event whose time has come, and send the dispense
// command. Events whose whole window passed while the server was down go straight
// to missed.
async function dispatchDueEvents() {
  const status = await getStatusIds();
  const nowMs = Date.now();
  const due = await findEvents([status.upcoming], { to: toSqlDateTime(nowMs) });
  if (due.length === 0) return;

  const actionsByEvent = await findActions(due.map((e) => e.id));

  for (const event of due) {
    if (event.expiresMs <= nowMs) {
      if (await transition(event.id, [status.upcoming], status.missed)) {
        await onMissed(event);
      }
      continue;
    }

    if (!(await transition(event.id, [status.upcoming], status.pending))) continue;

    try {
      await mqttService.publishIntake(toDevicePayload(event, actionsByEvent.get(event.id)));
      console.log(`Intake event ${event.id} is now pending (dispense command sent).`);
    } catch (err) {
      // The device never got the command: put the event back so the next tick retries.
      console.error(`Problem to send dispense command for event ${event.id}:`, err.message);
      await transition(event.id, [status.pending], status.upcoming);
    }
  }
}

// pending / started -> missed once the safe window has passed without the
// device reporting taken or problem.
async function expireOverdueEvents() {
  const status = await getStatusIds();
  const nowMs = Date.now();
  const open = await findEvents([status.pending, status.started], { to: toSqlDateTime(nowMs) });

  for (const event of open) {
    if (event.expiresMs > nowMs) continue;
    if (await transition(event.id, [status.pending, status.started], status.missed)) {
      await onMissed(event);
    }
  }
}

// Called once per event that becomes missed: tell the pill box (so it stops
// alarming) and push a "missed dose" alert to the phones.
async function onMissed(event) {
  console.warn(`Intake event ${event.id} scheduled at ${event.scheduledIso} was missed.`);
  try {
    await mqttService.publishStatus({ eventid: event.id, status: 'missed' });
  } catch (err) {
    // The phones must still be alerted even if the broker is unreachable.
    console.error(`Problem to send missed status for event ${event.id}:`, err.message);
  }
  await notificationService.notifyIntakeStatus(event.id, 'missed');
}

// Sends the upcoming events of the next SCHEDULE_PUSH_HOURS to the device, so it
// can show / prepare the next doses even while offline.
async function pushScheduleToDevice() {
  const status = await getStatusIds();
  const nowMs = Date.now();
  const events = await findEvents([status.upcoming], {
    from: toSqlDateTime(nowMs),
    to: toSqlDateTime(nowMs + SCHEDULE_PUSH_HOURS * 60 * MINUTE_MS),
  });
  const actionsByEvent = await findActions(events.map((e) => e.id));

  await mqttService.publishSchedule({
    generatedAt: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    events: events.map((e) => toDevicePayload(e, actionsByEvent.get(e.id))),
  });
}

async function runDailyMaintenance() {
  // Required lazily: the controller module also builds an Express router.
  const { extendEventHorizon } = require('../controllers/medicine');
  const created = await extendEventHorizon();
  console.log(`Event horizon extended (${created} events touched).`);
  await pushScheduleToDevice();
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let tickRunning = false;
async function tick() {
  if (tickRunning) return; // a slow DB must not cause overlapping runs
  tickRunning = true;
  try {
    await dispatchDueEvents();
    await expireOverdueEvents();
  } catch (err) {
    console.error('Scheduler tick problem:', err);
  } finally {
    tickRunning = false;
  }
}

const logError = (label) => (err) => console.error(`${label} problem:`, err.message);

let tasks = [];
function start() {
  if (tasks.length > 0) return;

  tasks = [
    cron.schedule('* * * * *', tick),
    cron.schedule(DAILY_JOB_CRON, () => runDailyMaintenance().catch(logError('Daily maintenance')), {
      timezone: PATIENT_TIMEZONE,
    }),
  ];

  // Re-send the schedule whenever the broker connection comes (back) up.
  mqttService.client.on('connect', () => pushScheduleToDevice().catch(logError('Schedule push')));

  // Catch up right away instead of waiting for the first cron firing.
  runDailyMaintenance().catch(logError('Initial maintenance'));
  tick();

  console.log(`Scheduler started (timezone ${PATIENT_TIMEZONE}).`);
}

function stop() {
  tasks.forEach((t) => t.stop());
  tasks = [];
}

module.exports = {
  start,
  stop,
  tick,
  pushScheduleToDevice,
  runDailyMaintenance,
};
