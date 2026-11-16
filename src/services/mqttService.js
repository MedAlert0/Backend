const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');
const db = require('../config/db');

// Use a custom CA file if one is present; otherwise fall back to Node's
// built-in CA store, which already trusts EMQX Cloud's certificate.
const caPath = path.join(__dirname, '../../emqxsl-ca.crt');
const ca = fs.existsSync(caPath) ? [fs.readFileSync(caPath)] : undefined;

const client = mqtt.connect(process.env.MQTT_BROKER_URL, {
  clientId: `medalert_server_${Math.random().toString(16).substring(2, 8)}`,
  username: process.env.MQTT_USERNAME,
  password: process.env.MQTT_PASSWORD,
  ca,
  clean: true,
  reconnectPeriod: 5000
});

// 1. Subscribe on initial connect AND every automatic reconnect
client.on('connect', () => {
  console.log('Connected to EMQX Cloud MQTT broker');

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
  publishSchedule,
  publishDispense
};