# MedAlert MQTT specification

Broker: EMQX Cloud. All payloads are JSON (UTF-8).

Every message the backend publishes carries `"deviceName": "Backend"`, so
subscribers can tell the server's messages from the pill box's.

## Compartment numbering

| Number | 1 | 2 | 3 | 4 | 5 | 6 |
| --- | --- | --- | --- | --- | --- | --- |
| Compartment | A | B | C | D | E | F |

Same numbering as `compartment` in `pills/intake`.

## pills/open

Opens one or more compartments on demand, e.g. so a user can refill them.
Sent when the app calls `POST /api/compartments/open`. Not used for scheduled
doses (those go through `pills/intake`).

| | |
| --- | --- |
| Direction | backend → pill box |
| QoS | 1 |
| Retained | no |

Payload:

| Field | Type | Description |
| --- | --- | --- |
| `deviceName` | string | Always `"Backend"` |
| `compartments` | array of integers | Compartments to open. 1–6, at least one, no duplicates, in the order the user requested |

Example:

```json
{"deviceName":"Backend","compartments":[1,3,5]}
```

## pills/close

Closes one or more compartments, e.g. after refilling. Sent when the app calls
`POST /api/compartments/close`.

| | |
| --- | --- |
| Direction | backend → pill box |
| QoS | 1 |
| Retained | no |

Payload: same as `pills/open`.

Example:

```json
{"deviceName":"Backend","compartments":[2,4]}
```

The backend validates the list before publishing, so the box only ever
receives 1–6 with no duplicates. The box should still ignore numbers outside
1–6, since QoS 1 also means a message can arrive twice.
# MQTT v2: what the code does now and a proposed redesign

Part 1 lists every MQTT topic and message in `ESP32/` and `Backend/` as the
code has them today (taken from the code, not from `mqtt-spec.md`, which is out
of date). Part 2 lists the problems. Part 3 proposes a new structure built
around one root per pill box.

---

## Part 1 — Inventory (current code)

### Connections

| Client | Client id | Session | Keepalive | Last Will |
| --- | --- | --- | --- | --- |
| Backend (`Backend/src/services/mqttService.js`) | `medalert_server_<random>` | clean | default | none |
| ESP32 (`ESP32/src/main.cpp` `startMqtt`) | `medalert-box-01` (`secrets.h`) | persistent | 30 s | `pills/system/status` `{"deviceName":"esp","online":false}` QoS 1, **not retained** |
| Demo tools (`ESP32/tools/*.py`) | various | — | — | — |

### Topics

| # | Topic | Publisher | Subscriber | QoS pub / sub | Retained | Payload |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `pills/intake` | Backend scheduler, `GET /test`, `demo_server.py`, `send_test_dose.py` | ESP32 | 1 / 1 | no | A |
| 2 | `pills/status` | ESP32 | Backend, demo tools | 1 / 1 | no | B1, B2 |
| 3 | `pills/status` | Backend scheduler (`missed`) | **nobody** (Backend drops its own) | 1 | no | B3 |
| 4 | `pills/schedule` | Backend (daily, startup, every reconnect) | **nobody** | 1 | no | C |
| 5 | `pills/open` | Backend `POST /api/compartments/open` | ESP32 | 1 / **0** | no | D |
| 6 | `pills/close` | Backend `POST /api/compartments/close` | ESP32 | 1 / **0** | no | D |
| 7 | `pills/system/status` | ESP32 on connect + Last Will | `send_test_dose.py` only | 1 | no | E1 |
| 8 | `pills/system/status` | ESP32 Failed button (problem / fixed) | **nobody** in the backend | 1 | **yes** | E2 |
| 9 | `pills/test/taken` | demo tools | ESP32 | 0 / 0 | no | anything (tools send `{"deviceName":"laptop"}`) |
| 10 | `pills/test/motion` | `demo_server.py` | ESP32 | 1 / 1 | no | plain text `"172 65 31 500 500 200"` |

### Payloads

**A — dose command** (`pills/intake`)
```json
{"deviceName":"Backend","eventid":101,"timestamp":"2026-11-10T08:00:00Z",
 "safeTimeframeMinutes":30,
 "actions":[{"compartment":1,"quantity":1},{"compartment":3,"quantity":2}]}
```
`timestamp` = scheduled time. Box rejects: non-numeric `eventid`, 0 or >6
actions, compartment outside 1–6, quantity outside 1–10.

**B1 — dose started** (box → `pills/status`)
```json
{"deviceName":"esp","eventid":101,"status":"started","timestamp":"2026-11-10T08:00:04Z"}
```

