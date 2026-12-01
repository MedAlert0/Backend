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
