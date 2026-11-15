const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');
const db = require('../config/db');

const client = mqtt.connect(process.env.MQTT_BROKER_URL, {
  clientId: `medalert_server_${Math.random().toString(16).substring(2, 8)}`,
  username: process.env.MQTT_USERNAME,
  password: process.env.MQTT_PASSWORD,
  ca: [fs.readFileSync(path.join(__dirname, '../../emqxsl-ca.crt'))],
  clean: true,
  reconnectPeriod: 5000
});

// Connection diagnostics exposed via /health (no secrets), since the hosting
// environment (Nginx Unit on Hera) does not make console output easy to read.
const status = {
  broker: describeBroker(process.env.MQTT_BROKER_URL),
  usernameSet: Boolean(process.env.MQTT_USERNAME),
  passwordSet: Boolean(process.env.MQTT_PASSWORD),
  startedAt: new Date().toISOString(),
  connectAttempts: 1,
  lastConnectedAt: null,
  lastError: null,
  lastErrorAt: null
};

function describeBroker(url) {
  if (!url) return 'MQTT_BROKER_URL is not set';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}:${u.port || '(default)'}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return 'MQTT_BROKER_URL is not a valid URL';
  }
}

function recordError(err) {
  status.lastError = [err.code, err.message].filter(Boolean).join(': ');
  status.lastErrorAt = new Date().toISOString();
}

client.on('reconnect', () => { status.connectAttempts += 1; });
client.on('close', () => {
  if (!client.connected && !status.lastError) {
    recordError(new Error('Connection closed before CONNACK (blocked port, TLS or credentials?)'));
  }
});

// 1. Subscribe on initial connect AND every automatic reconnect
client.on('connect', () => {
  console.log('Connected to EMQX Cloud MQTT broker');
  status.lastConnectedAt = new Date().toISOString();
  status.lastError = null;

  client.subscribe('pills/status', { qos: 1 }, (err) => {
    if (err) {
      console.error('Failed to subscribe to pills/status:', err);
    } else {
      console.log('Subscribed to topic: pills/status');
    }
  });
});

console.log('Connecting to MQTT URL:', process.env.MQTT_BROKER_URL);

client.on('error', (err) => {
  console.error('MQTT connection error:', err);
  recordError(err);
});

// 2. Handle incoming messages from the Raspberry Pi
client.on('message', async (topic, payload) => {
  if (topic !== 'pills/status') return;

  try {
    // Expected JSON payload from Raspberry Pi, e.g.:
    // { "dispense_event_id": 12, "status": "dispensed" }
    const data = JSON.parse(payload.toString());
    console.log('Received pills/status:', data);

    await handleStatusUpdate(data);
  } catch (err) {
    console.error('Error processing pills/status message:', err.message);
  }
});

// 3. Log hardware status updates into MySQL
async function handleStatusUpdate(data) {
  const { dispense_event_id, status } = data;
  if (!dispense_event_id) return;

  // Map status string to your seeded dispense_status IDs:
  // 1 = pending, 2 = dispensed, 3 = missed, 4 = failed
  const statusMap = {
    dispensed: 2,
    failed: 4
  };

  const statusId = statusMap[status];
  if (!statusId) {
    console.warn(`Unknown status received: ${status}`);
    return;
  }

  await db.execute(
    `UPDATE dispense_event
     SET status_id = ?, dispensed_at = IF(? = 2, NOW(), dispensed_at)
     WHERE id = ?`,
    [statusId, statusId, dispense_event_id]
  );

  // TODO: Trigger Firebase Admin SDK push notification here on 'dispensed' or 'failed'
}

// 4. Publish helpers for your REST API routes and Cron Scheduler
function publishSchedule(schedulePayload) {
  return publishJson('pills/schedule', schedulePayload);
}

function publishDispense(dispensePayload) {
  return publishJson('pills/dispense', dispensePayload);
}

function publishJson(topic, payloadObject) {
  return new Promise((resolve, reject) => {
    if (!client.connected) {
      return reject(new Error('MQTT client is not connected'));
    }

    const message = JSON.stringify(payloadObject);
    client.publish(topic, message, { qos: 1 }, (err) => {
      if (err) return reject(err);
      console.log(`Published to ${topic}:`, message);
      resolve();
    });
  });
}

module.exports = {
  client,
  status,
  publishSchedule,
  publishDispense
};