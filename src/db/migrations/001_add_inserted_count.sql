-- The API exposes scheduled_amount, inserted_amount and current_amount.
-- medication already has scheduled_count and current_count; this adds the missing inserted_count.
ALTER TABLE medication
  ADD COLUMN inserted_count INT DEFAULT NULL AFTER scheduled_count;