**B2 — dose summary** (box → `pills/status`)
```json
{"deviceName":"esp","eventid":101,"status":"partial","timestamp":"2026-11-10T08:30:00Z",
 "results":[{"compartment":1,"quantity":1,"status":"taken"},
            {"compartment":3,"quantity":2,"status":"failed","reason":"timeout"}]}
```
`status`: `taken` | `partial` | `failed`. `reason`: `timeout` | `late` | `power`.
`timestamp` = send time.

**B3 — missed** (backend → `pills/status`)
```json
{"deviceName":"Backend","eventid":101,"status":"missed"}
```

**C — schedule** (`pills/schedule`)
```json
{"deviceName":"Backend","generatedAt":"2026-11-10T00:05:00Z",
 "events":[{"eventid":101,"timestamp":"...","safeTimeframeMinutes":30,"actions":[...]}]}
```

**D — lid command** (`pills/open`, `pills/close`)
```json
{"deviceName":"Backend","compartments":[1,3,5]}
```

**E1 — online** (`pills/system/status`): `{"deviceName":"esp","online":true}` / `false` (LWT)

**E2 — fault** (`pills/system/status`, retained):
`{"deviceName":"esp","status":"problem","timestamp":"..."}` / `"status":"fixed"`

---

## Part 2 — Problems with the current design

**Structure**
1. **No device in the topic.** Every box would share `pills/intake`. A second box would get the first box's doses.
2. **Commands and reports share a topic** (`pills/status` both ways). This is why every message needs `deviceName` and the backend has to filter out its own messages.
3. **Two different message shapes on `pills/system/status`** (`online` vs `status: problem/fixed`), one retained and one not. Whoever reads it has to guess which kind it got.
4. **Test topics live next to production topics** (`pills/test/*`), so the broker can't block them with one rule.
5. **The verb is the topic** for `pills/open` / `pills/close`, while `pills/intake` is a noun. There is no consistent pattern.

**Messages**
6. **`timestamp` means two things**: the scheduled time in commands, the send time in reports.
7. **Mixed casing**: `eventid` vs `safeTimeframeMinutes`, `generatedAt`.
8. **`deviceName` is unchecked and redundant.** Anyone can write any name. The topic (and broker ACL) should say who sent it.
9. **The status vocabularies don't match**: the box sends `taken|partial|failed`, the backend accepts `upcoming|pending|started|taken|problem|missed`. So `partial`/`failed` are silently dropped (see mismatch 1 in `mqtt-spec.md`).
10. **"problem" means two different things**: a failed dose in the backend and a lid fault on the box.

**Delivery**
11. **Online status is not retained**, so a backend that restarts doesn't know whether the box is online.
12. **Lid commands: QoS 1 from the backend, QoS 0 on the box.** The backend's `200 OK` means "the broker got it", not "the lid moved". There is no acknowledgement.
13. **Schedule is re-published on every backend reconnect** and nobody reads it. A retained message would do the same thing with no extra code.
14. **Commands never expire.** A dose queued for an offline box is only stopped by the box's own deadline check; a lid command has no deadline at all.

**Docs**
15. `mqtt-spec.md` is behind the firmware. It says the box doesn't send `deviceName`, doesn't listen to open/close, and doesn't mention `power`, problem/fixed, or the retained flag.

---

## Part 3 — Proposed v2

### Topic root

```
medalert/<boxId>/...
```

with `<boxId>` = `pillbox1`, `pillbox2`, ...

Why `medalert/pillbox1/` and not just `pillbox1/`:
- The backend can subscribe to **all boxes** with one wildcard (`medalert/+/event/#`) and read the box id from the topic. With `pillbox1/` at the root, `+/event/#` would also match other apps on the same broker.
- One ACL rule covers each box. If `<boxId>` equals the box's **MQTT username**, EMQX can enforce `medalert/${username}/#`. A box can then only use its own topics, and one leaked box password can't fake another box.

Set the box's client id to the same value (`pillbox1`), replacing `medalert-box-01`.

### Topic tree

Each box gets 3 groups plus the schedule, so you can tell the direction from the topic:

| Topic / group | Direction | Meaning | Retained |
| --- | --- | --- | --- |
| `command/` | backend → box | Do something now | never |
| `event/` | box → backend | Something happened | never |
| `state/` | box → backend | Current state, latest value wins | **always** |
| `schedule` | backend → box | Upcoming doses, latest wins | **always** |

