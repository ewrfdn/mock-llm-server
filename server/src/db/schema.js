import { migrateArk } from "./ark-schema.js";

export function migrate(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      scopes TEXT NOT NULL DEFAULT 'admin,inference',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      expires_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);

    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS models (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      qpm_limit INTEGER NOT NULL DEFAULT 0,
      tpm_limit INTEGER NOT NULL DEFAULT 0,
      output_tokens_min INTEGER NOT NULL DEFAULT 128,
      output_tokens_max INTEGER NOT NULL DEFAULT 1024,
      tps_min REAL NOT NULL DEFAULT 20,
      tps_max REAL NOT NULL DEFAULT 60,
      ttft_ms_min INTEGER NOT NULL DEFAULT 200,
      ttft_ms_max INTEGER NOT NULL DEFAULT 600,
      availability_level INTEGER NOT NULL DEFAULT 1,
      availability_percent REAL NOT NULL DEFAULT 100,
      cache_hit_rate_min REAL NOT NULL DEFAULT 0,
      cache_hit_rate_max REAL NOT NULL DEFAULT 0,
      failure_delay_ms INTEGER NOT NULL DEFAULT 0,
      thinking_key TEXT NOT NULL DEFAULT '',
      thinking_consistency INTEGER NOT NULL DEFAULT 1,
      context_window INTEGER NOT NULL DEFAULT 128000,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      api_key_id TEXT,
      api_key_name TEXT,
      model_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      stream INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL,
      finish_reason TEXT,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cached INTEGER NOT NULL DEFAULT 0,
      ttft_ms INTEGER,
      duration_ms INTEGER,
      tps REAL,
      error TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_requests_created ON requests(created_at);
    CREATE INDEX IF NOT EXISTS idx_requests_model ON requests(model_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_requests_key ON requests(api_key_id, created_at);
  `);

  migrateArk(database);

  // 向前兼容早于 failure_delay_ms 的数据库文件。
  const columns = database.prepare("PRAGMA table_info(models)").all();
  if (!columns.some((column) => column.name === "failure_delay_ms")) {
    database.exec("ALTER TABLE models ADD COLUMN failure_delay_ms INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((column) => column.name === "thinking_key")) {
    database.exec("ALTER TABLE models ADD COLUMN thinking_key TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.some((column) => column.name === "thinking_consistency")) {
    database.exec(
      "ALTER TABLE models ADD COLUMN thinking_consistency INTEGER NOT NULL DEFAULT 1",
    );
  }
  if (!columns.some((column) => column.name === "availability_percent")) {
    database.exec(
      "ALTER TABLE models ADD COLUMN availability_percent REAL NOT NULL DEFAULT 100",
    );
    // 旧库只有 1-5 等级，迁移时把等级映射成对应百分比。
    database.exec(`
      UPDATE models SET availability_percent = CASE availability_level
        WHEN 2 THEN 99.9
        WHEN 3 THEN 99
        WHEN 4 THEN 95
        WHEN 5 THEN 90
        ELSE 100
      END
    `);
  }
}
