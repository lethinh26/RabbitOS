CREATE TABLE legacy_import_batches (
 guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
 batch_id uuid NOT NULL, source_namespace text NOT NULL, manifest_sha256 text NOT NULL CHECK(manifest_sha256 ~ '^[a-f0-9]{64}$'),
 snapshot_at timestamptz NOT NULL, summary jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(guild_id,batch_id)
);
CREATE TABLE legacy_import_records (
 guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE, source_namespace text NOT NULL,
 source_key text NOT NULL, source_hash text NOT NULL, batch_id uuid NOT NULL, user_id text NOT NULL,
 imported_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(guild_id,source_namespace,source_key),
 FOREIGN KEY(guild_id,batch_id) REFERENCES legacy_import_batches(guild_id,batch_id),
 FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE legacy_batch_members (
 guild_id text NOT NULL,batch_id uuid NOT NULL,source_namespace text NOT NULL,source_key text NOT NULL,
 PRIMARY KEY(guild_id,batch_id,source_namespace,source_key),
 FOREIGN KEY(guild_id,batch_id) REFERENCES legacy_import_batches(guild_id,batch_id) ON DELETE CASCADE,
 FOREIGN KEY(guild_id,source_namespace,source_key) REFERENCES legacy_import_records(guild_id,source_namespace,source_key) ON DELETE CASCADE
);
