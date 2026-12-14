import type { DatabaseSync } from 'node:sqlite'

export interface LearningMigration {
  readonly version: number
  readonly name: string
  up(database: DatabaseSync): void
}

export const learningMigrations: readonly LearningMigration[] = [
  {
    version: 1,
    name: 'initial-learning-storage',
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );

        CREATE TABLE prompt_runs (
          id TEXT PRIMARY KEY,
          input_hash TEXT NOT NULL UNIQUE,
          prompt_json TEXT NOT NULL,
          model TEXT,
          version TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE generation_runs (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          prompt_run_id TEXT,
          seed INTEGER,
          status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
          usage_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX generation_runs_product_id_idx ON generation_runs(product_id);

        CREATE TABLE design_preferences (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          weight REAL NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (scope, key)
        );

        CREATE TABLE appearance_ledger (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          direction_id TEXT NOT NULL,
          choice TEXT NOT NULL CHECK (choice IN ('selected', 'rejected', 'shortlisted')),
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE direction_choices (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          candidate_id TEXT NOT NULL,
          selected INTEGER NOT NULL CHECK (selected IN (0, 1)),
          feedback TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE style_feedback (
          id TEXT PRIMARY KEY,
          asset_id TEXT NOT NULL,
          style_id TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'needs-work')),
          score REAL,
          note TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE learning_events (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          asset_id TEXT,
          event_type TEXT NOT NULL CHECK (event_type IN ('direction-choice', 'generation', 'review', 'feedback', 'edit')),
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `)
    },
  },
  {
    version: 2,
    name: 'preference-weights-per-value',
    up(database) {
      database.exec(`
        ALTER TABLE design_preferences RENAME TO design_preferences_v1;
        CREATE TABLE design_preferences (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          weight REAL NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (scope, key, value)
        );
        INSERT INTO design_preferences
          (id, scope, key, value, weight, created_at, updated_at)
        SELECT id, scope, key, value, weight, created_at, updated_at
        FROM design_preferences_v1;
        DROP TABLE design_preferences_v1;
      `)
    },
  },
  {
    version: 3,
    name: 'direction-choice-style-id',
    up(database) {
      database.exec('ALTER TABLE direction_choices ADD COLUMN direction_id TEXT')
    },
  },
  {
    version: 4,
    name: 'prompt-run-audit',
    up(database) {
      database.exec('ALTER TABLE prompt_runs ADD COLUMN audit_json TEXT')
    },
  },
  {
    version: 5,
    name: 'prompt-audit-versions-and-generation-attempts',
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS prompt_audit_versions (
          id TEXT PRIMARY KEY,
          input_hash TEXT NOT NULL,
          prompt_run_id TEXT NOT NULL,
          audit_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (prompt_run_id) REFERENCES prompt_runs(id)
        );
        CREATE INDEX IF NOT EXISTS prompt_audit_versions_input_hash_idx
          ON prompt_audit_versions(input_hash);

        CREATE TABLE IF NOT EXISTS generation_attempts (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          prompt_audit_id TEXT,
          generation_id TEXT,
          attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
          status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
          usage_json TEXT NOT NULL,
          error_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (prompt_audit_id) REFERENCES prompt_audit_versions(id)
        );
        CREATE INDEX IF NOT EXISTS generation_attempts_asset_id_idx
          ON generation_attempts(asset_id, attempt_number);

        INSERT OR IGNORE INTO prompt_audit_versions
          (id, input_hash, prompt_run_id, audit_json, created_at, updated_at)
        SELECT json_extract(audit_json, '$.id'), input_hash, id, audit_json, created_at, updated_at
        FROM prompt_runs
        WHERE json_type(audit_json) = 'object'
          AND json_type(audit_json, '$.id') = 'text'
          AND length(json_extract(audit_json, '$.id')) > 0;
      `)
    },
  },
  {
    version: 6,
    name: 'agent-learning-outbox',
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS agent_learning_outbox (
          event_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          event_type TEXT NOT NULL CHECK (event_type IN (
            'direction-samples-reviewed', 'production-completed', 'review-completed', 'package-created'
          )),
          source_revision INTEGER NOT NULL CHECK (source_revision >= 0),
          source_state_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'failed')),
          attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
          last_error_code TEXT CHECK (last_error_code IN ('projection-failed', 'invalid-payload')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          applied_at TEXT
        );
        CREATE INDEX IF NOT EXISTS agent_learning_outbox_task_status_idx
          ON agent_learning_outbox(task_id, status);
      `)
    },
  },
  {
    version: 7,
    name: 'agent-learning-direction-selected',
    up(database) {
      database.exec(`
        CREATE TABLE agent_learning_outbox_new (
          event_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          event_type TEXT NOT NULL CHECK (event_type IN (
            'direction-samples-reviewed', 'direction-selected', 'production-completed', 'review-completed', 'package-created'
          )),
          source_revision INTEGER NOT NULL CHECK (source_revision >= 0),
          source_state_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'failed')),
          attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
          last_error_code TEXT CHECK (last_error_code IN ('projection-failed', 'invalid-payload')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          applied_at TEXT
        );
        INSERT INTO agent_learning_outbox_new (
          event_id, task_id, event_type, source_revision, source_state_hash,
          payload_json, payload_hash, status, attempt_count, last_error_code,
          created_at, updated_at, applied_at
        )
        SELECT event_id, task_id, event_type, source_revision, source_state_hash,
          payload_json, payload_hash, status, attempt_count, last_error_code,
          created_at, updated_at, applied_at
        FROM agent_learning_outbox;
        DROP TABLE agent_learning_outbox;
        ALTER TABLE agent_learning_outbox_new RENAME TO agent_learning_outbox;
        CREATE INDEX agent_learning_outbox_task_status_idx
          ON agent_learning_outbox(task_id, status);
      `)
    },
  },
  {
    version: 8,
    name: 'agent-learning-sku-events',
    up(database) {
      database.exec(`
        CREATE TABLE agent_learning_outbox_new (
          event_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          event_type TEXT NOT NULL CHECK (event_type IN (
            'direction-samples-reviewed', 'direction-selected', 'production-completed',
            'review-completed', 'package-created', 'sku-confirmed', 'sku-corrected'
          )),
          source_revision INTEGER NOT NULL CHECK (source_revision >= 0),
          source_state_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'failed')),
          attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
          last_error_code TEXT CHECK (last_error_code IN ('projection-failed', 'invalid-payload')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          applied_at TEXT
        );
        INSERT INTO agent_learning_outbox_new (
          event_id, task_id, event_type, source_revision, source_state_hash,
          payload_json, payload_hash, status, attempt_count, last_error_code,
          created_at, updated_at, applied_at
        )
        SELECT event_id, task_id, event_type, source_revision, source_state_hash,
          payload_json, payload_hash, status, attempt_count, last_error_code,
          created_at, updated_at, applied_at
        FROM agent_learning_outbox;
        DROP TABLE agent_learning_outbox;
        ALTER TABLE agent_learning_outbox_new RENAME TO agent_learning_outbox;
        CREATE INDEX agent_learning_outbox_task_status_idx
          ON agent_learning_outbox(task_id, status);
      `)
      const learningEventsTable = database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'learning_events'").get()
      if (learningEventsTable) database.exec(`
        CREATE TABLE learning_events_new (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          asset_id TEXT,
          event_type TEXT NOT NULL CHECK (event_type IN (
            'direction-choice', 'generation', 'review', 'feedback', 'edit',
            'sku-confirmed', 'sku-corrected'
          )),
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO learning_events_new
          (id, product_id, asset_id, event_type, payload_json, created_at, updated_at)
        SELECT id, product_id, asset_id, event_type, payload_json, created_at, updated_at
        FROM learning_events;
        DROP TABLE learning_events;
        ALTER TABLE learning_events_new RENAME TO learning_events;
      `)
    },
  },
  {
    version: 9,
    name: 'recipe-observations-write-only',
    up(database) {
      database.exec(`
        CREATE TABLE recipe_observations (
          observation_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          recorded_at TEXT NOT NULL,
          category_id TEXT NOT NULL,
          module_ids TEXT NOT NULL,
          style_id TEXT NOT NULL,
          style_version INTEGER,
          direction_id TEXT,
          provider_id TEXT NOT NULL,
          workflow_id TEXT NOT NULL,
          workflow_hash TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('ai', 'fallback')),
          model TEXT,
          seed INTEGER,
          prompt_hash TEXT NOT NULL,
          prompt_version TEXT,
          copy_hash TEXT,
          outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed')),
          review_status TEXT NOT NULL CHECK (review_status IN ('passed', 'needs-human', 'failed')),
          scores TEXT,
          failure_code TEXT,
          failure_dimension TEXT,
          asset_hashes TEXT,
          reliability TEXT NOT NULL CHECK (reliability IN ('verified', 'unverified'))
        );
        CREATE INDEX recipe_observations_category_idx ON recipe_observations(category_id);
      `)
    },
  },
  {
    version: 10,
    name: 'agent-learning-superseded-events',
    up(database) {
      database.exec(`
        CREATE TABLE agent_learning_outbox_new (
          event_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          event_type TEXT NOT NULL CHECK (event_type IN (
            'direction-samples-reviewed', 'direction-selected', 'production-completed',
            'review-completed', 'package-created', 'sku-confirmed', 'sku-corrected'
          )),
          source_revision INTEGER NOT NULL CHECK (source_revision >= 0),
          source_state_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'failed', 'superseded')),
          attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
          last_error_code TEXT CHECK (last_error_code IN ('projection-failed', 'invalid-payload')),
          superseded_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          applied_at TEXT
        );
        INSERT INTO agent_learning_outbox_new (
          event_id, task_id, event_type, source_revision, source_state_hash,
          payload_json, payload_hash, status, attempt_count, last_error_code,
          superseded_by, created_at, updated_at, applied_at
        )
        SELECT event_id, task_id, event_type, source_revision, source_state_hash,
          payload_json, payload_hash, status, attempt_count, last_error_code,
          NULL, created_at, updated_at, applied_at
        FROM agent_learning_outbox;
        DROP TABLE agent_learning_outbox;
        ALTER TABLE agent_learning_outbox_new RENAME TO agent_learning_outbox;
        CREATE INDEX agent_learning_outbox_task_status_idx
          ON agent_learning_outbox(task_id, status);
      `)
    },
  },
]

export function applyLearningSchema(database: DatabaseSync): void {
  database.exec('BEGIN IMMEDIATE')
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `)
    const row = database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number | null } | undefined
    const currentVersion = row?.version ?? 0
    for (const migration of learningMigrations) {
      if (migration.version > currentVersion) {
        migration.up(database)
        database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString())
      }
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}