```
medalert/pillbox1/
├── command/
│   ├── dose            backend → box   QoS 1   start a scheduled dose        (was pills/intake)
│   ├── dose/cancel     backend → box   QoS 1   stop alarming, window over    (was pills/status "missed")
│   └── lids            backend → box   QoS 1   open/close compartments       (was pills/open + pills/close)
├── event/
│   └── status            box → backend   QoS 1   started / taken / missed   (was pills/status)
├── state/
│   ├── online          box (+ LWT)     QoS 1   retained true/false           (was pills/system/status)
│   └── fault           box             QoS 1   retained lid fault on/off     (was pills/system/status problem/fixed)
├── schedule            backend → box   QoS 1   retained next-24h doses       (was pills/schedule)
└── dev/                (test only, blocked by ACL in production)
    ├── taken           tools → box     QoS 0   remote Taken press            (was pills/test/taken)
    └── motion          tools → box     QoS 1   lid tuning                    (was pills/test/motion)
```

Subscriptions:
- **Box**: `medalert/pillbox1/command/#`, `medalert/pillbox1/schedule` (+ `dev/#` in test builds)
- **Backend**: `medalert/+/event/#`, `medalert/+/state/#`

Because each side only subscribes to the other side's groups, **neither side ever
gets its own messages back**. The backend's self-filter and `deviceName` can go.

### Dose status lifecycle

```
Schedule is set
      │
  upcoming ──(scheduled time reached)──► pending ──(confirm)──► started ──(confirm)──► taken
                                           │                      │
                                           └──(window expires)────┴──────────────────► missed
```

These are 5 of the 6 rows already in `intake_status`, so the database doesn't
need new statuses. `partial` and `failed` go away, and the `problem` row is no
longer used for doses (delete it, or leave it unused). A broken box is reported
on `state/fault` instead (see below).

| Status | Set by | How it reaches the backend |
| --- | --- | --- |
| `upcoming` | backend | schedule is created |
| `pending` | backend | `command/dose` was published successfully. The box sends nothing. |
| `started` | box | `event/status` on the first confirmation press (alarm off, first lid opens) |
| `taken` | box | `event/status` after the confirmation press for the last compartment |
| `missed` | box **or** backend | box: `event/status` when the window runs out, with `reason`. Backend: at `deadlineAt` + grace period, if no final status has arrived |

**Rules the backend enforces** (one `UPDATE … WHERE status_id IN (allowed)`):
- `pending` → `started` | `missed` (and `taken`, in case `started` was lost)
- `started` → `taken` | `missed`
- `taken` and `missed` are final: anything later for that `eventId` is logged and ignored.

That settles the race at the end of the window: both sides can only ever write
`missed`, and whichever is first wins. The second write changes nothing and
sends no second notification.

### Problem button: a box fault, not a dose status

A problem is about the **box**, not about a dose. The patient must still be
able to take the dose by hand and confirm it as `taken`. So the problem button
**never changes an event's status**. It only:

1. turns off the motors (manual mode), and
2. publishes `state/fault` `{"active":true,…}` (retained).

The fault stays active until someone holds the button for 3 s, which
publishes `{"active":false}`.

While the fault is active, the box keeps working by hand: it still rings, shows
which compartment and how many pills, and the confirmation button still
works. A dose running when the button is pressed carries on. Every dose goes
`pending → started → taken` (or `missed`) as normal. Current firmware already
works like this, so no firmware change is needed beyond the new topic.

**Backend / app:**
- stores the fault per box (`active`, `kind`, `since`)
- the mobile app shows a warning on the home screen while `active` is true
- one push notification ("Pill box needs attention") when the fault becomes active. None when it is re-published on reconnect with the same `since`.

### Message conventions

- **camelCase** for every field: `eventId`, not `eventid`.
- **No `deviceName`**: the topic says who sent it.
- **Time fields say what they mean**, all ISO 8601 UTC without milliseconds:
  - `sentAt`: when this message was sent (every message has it)
  - `scheduledAt`, `deadlineAt`: dose times
  - `at`: when an event happened, if it differs from `sentAt`

### Payloads

**`command/dose`**
```json
{
  "eventId": 101,
  "scheduledAt": "2026-11-10T08:00:00Z",
  "deadlineAt":  "2026-11-10T08:30:00Z",
  "actions": [
    { "compartment": 1, "quantity": 1 },
    { "compartment": 3, "quantity": 2 }
  ],
  "sentAt": "2026-11-10T08:00:00Z"
}
```
`deadlineAt` replaces `timestamp + safeTimeframeMinutes`: the backend already
does that calculation, so the box doesn't have to. It also doubles as the
command's expiry.

