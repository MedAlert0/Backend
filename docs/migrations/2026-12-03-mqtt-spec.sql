-- Database changes for the MQTT spec in docs/mqtt-spec.md. Run once.

-- 1. `problem` is no longer a dose status: existing problem doses become missed,
--    then the status is removed.
UPDATE intake_event
SET status_id = (SELECT id FROM intake_status WHERE LOWER(name) = 'missed')
WHERE status_id = (SELECT id FROM intake_status WHERE LOWER(name) = 'problem');

DELETE FROM intake_status WHERE LOWER(name) = 'problem';

-- 2. State of the (single) pill box, from state/online and state/fault.
CREATE TABLE pill_box (
  id                TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  online            TINYINT(1)       NOT NULL DEFAULT 0,
  online_updated_at DATETIME         NULL,
  fault_active      TINYINT(1)       NOT NULL DEFAULT 0,
  fault_since       DATETIME         NULL
);

INSERT INTO pill_box (id) VALUES (1);
