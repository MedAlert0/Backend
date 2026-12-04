# MedAlert MQTT specification

How the backend and the pill boxes talk over MQTT.

- **Broker:** EMQX Cloud, TLS (port 8883).
- **Payloads:** JSON, UTF-8.

## Topics at a glance

All topics for one box live under `medalert/<boxId>/`, e.g. `medalert/pillbox1/`.

```
medalert/pillbox1/
├── command/
│   ├── dose            backend → box   QoS 1   start a scheduled dose
│   ├── dose/cancel     backend → box   QoS 1   window is over, stop alarming
│   └── lids            backend → box   QoS 0   open / close compartments
├── event/
│   └── status          box → backend   QoS 1   started / taken / missed
├── state/
│   ├── online          box (+ LWT)     QoS 1   retained, box online or not
│   └── fault           box             QoS 1   retained, box needs attention
├── schedule            backend → box   QoS 1   retained, next 24 h of doses
└── dev/                                        test only, blocked in production
    ├── taken           tools → box     QoS 0   remote confirmation press
    └── motion          tools → box     QoS 1   lid motion tuning
```

| Topic / group | Direction | Meaning | Retained |
| --- | --- | --- | --- |
| `command/` | backend → box | Do something now | never |
| `event/` | box → backend | Something happened | never |
| `state/` | box → backend | Current state, latest value wins | always |
| `schedule` | backend → box | Upcoming doses, latest value wins | always |
| `dev/` | test tools → box | Testing only | never |

## Conventions

- **Box id:** `pillbox1`, `pillbox2`, … The box uses its id as its MQTT
  username and client id. The broker ACL limits each box to
  `medalert/${username}/#`, so a box can only use its own topics.
- **No sender field:** the topic says who sent a message. Each side only
  subscribes to the other side's topics, so nobody receives its own messages.
- **Field names:** camelCase (`eventId`, `deadlineAt`).
- **Times:** ISO 8601 UTC without milliseconds, e.g. `"2026-11-10T08:00:00Z"`.
  - `sentAt`: when the message was sent. Every message has it, except the Last Will.
  - `scheduledAt`, `deadlineAt`: dose times.
- **Event ids:** `eventId` is `intake_event.id` from the database.
- **Compartments:** numbered 1–6.

  | Number | 1 | 2 | 3 | 4 | 5 | 6 |
  | --- | --- | --- | --- | --- | --- | --- |
  | Compartment | A | B | C | D | E | F |

## Connections and subscriptions

| Client | Client id | Session | Subscribes to |
| --- | --- | --- | --- |
| Pill box | `<boxId>` | persistent (the broker keeps QoS 1 commands while the box is offline) | `medalert/<boxId>/command/dose` (QoS 1), `medalert/<boxId>/command/dose/cancel` (QoS 1), `medalert/<boxId>/command/lids` (QoS 0, so stale lid commands are not delivered after a reconnect), `medalert/<boxId>/schedule` (QoS 1); test builds also `medalert/<boxId>/dev/#` |
| Backend | `medalert_server_<random>` | clean | `medalert/+/event/#`, `medalert/+/state/#` (QoS 1) |

The backend reads the box id from the second topic level:
`topic.split('/')[1]`.

**Last Will (box):** topic `medalert/<boxId>/state/online`, payload
`{"online":false}`, QoS 1, retained.

**Duplicates:** with QoS 1 a message can arrive more than once. The box ignores
a `command/dose` with an `eventId` it has seen recently (the last 16). The
backend's status update changes nothing when the event already has that status,
so a repeat never sends a second notification.

## Dose status lifecycle

```
Schedule is set
      │
  upcoming ──(scheduled time reached)──► pending ──(confirm)──► started ──(confirm)──► taken
                                           │                      │
                                           └──(window expires)────┴──────────────────► missed
```

| Status | Set by | How |
| --- | --- | --- |
| `upcoming` | backend | The event is created from the schedule |
| `pending` | backend | `command/dose` was published. The box sends nothing. |
| `started` | box | `event/status` on the first confirmation press (alarm off, first lid opens) |
| `taken` | box | `event/status` after the confirmation press for the last compartment |
| `missed` | box or backend | Box: `event/status` when the window runs out, with a `reason`. Backend: 2 minutes after `deadlineAt` if no final status has arrived |

Allowed transitions (the backend ignores and logs anything else):

