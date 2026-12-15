CREATE TABLE action_confirmations (
  nonce_hash text PRIMARY KEY CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  actor_id text NOT NULL CHECK (actor_id ~ '^[1-9][0-9]{0,19}$'),
  action_type text NOT NULL CHECK (action_type ~ '^[a-z][a-z0-9_.-]{2,80}$'),
  plan_hash text NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  expected_version bigint NOT NULL CHECK (expected_version BETWEEN 0 AND 9007199254740991),
  expires_at timestamptz NOT NULL
);
CREATE INDEX action_confirmations_expiry_idx ON action_confirmations(expires_at);

-- Intentionally no FK to the deleted subject. Tombstones survive deletion
-- and are copied from authoritative storage after an offline backup restore.
CREATE TABLE deletion_ledger (
  deletion_id uuid PRIMARY KEY,
  scope_kind text NOT NULL CHECK (scope_kind IN ('guild','member')),
  guild_id text NOT NULL CHECK (guild_id ~ '^[1-9][0-9]{0,19}$'),
  user_id text CHECK (user_id ~ '^[1-9][0-9]{0,19}$'),
  requested_at timestamptz NOT NULL,
  completed_at timestamptz,
  CHECK ((scope_kind='guild' AND user_id IS NULL) OR (scope_kind='member' AND user_id IS NOT NULL)),
  CHECK (completed_at IS NULL OR completed_at >= requested_at)
);
CREATE INDEX deletion_ledger_scope_idx ON deletion_ledger(guild_id,scope_kind,user_id);