**`command/dose/cancel`**
```json
{ "eventId": 101, "reason": "missed", "sentAt": "2026-11-10T08:31:00Z" }
```
The box stops alarming if `eventId` is the dose in progress. Otherwise it ignores it.

**`command/lids`**
```json
{
  "action": "open",
  "compartments": [1, 3, 5]
}
```
`action`: `open` | `close`. One topic and one handler instead of two.

**`event/status`**: one topic, `status` tells which stage
```json
{ "eventId": 101, "status": "started", "sentAt": "2026-11-10T08:00:04Z" }
```
```json
{ "eventId": 101, "status": "taken", "sentAt": "2026-11-10T08:03:00Z" }
```
```json
{ "eventId": 101, "status": "missed", "reason": "timeout", "sentAt": "2026-11-10T08:30:00Z" }
```
- `status`: `started`, then exactly one final status: `taken` | `missed`
- `reason` (only with `missed`): `timeout` (window ran out while waiting) | `late`
  (command arrived after `deadlineAt`, no lid opened) | `power` (box was off when
  the window ran out) | `cancelled` (after `command/dose/cancel`)
- No per-compartment detail: a dose that was only partly taken ends as `missed`
  like any other.

**`state/online`** (retained). Also the Last Will, with `retain = true`
```json
{ "online": true, "sentAt": "..." }
```
```json
{ "online": false }
```
Optional extras on `online: true`: `firmware`, `ip`, `rssi`, to help with debugging.

**`state/fault`** (retained). Set by the problem button, cleared by holding it for 3 s.
```json
{ "active": true, "kind": "lidMotor", "since": "2026-11-10T07:12:00Z", "sentAt": "..." }
```
`kind` leaves room for faults the box finds by itself later (RTC lost, servo
stuck). `since` stays the same on re-publish, so the backend can tell a new
fault from a repeat.
```json
{ "active": false, "sentAt": "..." }
```
The box re-publishes it on every connect, so the retained value is always
correct (fixes the "fixed sent while offline is lost" shortcut in the
firmware).

**`schedule`** (retained)
```json
{
  "generatedAt": "2026-11-10T00:05:00Z",
  "events": [
    { "eventId": 101, "scheduledAt": "...", "deadlineAt": "...", "actions": [ ... ] }
  ]
}
```
Published whenever the schedule changes and once a day. No need to re-publish
on backend reconnect: the broker keeps the latest copy and delivers it when the
box subscribes.

### Old → new

| Old topic | Old field / value | New topic | New field / value |
| --- | --- | --- | --- |
| `pills/intake` | `eventid`, `timestamp`, `safeTimeframeMinutes` | `…/command/dose` | `eventId`, `scheduledAt`, `deadlineAt` |
| `pills/status` (box) | `status: failed` | `…/event/status` | `status: missed` + `reason` |
| `pills/status` (box) | `status: partial` | `…/event/status` | `status: missed` |
| `pills/status` (backend `intake_status`) | `problem` | — | not a dose status any more; see `state/fault` |
| `pills/status` (box) | `results[].status`, `results[].reason` | `…/event/status` | removed; only a top-level `reason` on `missed` |
| `pills/status` (box) | `timestamp` | `…/event/status` | `sentAt` |
| `pills/status` (backend) | `status: missed` | `…/command/dose/cancel` | `reason: missed` |
| `pills/open`, `pills/close` | topic = verb | `…/command/lids` | `action: open/close` |
| `pills/schedule` | not retained | `…/schedule` | retained |
| `pills/system/status` | `online` | `…/state/online` | retained, LWT retained |
| `pills/system/status` | `status: problem/fixed` | `…/state/fault` | `active: true/false` |
| `pills/test/taken`, `pills/test/motion` | — | `…/dev/taken`, `…/dev/motion` | unchanged payloads |
| every message | `deviceName` | — | removed |

### Backend changes this implies

- A `pillbox` table (id = `pillbox1`, linked to a patient) so an incoming topic can be mapped to a patient, and outgoing commands go to the right box.
- Parse `<boxId>` from the topic: `topic.split('/')[1]`.
- Store `state/online` and `state/fault` per box so `/health` (or a new `/api/pillbox/:id/status`) can show whether the box is online and whether it needs attention.
- Replace the free `status in STATUS` check in `handleStatusUpdate` with the transition rules above.
- Scheduler: mark `missed` at `deadlineAt` + grace (e.g. 2 min) instead of right at the deadline, so the box's own `missed` (with its `reason`) normally arrives first.
- Remove `problem` from `STATUS` / `NOTIFY_ON_STATUS` in `mqttService.js`. The push notification moves to `state/fault` (when it becomes active).
