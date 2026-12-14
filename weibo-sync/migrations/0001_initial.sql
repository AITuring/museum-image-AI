CREATE TABLE IF NOT EXISTS posts (
  post_id TEXT PRIMARY KEY,
  account_uid TEXT NOT NULL,
  permalink TEXT NOT NULL,
  published_at TEXT NOT NULL,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  media_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_posts_published_at ON posts (published_at DESC);

CREATE TABLE IF NOT EXISTS post_versions (
  post_id TEXT NOT NULL REFERENCES posts(post_id),
  text_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (post_id, text_hash)
);

CREATE TABLE IF NOT EXISTS post_media (
  post_id TEXT NOT NULL REFERENCES posts(post_id),
  media_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  source_quality TEXT NOT NULL,
  object_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_count INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (post_id, media_id),
  UNIQUE (post_id, position)
);

CREATE TABLE IF NOT EXISTS sync_runs (
  run_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  examined INTEGER NOT NULL DEFAULT 0,
  saved INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE TABLE IF NOT EXISTS sync_failures (
  run_id TEXT NOT NULL REFERENCES sync_runs(run_id),
  post_id TEXT,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_id, post_id)
);

CREATE TABLE IF NOT EXISTS sync_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT,
  lease_until TEXT NOT NULL
);

INSERT OR IGNORE INTO sync_lock (id, owner, lease_until)
VALUES (1, NULL, '1970-01-01T00:00:00.000Z');
