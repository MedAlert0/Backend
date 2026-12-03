# Backend

MQTT topics and payloads: [docs/mqtt-spec.md](docs/mqtt-spec.md).

Database changes for the current MQTT spec: run
[docs/migrations/2026-12-03-mqtt-spec.sql](docs/migrations/2026-12-03-mqtt-spec.sql) once.

## Push notifications (FCM)

The server sends push notifications through the Firebase Admin SDK
(`src/services/notificationService.js`):

| Event | Trigger |
| --- | --- |
| Missed dose | The pill box reports `missed` on `event/status`, or the scheduler marks the dose missed 2 minutes after its deadline |
| Pill box needs attention | The pill box reports a new fault on `state/fault` |

Medications are not linked to a user (one shared pill box), so every user with
a registered `fcm_token` receives the alerts. A taken dose sends no
notification. Tokens FCM reports as expired are
removed automatically.

### Configuration

1. Firebase console → Project settings → Service accounts → *Generate new private key*.
2. Give the server the JSON in **one** of these ways:
   - `FIREBASE_SERVICE_ACCOUNT` env var: the JSON itself, or the JSON base64-encoded
     (easier to paste into Render: `base64 -w0 service-account.json`).
   - `GOOGLE_APPLICATION_CREDENTIALS`: path to the JSON file (e.g. a Render secret file).
3. Never commit the service account file.

Without credentials the server still runs; notifications are only logged and
`/health` reports `"notifications": "disabled"`.

Test it with `POST /api/notifications/test` (optional body `{ "userId": 1 }`).
