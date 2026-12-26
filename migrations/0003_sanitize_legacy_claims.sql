-- Re-apply display sanitization for databases that already ran the first 0002.
-- Safe to run after the rewritten 0002: updates are idempotent.

UPDATE tickets
SET final_response = REPLACE(REPLACE(REPLACE(final_response,
  'Solved in 1 step from', 'Solved from'),
  ' — 0 repeat human work.', '.'),
  ' — 0 repeat human work', '');

UPDATE decision_traces
SET reasoning = 'Resolved from shared memory without human escalation. Token savings are not measured yet.'
WHERE reasoning LIKE '%Saved % tokens (%';

UPDATE decision_traces
SET reasoning = REPLACE(reasoning, 'Resolved in 1 step', 'Resolved')
WHERE reasoning LIKE '%Resolved in 1 step%';

UPDATE decision_traces
SET payload_json = json_remove(payload_json, '$.tokens_saved')
WHERE json_extract(payload_json, '$.tokens_saved') IS NOT NULL;