- `pending` → `started` | `missed` | `taken` (`taken` in case `started` was lost)
- `started` → `taken` | `missed`
- `taken` and `missed` are final.

Both sides can only end an expired dose as `missed`, so it doesn't matter which
side is first: the second write changes nothing.

A dose that was only partly taken ends as `missed`. There is no per-compartment
detail.

## Faults

The problem button on the box means the **box** needs attention. It never
changes a dose's status. When it is pressed, the box:

1. turns off the lid motors (manual mode), and
2. publishes `state/fault` with `"active": true`.

While the fault is active the box keeps working by hand. It still rings, shows
which compartment and how many pills, and the confirmation button still works.
So a dose still goes `pending → started → taken` (or `missed`), including a
dose that was running when the button was pressed.

Holding the problem button for 3 seconds clears the fault. The box turns the
motors back on and publishes `"active": false`.

The backend stores the fault per box. The mobile app shows a warning on the
home screen while it is active. The backend sends one push notification
("Pill box needs attention") when a fault becomes active. A repeat with the same
`since` (e.g. re-published after a reconnect) sends none.

---

## medalert/<boxId>/command/dose

Tells the box to dispense a scheduled dose.

| | |
| --- | --- |
| Direction | backend → box |
| QoS | 1 |
| Retained | no |
| Sent when | An event's scheduled time is reached. The event moves `upcoming` → `pending`. If publishing fails, the event goes back to `upcoming` and is retried the next minute. |

| Field | Type | Description |
| --- | --- | --- |
| `eventId` | integer | Intake event id |
| `scheduledAt` | string | Scheduled time of the dose |
| `deadlineAt` | string | Last moment the dose may be taken. `scheduledAt` + the smallest `safe_timeframe` of the event's medications (60 minutes if none is set) |
| `actions` | array | One entry per compartment to open, ordered by compartment. 1–6 entries |
| `actions[].compartment` | integer | 1–6 |
| `actions[].quantity` | integer | Pills to take from that compartment, 1–10 |
| `sentAt` | string | |

```json
{
  "eventId": 101,
  "scheduledAt": "2026-11-10T08:00:00Z",
  "deadlineAt": "2026-11-10T08:30:00Z",
  "actions": [
    { "compartment": 1, "quantity": 1 },
    { "compartment": 3, "quantity": 2 }
  ],
  "sentAt": "2026-11-10T08:00:00Z"
}
```

**Box behaviour:**
- **Invalid message:** if any field is missing or out of range, the box drops it and only logs it.
- **Too late:** if `deadlineAt` has already passed, no lid opens. The box replies `missed` with reason `late`.
- **Otherwise:** the box rings until the first confirmation press, then opens the lids one at a time.

## medalert/<boxId>/command/dose/cancel

The safe window is over. If the dose is still running, the box stops alarming
and prompting.

| | |
| --- | --- |
| Direction | backend → box |
| QoS | 1 |
| Retained | no |
| Sent when | The backend marks an event `missed` |

| Field | Type | Description |
| --- | --- | --- |
| `eventId` | integer | Intake event id |
| `reason` | string | `missed` |
| `sentAt` | string | |

```json
{ "eventId": 101, "reason": "missed", "sentAt": "2026-11-10T08:32:00Z" }
```

**Box behaviour:**
- **Dose still running:** if `eventId` is the dose in progress, the box ends it and sends `missed` with reason `cancelled`.
- **Anything else:** the message is ignored. This includes events the box never received.

## medalert/<boxId>/command/lids

Opens or closes compartments on demand, e.g. to refill them. Not used for
scheduled doses.

| | |
| --- | --- |
| Direction | backend → box |
| QoS | 0 (a lid command is only useful right away, so it is never queued or resent) |
| Retained | no |
| Sent when | The app calls `POST /api/compartments/open` or `POST /api/compartments/close` |

| Field | Type | Description |
| --- | --- | --- |
| `action` | string | `open` or `close` |
| `compartments` | array of integers | 1–6, at least one, no duplicates, in the order the user requested |
| `sentAt` | string | |

```json
{ "action": "open", "compartments": [1, 3, 5], "sentAt": "2026-11-10T09:00:00Z" }
```

**Rules:**
- **Backend:** it validates the list before publishing. An invalid list gets a 400 response and nothing is published.
- **Box, bad list:** it ignores a list with any number outside 1–6.
- **Box, busy:** it ignores the command while a dose is running, while the fault is active, or while a previous lid command is still moving.

