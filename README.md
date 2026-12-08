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
| *Medication* is running low | A taken dose leaves `LOW_STOCK_DOSES` (default 3) doses' worth of pills or fewer |
| *Medication* is empty | A taken dose leaves fewer pills than one dose |

Each stock alert is sent once, on the dose that crosses the line. A refill moves
the count back above it, so the alerts are sent again the next time it runs low.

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

Test it with `POST /api/notifications/test` (with the `Authorization: Bearer <token>` header from login;
it sends to your own phone).

## Auth

Every `/api` route except register and login needs `Authorization: Bearer <token>`
(the token from `/api/auth/login/...`). The server will not start without `JWT_SECRET`
in `.env`; use a long random value, e.g. `openssl rand -hex 32`.

Login is limited per account (`src/utils/loginAttempts.js`): after 5 wrong passwords the
account is locked for 15 minutes and login answers `429` with an `error` message.
A correct password clears the count. The counts reset when the server restarts.

### Existing plain-text passwords (one-time)

Passwords used to be stored as typed. Login now uses bcrypt, so existing users cannot
log in until their passwords are hashed. Right when this code goes live, run once with the
production `DB_*` settings:

```bash
node scripts/hash-existing-passwords.js           # dry run: only counts
node scripts/hash-existing-passwords.js --apply   # hashes them (skips ones already hashed)
```
