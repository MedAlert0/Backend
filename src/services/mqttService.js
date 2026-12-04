// MQTT link to the pill box. Topics and payloads: docs/mqtt-spec.md.
const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');
const notificationService = require('./notificationService');
const pillboxService = require('./pillboxService');
const { BOX_TRANSITIONS, transition, markTaken } = require('./intakeEvents');
const { toIsoSeconds } = require('../utils/time');

const caPath = path.join(__dirname, '../../emqxsl-ca.crt');
const ca = fs.existsSync(caPath) ? [fs.readFileSync(caPath)] : undefined;

// There is a single pill box.
const BOX_ID = 'pillbox1';
const PREFIX = `medalert/${BOX_ID}`;

const TOPICS = {
  dose: `${PREFIX}/command/dose`,
  doseCancel: `${PREFIX}/command/dose/cancel`,
  lids: `${PREFIX}/command/lids`,
  schedule: `${PREFIX}/schedule`,
  status: `${PREFIX}/event/status`,
  online: `${PREFIX}/state/online`,
  fault: `${PREFIX}/state/fault`,
};

const client = mqtt.connect(process.env.MQTT_BROKER_URL, {
  clientId: `medalert_server_${Math.random().toString(16).substring(2, 8)}`,
  username: process.env.MQTT_USERNAME,
  password: process.env.MQTT_PASSWORD,
  ca,
  clean: true,
  reconnectPeriod: 5000
});

const SUBSCRIPTIONS = {
  [`${PREFIX}/event/#`]: { qos: 1 },
  [`${PREFIX}/state/#`]: { qos: 1 },
};

// Subscribe on the initial connect AND on every automatic reconnect.
client.on('connect', () => {
  console.log('Connected to EMQX Cloud MQTT broker');
  client.subscribe(SUBSCRIPTIONS, (err) => {
    if (err) {
      console.error('Problem to subscribe to the pill box topics:', err);
    } else {
      console.log('Subscribed to topics:', Object.keys(SUBSCRIPTIONS).join(', '));
    }
  });
});

console.log('Connecting to MQTT URL:', process.env.MQTT_BROKER_URL);

client.on('error', (err) => {
  console.error('MQTT connection error:', err);
});

// ---------------------------------------------------------------------------
// Incoming (box -> backend)
// ---------------------------------------------------------------------------

// event/status: started / taken / missed for a dose.
async function handleStatusEvent(data) {
  const { eventId, status, reason } = data;
  if (!Number.isInteger(eventId)) {
    console.warn('event/status message without a valid eventId:', data);
    return;
  }
  const allowedFrom = BOX_TRANSITIONS[status];
  if (!allowedFrom) {
    console.warn(`event/status message with unknown status '${status}':`, data);
    return;
  }

  // Unknown events, repeats (QoS 1) and transitions that aren't allowed change nothing.
  // A taken dose also subtracts its pills from the medications' current_amount.
  let stockAlerts = [];
  let changed;
  if (status === 'taken') {
    stockAlerts = await markTaken(eventId, allowedFrom);
    changed = stockAlerts !== null;
  } else {
    changed = await transition(eventId, allowedFrom, status);
  }
  if (!changed) {
    console.warn(`event/status '${status}' ignored: intake_event ${eventId} not found or not in ${allowedFrom.join(' / ')}`);
    return;
  }
  console.log(`Intake event ${eventId} is now ${status}${reason ? ` (${reason})` : ''}.`);

  // The box usually reports missed before the scheduler's own check runs, so the
  // missed alert is sent by whichever side actually moved the event to missed.
  if (status === 'missed') {
    await notificationService.notifyIntakeStatus(eventId, 'missed');
  }

  for (const a of stockAlerts) {
    await notificationService.notifyLowStock(a);
  }
}

// state/online: true on every connect, false as the Last Will.
async function handleOnline(data) {
  if (typeof data.online !== 'boolean') {
    console.warn('state/online message without a boolean online:', data);
    return;
  }
  await pillboxService.setOnline(data.online);
  console.log(`Pill box is ${data.online ? 'online' : 'offline'}.`);
}

// state/fault: the box needs attention (active) or was fixed.
async function handleFault(data) {
  if (data.active === false) {
    await pillboxService.clearFault();
    console.log('Pill box fault cleared.');
    return;
  }
  const sinceMs = Date.parse(data.since);
  if (data.active !== true || Number.isNaN(sinceMs)) {
    console.warn('Invalid state/fault message:', data);
    return;
  }
  // A fault re-published with the same `since` (e.g. after a reconnect) is not new.
  if (await pillboxService.setFault(sinceMs)) {
    console.warn(`Pill box fault since ${data.since}.`);
    await notificationService.notifyBoxFault();
  }
}

const HANDLERS = {
  [TOPICS.status]: handleStatusEvent,
  [TOPICS.online]: handleOnline,
  [TOPICS.fault]: handleFault,
};

client.on('message', async (topic, payload) => {
  const handler = HANDLERS[topic];
  if (!handler) return;
  if (payload.length === 0) return; // a retained message being cleared

  let data;
  try {
    data = JSON.parse(payload.toString());
  } catch {
    console.warn(`Invalid JSON on ${topic}:`, payload.toString());
    return;
  }
  if (data == null || typeof data !== 'object') {
    console.warn(`Unexpected payload on ${topic}:`, data);
    return;
  }

  console.log(`Received ${topic}:`, data);
  try {
    await handler(data);
  } catch (err) {
    console.error(`Problem processing ${topic} message:`, err.message);
  }
});

// ---------------------------------------------------------------------------
// Outgoing (backend -> box)
// ---------------------------------------------------------------------------

// { eventId, scheduledAt, deadlineAt, actions }
function publishDose(dose) {
  return publishJson(TOPICS.dose, dose);
}

// The safe window is over: the box stops alarming if this dose is still running.
function publishDoseCancel(eventId) {
  return publishJson(TOPICS.doseCancel, { eventId, reason: 'missed' });
}

// { generatedAt, events }. Retained, so the box gets the latest copy when it subscribes.
function publishSchedule(schedule) {
  return publishJson(TOPICS.schedule, schedule, { retain: true });
}

// Opens or closes compartments on demand (e.g. for refilling): action is 'open' or 'close'.
// QoS 0: a lid command is only useful right now, so it is never queued or resent.
function publishLids(action, compartments) {
  if (action !== 'open' && action !== 'close') {
    return Promise.reject(new Error(`Unknown lid action '${action}'.`));
  }
  return publishJson(TOPICS.lids, { action, compartments }, { qos: 0 });
}

const isConnected = () => client.connected;

// Every message gets `sentAt`.
function publishJson(topic, payloadObject, { qos = 1, retain = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!client.connected) {
      return reject(new Error('MQTT client is not connected'));
    }

    const message = JSON.stringify({ ...payloadObject, sentAt: toIsoSeconds() });
    client.publish(topic, message, { qos, retain }, (err) => {
      if (err) return reject(err);
      console.log(`Published to ${topic}:`, message);
      resolve();
    });
  });
}

module.exports = {
  client,
  publishDose,
  publishDoseCancel,
  publishSchedule,
  publishLids,
  isConnected,
};
