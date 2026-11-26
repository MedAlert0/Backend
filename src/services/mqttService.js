const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');
const db = require('../config/db');
const notificationService = require('./notificationService');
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

// 2. Handle incoming messages from the ESP32
client.on('message', async (topic, payload) => {
  if (topic !== 'pills/status') return;

  try {
    const data = JSON.parse(payload.toString());
    console.log('Received pills/status:', data);

    await handleStatusUpdate(data);
  } catch (err) {
    console.error('Error processing pills/status message:', err.message);
  }
});

const STATUS = {
  upcoming: 1,
  pending: 2,
  started: 3,
  taken: 4,  
  failed: 5,
  missed: 6 
};

// Statuses the phone gets a push notification for when the device reports them.
const NOTIFY_ON_STATUS = new Set(['taken', 'failed']);

async function handleStatusUpdate(data) {
    const { eventid, status } = data;
    if (!eventid) {
        console.warn('pills/status message missing eventid:', data);
        return;
    }
    if (!(status in STATUS)) {
        console.warn(`pills/status message with unknown status '${status}':`, data);
        return;
    }

  // "status_id <> ?" makes a redelivered (QoS 1) message a no-op, so it never
  // triggers a second notification.
  const [result] = await db.execute(
    `UPDATE intake_event
     SET status_id = ?, status_updated_at = NOW()
     WHERE id = ? AND status_id <> ?`,
    [STATUS[status], eventid, STATUS[status]]
  );

  if (result.affectedRows === 0) {
    console.warn(`intake_event ${eventid} not found or already '${status}'`);
    return;
  }

  if (NOTIFY_ON_STATUS.has(status)) {
    await notificationService.notifyIntakeStatus(eventid, status);
  }
}

function publishIntake(intakePayload) {
  return publishJson('pills/intake', intakePayload);
}

function publishSchedule(schedulePayload) {
  return publishJson('pills/schedule', schedulePayload);
}

let testEventId = 1000;

function sendTestMessage() {
  const sample = {
    eventid: testEventId++,
    timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    safeTimeframeMinutes: 30,
    actions: [
    { compartment: 1, quantity: 1 },
      { compartment: 2, quantity: 2 },
      { compartment: 3, quantity: 1 },
      { compartment: 4, quantity: 2 }
    ]
  };
  return publishIntake(sample);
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
  publishIntake,
  publishSchedule,
  sendTestMessage
};