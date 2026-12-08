# MedAlert Backend

REST API and MQTT bridge for **MedAlert**, a smart pill box that reminds a patient
to take their medication, opens the right compartment, and alerts the caregiver's
phone when a dose is missed.

The backend:

- stores users, medications, schedules and dose history in **MySQL**;
- turns each medication schedule into individual **intake events** and drives them
  through their lifecycle (`upcoming → pending → started → taken / missed`);
- talks to the pill box over **MQTT** (EMQX Cloud, TLS): sends dose commands, lid
  commands and the upcoming schedule, and receives dose progress, online state and faults;
- serves the **REST API** used by the [MobileApp](https://github.com/MedAlert0/MobileApp);
- sends **push notifications** through Firebase Cloud Messaging (FCM).

Related repositories:
[ESP32 firmware](https://github.com/MedAlert0/ESP32) ·
[Mobile app](https://github.com/MedAlert0/MobileApp)

---

## Contents

- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Database](#database)
- [REST API](#rest-api)
- [MQTT](#mqtt)
- [Dose scheduling](#dose-scheduling)
- [Push notifications (FCM)](#push-notifications-fcm)
- [Authentication](#authentication)
- [Deployment](#deployment)
- [License](#license)

---

## Architecture

```
┌──────────────┐   HTTPS / JSON    ┌──────────────────┐   MQTT over TLS   ┌──────────────┐
│  Mobile app  │ ────────────────► │     Backend      │ ◄───────────────► │  EMQX Cloud  │
│ (Expo / RN)  │ ◄──────────────── │ Express + cron   │                   │    broker    │
└──────────────┘                   └──────────────────┘                   └──────┬───────┘
       ▲                                  │      │                               │
       │  push notification               │      │ SQL                           │ MQTT
       │                                  ▼      ▼                               ▼
┌──────────────┐                   ┌──────────┐ ┌──────────┐              ┌──────────────┐
│     FCM      │ ◄──────────────── │ Firebase │ │  MySQL   │              │ ESP32 pill   │
└──────────────┘                   │  Admin   │ └──────────┘              │     box      │
                                   └──────────┘                           └──────────────┘
```

The app never talks to the pill box directly: every command goes through the
backend, which validates it and publishes it on MQTT.

## Tech stack

| Concern | Library |
| --- | --- |
| HTTP server | [Express 4](https://expressjs.com/) |
| Database | MySQL via [`mysql2`](https://github.com/sidorares/node-mysql2) (promise pool) |
| Messaging | [`mqtt`](https://github.com/mqttjs/MQTT.js) v5 |
| Scheduled jobs | [`node-cron`](https://github.com/node-cron/node-cron) |
| Auth | [`jsonwebtoken`](https://github.com/auth0/node-jsonwebtoken) (HS256), [`bcrypt`](https://github.com/kelektiv/node.bcrypt.js) |
| Push notifications | [`firebase-admin`](https://firebase.google.com/docs/admin/setup) |

Requires **Node.js 18 or newer**.

## Project structure

```
Backend/
├── server.js                    # Entry point: Express app, routes, /health, starts the scheduler
├── src/
│   ├── config/db.js             # MySQL connection pool (UTC, optional TLS)
│   ├── controllers/             # REST routes
│   │   ├── auth.js              #   register, login, FCM token
│   │   ├── medicine.js          #   medications CRUD and refill
│   │   ├── schedule.js          #   intake events for a date range
│   │   ├── compartment.js       #   open / close lids
│   │   ├── pillbox.js           #   pill box online / fault state
│   │   └── notifications.js     #   test push notification
│   ├── middleware/auth.js       # Bearer-token check, sets req.userId
│   ├── services/
│   │   ├── mqttService.js       # MQTT connection, publishing, incoming box messages
│   │   ├── schedulerService.js  # Cron jobs: dispatch due doses, expire overdue ones
│   │   ├── intakeEvents.js      # Status transitions and stock bookkeeping
│   │   ├── pillboxService.js    # Pill box state (online, fault)
│   │   └── notificationService.js  # FCM push notifications
│   └── utils/                   # Compartment helpers, login lockout, time zone helpers
├── scripts/
│   └── hash-existing-passwords.js  # One-time migration of plain-text passwords to bcrypt
├── docs/
│   ├── api-documentation.yaml   # OpenAPI 3 spec of the REST API
│   ├── mqtt-spec.md             # MQTT topics and payloads (the contract with the firmware)
│   └── migrations/              # SQL changes to run on the database
└── emqxsl-ca.crt                # CA certificate of the EMQX Cloud broker
```

## Getting started

### Prerequisites

- Node.js 18+
- A MySQL 8 database with the MedAlert schema (see [Database](#database))
- An MQTT broker with TLS (the project uses EMQX Cloud)
- Optional: a Firebase project for push notifications

### Install and run

```bash
git clone https://github.com/MedAlert0/Backend.git
cd Backend
npm install
# create .env (see Configuration below)
node server.js
```

The server listens on `PORT` (default `3000`). Check that everything is
connected:

```bash
curl http://localhost:3000/health
```

```json
{
  "status": "ok",
  "database": "connected",
  "mqtt": "connected",
  "notifications": "enabled"
}
```

## Configuration

All settings come from environment variables, loaded from a `.env` file in the
project root (git-ignored, never commit it).

```dotenv
# --- Server ---
PORT=3000
JWT_SECRET=                 # required, long random value: openssl rand -hex 32

# --- Database ---
DB_HOST=localhost
DB_PORT=3306
DB_USER=
DB_PASSWORD=
DB_NAME=
DB_SSL=false                # true for a hosted database that requires TLS

# --- MQTT ---
MQTT_BROKER_URL=mqtts://<your-broker-host>:8883
MQTT_USERNAME=
MQTT_PASSWORD=

# --- Push notifications (optional, pick one) ---
FIREBASE_SERVICE_ACCOUNT=   # the service account JSON, raw or base64-encoded
# GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json
```

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `JWT_SECRET` | **yes** | – | Signs login tokens. The server refuses to start without it and warns if it is shorter than 32 characters. |
| `PORT` | no | `3000` | HTTP port. |
| `DB_HOST` / `DB_PORT` | no | `localhost` / `3306` | MySQL server. |
| `DB_USER` / `DB_PASSWORD` / `DB_NAME` | yes | – | MySQL credentials and database. |
| `DB_SSL` | no | `false` | `true` enables TLS 1.2+ with certificate verification. |
| `MQTT_BROKER_URL` | yes | – | e.g. `mqtts://host:8883`. |
| `MQTT_USERNAME` / `MQTT_PASSWORD` | yes | – | Broker login of the backend. |
| `FIREBASE_SERVICE_ACCOUNT` | no | – | Service account JSON (raw or base64). |
| `GOOGLE_APPLICATION_CREDENTIALS` | no | – | Path to the service account JSON file instead. |
| `PATIENT_TIMEZONE` | no | `Europe/Berlin` | Time zone schedules are written in. |
| `DEFAULT_SAFE_TIMEFRAME_MINUTES` | no | `60` | Dose window when a medication has no `safe_timeframe`. |
| `EVENT_HORIZON_DAYS` | no | `30` | How many days ahead intake events are generated. |
| `SCHEDULE_PUSH_HOURS` | no | `24` | How far ahead the schedule sent to the box reaches. |
| `DAILY_JOB_CRON` | no | `5 0 * * *` | Daily maintenance time (cron syntax, patient time zone). |
| `LOW_STOCK_DOSES` | no | `3` | "Running low" alert when this many doses' worth of pills or fewer remain. |

All times are stored and exchanged in **UTC**; the database connection is
forced to `+00:00`.

## Database

The backend uses MySQL. The main tables are:

| Table | Holds |
| --- | --- |
| `user` | Accounts (bcrypt password hash, FCM token) |
| `medication` | Medications: compartment, pills per dose, current stock, `safe_timeframe` |
| `medication_schedule` | When each medication is taken (start, end, repeat) |
| `intake_event` | One row per scheduled dose, with its status and time |
| `intake_event_medication` | Which medications (and how many pills) belong to a dose |
| `intake_status` | Status names: `upcoming`, `pending`, `started`, `taken`, `missed` |
| `pill_box` | Online and fault state of the pill box |

### Migrations

Run the files in [`docs/migrations/`](docs/migrations) once, in date order:

| File | What it does |
| --- | --- |
| [`2026-12-03-mqtt-spec.sql`](docs/migrations/2026-12-03-mqtt-spec.sql) | Removes the old `problem` dose status and adds the `pill_box` table for the current MQTT spec |

### Existing plain-text passwords (one-time)

Passwords used to be stored as typed. Login now uses bcrypt, so existing users
cannot log in until their passwords are hashed. Run once with the production
`DB_*` settings:

```bash
node scripts/hash-existing-passwords.js           # dry run: only counts
node scripts/hash-existing-passwords.js --apply   # hashes them (skips ones already hashed)
```

## REST API

The full specification is in [`docs/api-documentation.yaml`](docs/api-documentation.yaml)
(OpenAPI 3; open it in [Swagger Editor](https://editor.swagger.io/) to browse it).

All bodies are JSON. Every route except register and login needs
`Authorization: Bearer <token>`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Database, MQTT and notification status (no auth) |
| `POST` | `/api/auth/register` | Create an account |
| `POST` | `/api/auth/login/username` | Log in with username and password |
| `POST` | `/api/auth/login/email` | Log in with email and password |
| `PUT` | `/api/auth/fcm-token` | Register or remove this phone's FCM token |
| `GET` | `/api/medications` | List medications (or one, with `?id=`) |
| `POST` | `/api/medications` | Add a medication and its schedule |
| `PUT` | `/api/medications` | Update a medication and its schedule |
| `DELETE` | `/api/medications?id=` | Delete a medication |
| `POST` | `/api/medications/refill` | Add pills to a medication's stock |
| `GET` | `/api/schedule?from=&to=` | Intake events in a date range |
| `POST` | `/api/compartments/open` | Open lids, e.g. to refill (`{"compartments":[1,3]}`) |
| `POST` | `/api/compartments/close` | Close lids |
| `GET` | `/api/pillbox` | Pill box online and fault state |
| `POST` | `/api/notifications/test` | Send a test push to your own phone |

Example:

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/api/auth/login/email \
  -H "Content-Type: application/json" \
  -d '{"email":"me@example.com","password":"secret"}' | jq -r .token)

curl http://localhost:3000/api/pillbox -H "Authorization: Bearer $TOKEN"
```

## MQTT

The complete contract with the pill box is in
[**docs/mqtt-spec.md**](docs/mqtt-spec.md). In short, all topics of one box
live under `medalert/<boxId>/` (currently `medalert/pillbox1/`):

| Topic | Direction | QoS | Retained | Purpose |
| --- | --- | --- | --- | --- |
| `command/dose` | backend → box | 1 | no | Start a scheduled dose |
| `command/dose/cancel` | backend → box | 1 | no | Window is over, stop alarming |
| `command/lids` | backend → box | 0 | no | Open / close compartments |
| `event/status` | box → backend | 1 | no | Dose `started` / `taken` / `missed` |
| `state/online` | box (+ Last Will) | 1 | yes | Box online or not |
| `state/fault` | box → backend | 1 | yes | Box needs attention |
| `schedule` | backend → box | 1 | yes | Doses of the next 24 hours |

The backend connects with a clean session as `medalert_server_<random>` and
subscribes to `medalert/+/event/#` and `medalert/+/state/#`. The broker's CA
certificate is [`emqxsl-ca.crt`](emqxsl-ca.crt).

## Dose scheduling

`src/services/schedulerService.js` runs these jobs:

| When | What |
| --- | --- |
| Every minute | Events whose time has come go `upcoming → pending`, and `command/dose` is published. If publishing fails the event goes back to `upcoming` and is retried the next minute. |
| Every minute | Events still `pending` / `started` 2 minutes after their deadline become `missed`; the box gets `command/dose/cancel` and users get a notification. |
| Daily (`DAILY_JOB_CRON`) | Extends intake events to `EVENT_HORIZON_DAYS` ahead and re-publishes the schedule. |
| On MQTT (re)connect and on every schedule change | Publishes the retained `schedule` topic. |

A dose's deadline is its scheduled time plus the **smallest** `safe_timeframe` of
its medications, so no pill is ever dispensed past its own safe window.

```
upcoming ──(time reached)──► pending ──(first press)──► started ──(last press)──► taken
                                │                          │
                                └──────(window expires)────┴────────────────────► missed
```

## Push notifications (FCM)

The server sends push notifications through the Firebase Admin SDK
(`src/services/notificationService.js`):

| Event | Trigger |
| --- | --- |
| Missed dose | The pill box reports `missed` on `event/status`, or the scheduler marks the dose missed 2 minutes after its deadline |
| Pill box needs attention | The pill box reports a new fault on `state/fault` |
| *Medication* is running low | A taken dose leaves `LOW_STOCK_DOSES` (default 3) doses' worth of pills or fewer |
| *Medication* is empty | A taken dose leaves fewer pills than one dose |

- Each stock alert is sent once, on the dose that crosses the line. A refill moves
  the count back above it, so the alerts are sent again the next time it runs low.
- Medications are not linked to a user (one shared pill box), so every user with
  a registered `fcm_token` receives the alerts.
- A taken dose sends no notification.
- Tokens FCM reports as expired are removed automatically.
- Notifications use the Android channel `medication-alerts` (same id as the app).

### Setup

1. Firebase console → Project settings → Service accounts → *Generate new private key*.
2. Give the server the JSON in **one** of these ways:
   - `FIREBASE_SERVICE_ACCOUNT`: the JSON itself, or the JSON base64-encoded
     (easier to paste into a hosting dashboard: `base64 -w0 service-account.json`).
   - `GOOGLE_APPLICATION_CREDENTIALS`: path to the JSON file (e.g. a Render secret file).
3. Never commit the service account file.

Without credentials the server still runs; notifications are only logged and
`/health` reports `"notifications": "disabled"`.

Test it with `POST /api/notifications/test` (logged in; it sends to your own phone).

## Authentication

- Login returns a JWT (HS256, valid for **7 days**) that carries the user id.
  The algorithm is pinned when verifying, so a token signed any other way is rejected.
- Passwords are stored as **bcrypt** hashes.
- **Lockout:** after 5 wrong passwords an account is locked for 15 minutes and
  login answers `429` with an `error` message. A correct password clears the count.
  The counts are kept in memory (`src/utils/loginAttempts.js`) and reset when the
  server restarts.

## Deployment

The backend runs as a single Node process and is deployed on
[Render](https://render.com/):

1. Create a **Web Service** from this repository.
2. Build command: `npm install` · Start command: `node server.js`.
3. Add the environment variables from [Configuration](#configuration)
   (Render sets `PORT` itself). Put the Firebase service account in
   `FIREBASE_SERVICE_ACCOUNT` or as a secret file.
4. Point Render's health check at `/health`.

Run a single instance: the scheduler runs inside the web process, so two
instances would dispatch every dose twice.

## License

[MIT](LICENSE) © 2026 MedAlert0