## medalert/<boxId>/event/status

Progress of a dose.

| | |
| --- | --- |
| Direction | box → backend |
| QoS | 1 |
| Retained | no |
| Sent when | `started` once, on the first confirmation press. Then exactly one final status when the dose ends. |

| Field | Type | Description |
| --- | --- | --- |
| `eventId` | integer | From `command/dose` |
| `status` | string | `started`, `taken` or `missed` |
| `reason` | string | Only with `missed`, see below |
| `sentAt` | string | |

| `reason` | Meaning |
| --- | --- |
| `timeout` | The window ran out while the box was waiting for a confirmation press |
| `late` | `command/dose` arrived after `deadlineAt`; no lid opened |
| `power` | The box was off when the window ran out |
| `cancelled` | The box received `command/dose/cancel` |

```json
{ "eventId": 101, "status": "started", "sentAt": "2026-11-10T08:00:04Z" }
```
```json
{ "eventId": 101, "status": "taken", "sentAt": "2026-11-10T08:03:00Z" }
```
```json
{ "eventId": 101, "status": "missed", "reason": "timeout", "sentAt": "2026-11-10T08:30:00Z" }
```

**Backend behaviour:**
- **Status update:** sets `intake_event.status_id` and `status_updated_at`, following the allowed transitions above.
- **Not allowed:** messages for unknown events and transitions that aren't allowed are logged and ignored.

## medalert/<boxId>/state/online

Whether the box is connected.

| | |
| --- | --- |
| Direction | box → backend |
| QoS | 1 |
| Retained | yes |
| Sent when | `true` on every connect. `false` as the Last Will, published by the broker when the box drops off without disconnecting |

| Field | Type | Description |
| --- | --- | --- |
| `online` | boolean | |
| `sentAt` | string | Not in the Last Will |

```json
{ "online": true, "sentAt": "2026-11-10T07:00:00Z" }
```
```json
{ "online": false }
```

## medalert/<boxId>/state/fault

Whether the box needs attention. See [Faults](#faults).

| | |
| --- | --- |
| Direction | box → backend |
| QoS | 1 |
| Retained | yes |
| Sent when | The problem button is pressed (`active: true`) or held for 3 s (`active: false`). Re-published on every connect, so the retained value is always current |

| Field | Type | Description |
| --- | --- | --- |
| `active` | boolean | `true` while the box has a fault |
| `since` | string | Only when `active`. When the fault started; unchanged when re-published |
| `sentAt` | string | |

```json
{ "active": true, "since": "2026-11-10T07:12:00Z", "sentAt": "2026-11-10T07:12:00Z" }
```
```json
{ "active": false, "sentAt": "2026-11-10T10:40:00Z" }
```

## medalert/<boxId>/schedule

The upcoming doses of the next 24 hours, so the box can show or prepare them
while offline.

| | |
| --- | --- |
| Direction | backend → box |
| QoS | 1 |
| Retained | yes (the box gets the latest copy every time it subscribes) |
| Sent when | Whenever the schedule changes, and daily at `DAILY_JOB_CRON` (default `5 0 * * *`, patient timezone) |

| Field | Type | Description |
| --- | --- | --- |
| `generatedAt` | string | When the list was built |
| `events` | array | Events still `upcoming` within `SCHEDULE_PUSH_HOURS` (default 24), oldest first. Each entry has the fields of a `command/dose` payload, without `sentAt` |

```json
{
  "generatedAt": "2026-11-10T00:05:00Z",
  "events": [
    {
      "eventId": 101,
      "scheduledAt": "2026-11-10T08:00:00Z",
      "deadlineAt": "2026-11-10T08:30:00Z",
      "actions": [{ "compartment": 1, "quantity": 1 }]
    }
  ]
}
```

## Test-only topics (`dev/`)

For the demo tools in `ESP32/tools`. Only test builds of the firmware subscribe
to them. In production the broker ACL blocks `medalert/+/dev/#`, because anyone
who can publish there could mark a dose as taken.

| Topic | QoS | Payload | Effect |
| --- | --- | --- | --- |
| `medalert/<boxId>/dev/taken` | 0 | anything | Acts as a confirmation button press |
| `medalert/<boxId>/dev/motion` | 1 | plain text `"open rest close sweepMs returnMs settleMs"`, e.g. `"172 65 31 500 500 200"` | Changes the lid motion until the next restart. Refused if out of range |
