# Backend


## Push notifications (FCM)

The server sends push notifications through the Firebase Admin SDK
(`src/services/notificationService.js`):

| Event | Trigger |
| --- | --- |
| Missed dose | Scheduler: the safe window expired without taken / failed |
| Dose taken | ESP32 reports `taken` on `pills/status` |
| Dose not taken | ESP32 reports `failed` on `pills/status` |

Medications are not linked to a user (one shared pill box), so every user with
a registered `fcm_token` receives the alerts. Tokens FCM reports as expired are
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
