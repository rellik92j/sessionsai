-- Synthetic rows in the shape the model writes them through the sql tool (one multi-row INSERT, then UPDATEs).
-- created_at is the same for rows made by one statement, so rowid breaks the tie.
INSERT INTO todos (id, title, description, status, created_at) VALUES
  ('pick-topic', 'Pick a topic', 'Choose what the poem is about.', 'done', '2026-12-01 10:00:00'),
  ('draft-lines', 'Draft the lines', 'Write three lines.', 'pending', '2026-12-01 10:00:00'),
  ('polish', 'Polish the wording', 'Count the syllables.', 'pending', '2026-12-01 10:00:00');
INSERT INTO todos (id, title, description, created_at) VALUES
  ('read-aloud', 'Read it aloud', NULL, '2026-12-01 10:05:00');
UPDATE todos SET status = 'in_progress', updated_at = '2026-12-01 10:06:00' WHERE id = 'draft-lines';
UPDATE todos SET status = 'blocked', updated_at = '2026-12-01 10:06:00' WHERE id = 'polish';
INSERT INTO todo_deps (todo_id, depends_on) VALUES ('polish', 'draft-lines'), ('read-aloud', 'polish');
