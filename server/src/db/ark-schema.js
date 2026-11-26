export function migrateArk(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ark_access_keys (
      access_key_id TEXT PRIMARY KEY,
      secret_access_key TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ark_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      review_delay_min_ms INTEGER NOT NULL CHECK (review_delay_min_ms >= 0),
      review_delay_max_ms INTEGER NOT NULL CHECK (review_delay_max_ms >= review_delay_min_ms)
    );
    INSERT OR IGNORE INTO ark_settings VALUES (1, 1000, 3000);

    CREATE TABLE IF NOT EXISTS ark_asset_groups (
      id TEXT PRIMARY KEY,
      project_name TEXT NOT NULL,
      group_type TEXT NOT NULL CHECK (group_type = 'AIGC'),
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ark_groups_project ON ark_asset_groups(project_name, created_at, id);

    CREATE TABLE IF NOT EXISTS mock_media_files (
      id TEXT PRIMARY KEY,
      storage_key TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('upload', 'download')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mock_media_sha256 ON mock_media_files(sha256);

    CREATE TABLE IF NOT EXISTS mock_review_fixtures (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL REFERENCES mock_media_files(id),
      verdict TEXT NOT NULL CHECK (verdict IN ('approved', 'rejected')),
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mock_review_file ON mock_review_fixtures(file_id, enabled, verdict);

    CREATE TABLE IF NOT EXISTS ark_assets (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES ark_asset_groups(id),
      name TEXT NOT NULL DEFAULT '',
      asset_type TEXT NOT NULL CHECK (asset_type IN ('Image', 'Video', 'Audio')),
      source_url TEXT NOT NULL,
      file_id TEXT REFERENCES mock_media_files(id),
      ingest_status TEXT NOT NULL CHECK (ingest_status IN ('pending', 'downloading', 'ready', 'failed')),
      worker_token TEXT,
      lease_until INTEGER,
      review_delay_ms INTEGER NOT NULL,
      review_ready_at INTEGER,
      review_outcome TEXT CHECK (review_outcome IN ('approved', 'rejected')),
      matched_fixture_id TEXT REFERENCES mock_review_fixtures(id),
      error_code TEXT,
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_inference_at INTEGER,
      deleted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_ark_assets_group ON ark_assets(group_id, created_at, id) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_ark_assets_ingest ON ark_assets(ingest_status, lease_until, created_at) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_ark_assets_file ON ark_assets(file_id);

    CREATE TABLE IF NOT EXISTS ark_video_outputs (
      resolution TEXT PRIMARY KEY CHECK (resolution IN ('480p', '720p', '1080p', '4k')),
      file_id TEXT NOT NULL REFERENCES mock_media_files(id),
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ark_video_tasks (
      id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL,
      model TEXT NOT NULL,
      resolution TEXT NOT NULL,
      selected_resolution TEXT,
      status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
      request_json TEXT NOT NULL,
      result_file_id TEXT REFERENCES mock_media_files(id),
      error_code TEXT,
      error_message TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ark_tasks_key ON ark_video_tasks(api_key_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_ark_tasks_file ON ark_video_tasks(result_file_id);
  `);
}
