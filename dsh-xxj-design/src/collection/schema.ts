import type { DatabaseSync } from 'node:sqlite'

export interface CollectionMigration {
  readonly version: number
  readonly name: string
  up(database: DatabaseSync): void
}

export const collectionMigrations: readonly CollectionMigration[] = [
  {
    version: 1,
    name: 'offline-collection-cache-core',
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );

        CREATE TABLE products (
          id TEXT PRIMARY KEY,
          platform TEXT NOT NULL,
          platform_product_id TEXT NOT NULL,
          title TEXT NOT NULL,
          category_id TEXT,
          shop_id TEXT,
          source_url TEXT,
          current_snapshot_id TEXT,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (platform, platform_product_id)
        );
        CREATE INDEX products_category_idx ON products(category_id);

        CREATE TABLE product_snapshots (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL REFERENCES products(id),
          content_hash TEXT NOT NULL,
          title TEXT NOT NULL,
          price REAL,
          sales INTEGER,
          raw_json TEXT NOT NULL,
          captured_at TEXT NOT NULL,
          source_url TEXT,
          collected_at TEXT NOT NULL,
          license_note TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (product_id, content_hash)
        );
        CREATE INDEX product_snapshots_product_idx ON product_snapshots(product_id, captured_at);
        CREATE TRIGGER product_snapshots_no_update BEFORE UPDATE ON product_snapshots
          BEGIN SELECT RAISE(ABORT, 'product_snapshots are immutable'); END;
        CREATE TRIGGER product_snapshots_no_delete BEFORE DELETE ON product_snapshots
          BEGIN SELECT RAISE(ABORT, 'product_snapshots are immutable'); END;

        CREATE TABLE main_images (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL REFERENCES products(id),
          snapshot_id TEXT NOT NULL REFERENCES product_snapshots(id),
          position INTEGER NOT NULL CHECK (position >= 0),
          url TEXT NOT NULL,
          local_path TEXT,
          hash TEXT NOT NULL,
          role TEXT,
          source_url TEXT,
          collected_at TEXT NOT NULL,
          license_note TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (snapshot_id, position)
        );

        CREATE TABLE detail_images (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL REFERENCES products(id),
          snapshot_id TEXT NOT NULL REFERENCES product_snapshots(id),
          position INTEGER NOT NULL CHECK (position >= 0),
          url TEXT NOT NULL,
          local_path TEXT,
          hash TEXT NOT NULL,
          narrative_role TEXT,
          source_url TEXT,
          collected_at TEXT NOT NULL,
          license_note TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (snapshot_id, position)
        );

        CREATE TABLE skus (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL REFERENCES products(id),
          snapshot_id TEXT NOT NULL REFERENCES product_snapshots(id),
          platform_sku_id TEXT NOT NULL,
          name TEXT NOT NULL,
          specs_json TEXT NOT NULL,
          price REAL,
          image_url TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (snapshot_id, platform_sku_id)
        );

        CREATE TABLE title_features (
          id TEXT PRIMARY KEY,
          snapshot_id TEXT NOT NULL REFERENCES product_snapshots(id),
          feature_type TEXT NOT NULL,
          value TEXT NOT NULL,
          weight REAL NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          UNIQUE (snapshot_id, feature_type, value)
        );

        CREATE TABLE page_features (
          id TEXT PRIMARY KEY,
          snapshot_id TEXT NOT NULL REFERENCES product_snapshots(id),
          feature_type TEXT NOT NULL,
          value TEXT NOT NULL,
          weight REAL NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          UNIQUE (snapshot_id, feature_type, value)
        );

        CREATE TABLE categories (
          id TEXT PRIMARY KEY,
          parent_id TEXT REFERENCES categories(id),
          name TEXT NOT NULL,
          profile_json TEXT NOT NULL,
          version TEXT NOT NULL,
          refresh_interval_seconds INTEGER NOT NULL CHECK (refresh_interval_seconds > 0),
          status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'retired')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE category_seeds (
          id TEXT PRIMARY KEY,
          category_id TEXT NOT NULL REFERENCES categories(id),
          keyword TEXT NOT NULL,
          price_band TEXT,
          shop_tier TEXT,
          priority INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (category_id, keyword, price_band, shop_tier)
        );
        CREATE UNIQUE INDEX category_seeds_dedupe_idx ON category_seeds(
          category_id, keyword, COALESCE(price_band, ''), COALESCE(shop_tier, '')
        );

        CREATE TABLE collection_queue (
          id TEXT PRIMARY KEY,
          task_type TEXT NOT NULL CHECK (task_type IN ('product_refresh', 'category_search', 'seed_refresh')),
          dedupe_key TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'blocked', 'cooling')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
          max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
          next_run_at TEXT,
          cooldown_until TEXT,
          priority INTEGER NOT NULL DEFAULT 0,
          category_id TEXT REFERENCES categories(id),
          product_id TEXT REFERENCES products(id),
          payload_json TEXT NOT NULL,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX collection_queue_ready_idx ON collection_queue(status, next_run_at, priority);

        CREATE TABLE collection_runs (
          id TEXT PRIMARY KEY,
          queue_id TEXT NOT NULL REFERENCES collection_queue(id),
          attempt INTEGER NOT NULL,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'blocked', 'cooling')),
          items_collected INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          trigger_reason TEXT NOT NULL,
          source TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (queue_id, attempt)
        );

        CREATE TABLE change_events (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL REFERENCES products(id),
          snapshot_id TEXT NOT NULL REFERENCES product_snapshots(id),
          change_type TEXT NOT NULL CHECK (change_type IN ('title', 'price', 'sales', 'main_images', 'detail_images', 'skus', 'content')),
          diff_json TEXT NOT NULL,
          detected_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (snapshot_id, change_type)
        );

        CREATE TABLE research_notes (
          id TEXT PRIMARY KEY,
          category_id TEXT REFERENCES categories(id),
          product_id TEXT REFERENCES products(id),
          note TEXT NOT NULL,
          source_refs_json TEXT NOT NULL,
          source_type TEXT NOT NULL CHECK (source_type IN ('human', 'model', 'import')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `)
    },
  },
]

export function applyCollectionSchema(database: DatabaseSync): void {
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
    for (const migration of collectionMigrations) {
      if (migration.version <= currentVersion) continue
      migration.up(database)
      database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString())
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}
