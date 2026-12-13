CREATE TABLE IF NOT EXISTS messages (
  message_rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  thread TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipients TEXT NOT NULL,
  subject TEXT NOT NULL,
  date TEXT NOT NULL,
  box TEXT NOT NULL,
  snippet TEXT NOT NULL,
  blob TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_date ON messages(date DESC, id);
CREATE INDEX IF NOT EXISTS messages_box_date ON messages(box, date DESC, id);
CREATE INDEX IF NOT EXISTS messages_thread_date ON messages(thread, date, id);

-- Index rows use messages.message_rowid. Keep writes to both tables in a D1 batch.
CREATE VIRTUAL TABLE IF NOT EXISTS fulltext USING fts5(
  id UNINDEXED,
  content,
  content='',
  contentless_delete=1
);
