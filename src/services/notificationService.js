// Push notifications through Firebase Cloud Messaging (Firebase Admin SDK).
//
// Credentials (first one found wins):
//   FIREBASE_SERVICE_ACCOUNT        the service account JSON, raw or base64-encoded
//   GOOGLE_APPLICATION_CREDENTIALS  path to the service account JSON file
//                                   (e.g. a Render secret file)
// Without credentials the server still runs; notifications are only logged.
//
// The pill box is shared, so medications are not linked to a user: every user
// with a registered fcm_token receives the alerts.
const admin = require('firebase-admin');
const db = require('../config/db');

// Must match the channel the mobile app creates (src/notifications/channels.ts).
const ANDROID_CHANNEL_ID = 'medication-alerts';

// FCM error codes meaning the token will never work again.
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

let messaging = null;
let initialized = false;

function loadServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;
  const json = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  return JSON.parse(json);
}

function getMessaging() {
  if (initialized) return messaging;
  initialized = true;

  try {
    const serviceAccount = loadServiceAccount();
    if (serviceAccount) {
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      admin.initializeApp({ credential: admin.credential.applicationDefault() });
    } else {
      console.warn('Firebase credentials not set: push notifications are disabled.');
      return null;
    }
    messaging = admin.messaging();
    console.log('Firebase Admin SDK initialized.');
  } catch (err) {
    console.error('Problem to initialize Firebase Admin SDK:', err.message);
  }
  return messaging;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function getAllTokens() {
  const [rows] = await db.query(
    "SELECT DISTINCT fcm_token AS token FROM user WHERE fcm_token IS NOT NULL AND fcm_token <> ''"
  );
  return rows.map((r) => r.token);
}

async function getUserTokens(userId) {
  const [rows] = await db.execute(
    "SELECT fcm_token AS token FROM user WHERE id = ? AND fcm_token IS NOT NULL AND fcm_token <> ''",
    [userId]
  );
  return rows.map((r) => r.token);
}

// FCM data values must be strings.
const stringifyData = (data) =>
  Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)]));

// Sends one notification to the given tokens and removes tokens FCM reports as dead.
// Never throws: a failing notification must not break the scheduler or MQTT handling.
async function sendToTokens(tokens, { title, body, data = {} }) {
  const fcm = getMessaging();
  if (!fcm) {
    console.log(`[notification skipped, FCM disabled] ${title}: ${body}`);
    return { sent: 0, problem: 0 };
  }
  if (tokens.length === 0) {
    console.log(`[notification skipped, no registered devices] ${title}: ${body}`);
    return { sent: 0, problem: 0 };
  }

  try {
    const response = await fcm.sendEachForMulticast({
      tokens,
      notification: { title, body },
      data: stringifyData(data),
      android: {
        priority: 'high',
        notification: { channelId: ANDROID_CHANNEL_ID },
      },
    });

    const deadTokens = [];
    response.responses.forEach((r, i) => {
      if (r.success) return;
      console.warn(`FCM send problem for a device: ${r.error?.code} ${r.error?.message}`);
      if (DEAD_TOKEN_CODES.has(r.error?.code)) deadTokens.push(tokens[i]);
    });
    if (deadTokens.length > 0) {
      await db.query('UPDATE user SET fcm_token = NULL WHERE fcm_token IN (?)', [deadTokens]);
      console.log(`Removed ${deadTokens.length} expired FCM token(s).`);
    }

    console.log(`Notification "${title}" sent to ${response.successCount}/${tokens.length} device(s).`);
    return { sent: response.successCount, problem: response.failureCount };
  } catch (err) {
    console.error('Problem to send notification:', err.message);
    return { sent: 0, problem: tokens.length };
  }
}

async function sendToAll(message) {
  try {
    return await sendToTokens(await getAllTokens(), message);
  } catch (err) {
    console.error('Problem to load FCM tokens:', err.message);
    return { sent: 0, problem: 0 };
  }
}

async function sendToUser(userId, message) {
  return sendToTokens(await getUserTokens(userId), message);
}

// ---------------------------------------------------------------------------
// Intake event notifications
// ---------------------------------------------------------------------------

// "Metformin, Amoxicillin" for the medications of an intake event.
async function getMedicationNames(eventId) {
  try {
    const [rows] = await db.execute(
      `SELECT DISTINCT m.name
       FROM intake_event_medication iem
       JOIN medication m ON m.id = iem.medication_id
       WHERE iem.intake_event_id = ?
       ORDER BY m.name`,
      [eventId]
    );
    return rows.map((r) => r.name).join(', ');
  } catch (err) {
    console.error(`Problem to load medications of event ${eventId}:`, err.message);
    return '';
  }
}

const TEMPLATES = {
  missed: (meds) => ({
    title: 'Missed dose',
    body: meds ? `The dose of ${meds} was not taken in time.` : 'A scheduled dose was not taken in time.',
  }),
};

// Notifies every registered device that an intake event was missed.
async function notifyIntakeStatus(eventId, status) {
  const template = TEMPLATES[status];
  if (!template) return;
  const meds = await getMedicationNames(eventId);
  await sendToAll({
    ...template(meds),
    data: { type: `intake_${status}`, eventId, status },
  });
}

// ---------------------------------------------------------------------------
// Pill box notifications
// ---------------------------------------------------------------------------

// Sent once when the box reports a new fault (state/fault, active: true).
async function notifyBoxFault() {
  await sendToAll({
    title: 'Pill box needs attention',
    body: 'The pill box reported a problem. Its lids now have to be opened by hand.',
    data: { type: 'box_fault' },
  });
}

// Sent once when a medication gets low, and once more when it can't cover a dose.
// alert: { medicationId, name, left, alert: 'low' | 'empty' }
async function notifyLowStock({ medicationId, name, left, alert }) {
  const empty = alert === 'empty';
  await sendToAll({
    title: empty ? `${name} is empty` : `${name} is running low`,
    body: empty
      ? `Not enough ${name} left for the next dose (${left} pill${left === 1 ? '' : 's'}). Refill the compartment.`
      : `Only ${left} pill${left === 1 ? '' : 's'} of ${name} left. Refill the compartment soon.`,
    data: { type: `stock_${alert}`, medicationId, left },
  });
}

module.exports = {
  ANDROID_CHANNEL_ID,
  isEnabled: () => getMessaging() !== null,
  sendToAll,
  sendToUser,
  notifyIntakeStatus,
  notifyBoxFault,
  notifyLowStock,
};
