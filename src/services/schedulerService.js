// Scheduler: drives intake events through their lifecycle (docs/mqtt-spec.md).
//
//   upcoming --(scheduled time reached)--> pending   + command/dose to the pill box
//   pending / started --(deadline + grace)--> missed  + command/dose/cancel + notification
//
// pending -> started -> taken / missed reported by the pill box on event/status
// is handled in mqttService.
//
// Jobs:
//   - every minute: dispatch due events, expire overdue ones
//   - once a day:   extend the event horizon and push the upcoming schedule to the box
//   - on every MQTT (re)connect and schedule change: push the upcoming schedule to the box
const cron = require('node-cron');
const db = require('../config/db');
const mqttService = require('./mqttService');
const notificationService = require('./notificationService');
const { getStatusIds, transition } = require('./intakeEvents');
const { PATIENT_TIMEZONE, toSqlDateTime, toIsoSeconds } = require('../utils/time');

// Used when an event's medications have no (or a zero) safe_timeframe.
const DEFAULT_SAFE_TIMEFRAME_MINUTES = Number(process.env.DEFAULT_SAFE_TIMEFRAME_MINUTES) || 60;
// How far ahead the schedule pushed to the device reaches.
const SCHEDULE_PUSH_HOURS = Number(process.env.SCHEDULE_PUSH_HOURS) || 24;
// Daily maintenance time in the patient's timezone (cron syntax).
const DAILY_JOB_CRON = process.env.DAILY_JOB_CRON || '5 0 * * *';

const MINUTE_MS = 60 * 1000;
// The backend marks a dose missed this long after its deadline, so the box
// normally reports its own final status first.
const MISSED_GRACE_MS = 2 * MINUTE_MS;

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

// command/dose payload (without sentAt); also one entry of the schedule.
const toDosePayload = (event, actions) => ({
  eventId: event.id,
  scheduledAt: event.scheduledIso,
  deadlineAt: toIsoSeconds(event.expiresMs),
  actions,
});

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

// upcoming -> pending for every event whose time has come, and send command/dose.
// Events whose whole window passed while the server was down go straight to missed.
// Returns true when any event left `upcoming` (the schedule changed).
async function dispatchDueEvents() {
  const status = await getStatusIds();
  const nowMs = Date.now();
  const due = await findEvents([status.upcoming], { to: toSqlDateTime(nowMs) });
  if (due.length === 0) return false;

  const actionsByEvent = await findActions(due.map((e) => e.id));
  let changed = false;

  for (const event of due) {
    if (event.expiresMs <= nowMs) {
      if (await transition(event.id, ['upcoming'], 'missed')) {
        changed = true;
        // The box never received this dose, so there is nothing to cancel.
        await onMissed(event, { cancel: false });
      }
      continue;
    }

    if (!(await transition(event.id, ['upcoming'], 'pending'))) continue;

    try {
      await mqttService.publishDose(toDosePayload(event, actionsByEvent.get(event.id)));
      changed = true;
      console.log(`Intake event ${event.id} is now pending (command/dose sent).`);
    } catch (err) {
      // The box never got the command: put the event back so the next tick retries.
      console.error(`Problem to send command/dose for event ${event.id}:`, err.message);
      await transition(event.id, ['pending'], 'upcoming');
    }
  }
  return changed;
}

// pending / started -> missed once the deadline plus the grace period has passed
// without the box reporting a final status.
async function expireOverdueEvents() {
  const status = await getStatusIds();
  const nowMs = Date.now();
  const open = await findEvents([status.pending, status.started], { to: toSqlDateTime(nowMs) });

  for (const event of open) {
    if (event.expiresMs + MISSED_GRACE_MS > nowMs) continue;
    if (await transition(event.id, ['pending', 'started'], 'missed')) {
      await onMissed(event, { cancel: true });
    }
  }
}

// Called once per event the backend marks missed: tell the pill box (so it stops
// alarming) and push a "missed dose" alert to the phones.
async function onMissed(event, { cancel }) {
  console.warn(`Intake event ${event.id} scheduled at ${event.scheduledIso} was missed.`);
  if (cancel) {
    try {
      await mqttService.publishDoseCancel(event.id);
    } catch (err) {
      // The phones must still be alerted even if the broker is unreachable.
      console.error(`Problem to send command/dose/cancel for event ${event.id}:`, err.message);
    }
  }
  await notificationService.notifyIntakeStatus(event.id, 'missed');
}

// Sends the upcoming events of the next SCHEDULE_PUSH_HOURS to the box (retained),
// so it can show / prepare the next doses even while offline.
async function pushScheduleToDevice() {
  const status = await getStatusIds();
  const nowMs = Date.now();
  const events = await findEvents([status.upcoming], {
    from: toSqlDateTime(nowMs),
    to: toSqlDateTime(nowMs + SCHEDULE_PUSH_HOURS * 60 * MINUTE_MS),
  });
  const actionsByEvent = await findActions(events.map((e) => e.id));

  await mqttService.publishSchedule({
    generatedAt: toIsoSeconds(nowMs),
    events: events.map((e) => toDosePayload(e, actionsByEvent.get(e.id))),
  });
}

const logError = (label) => (err) => console.error(`${label} problem:`, err.message);

// Call after anything that changes the upcoming events (e.g. a medication edit).
// Never throws; if the broker is down, the schedule is pushed again on reconnect.
function scheduleChanged() {
  pushScheduleToDevice().catch(logError('Schedule push'));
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
    if (await dispatchDueEvents()) scheduleChanged();
    await expireOverdueEvents();
  } catch (err) {
    console.error('Scheduler tick problem:', err);
  } finally {
    tickRunning = false;
  }
}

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
  mqttService.client.on('connect', scheduleChanged);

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
  scheduleChanged,
  runDailyMaintenance,
};
