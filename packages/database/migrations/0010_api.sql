-- Restricted attachments are stored as bounded encrypted objects.
-- No public object path or uploaded filename is persisted.
CREATE TABLE evidence_assets (
 guild_id text NOT NULL, id uuid NOT NULL, report_id uuid NOT NULL, evidence_id uuid NOT NULL,
 uploaded_by text NOT NULL,
 mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
 width integer NOT NULL CHECK(width BETWEEN 1 AND 4096),
 height integer NOT NULL CHECK(height BETWEEN 1 AND 4096),
 byte_count integer NOT NULL CHECK(byte_count BETWEEN 1 AND 8388608),
 sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 key_version integer NOT NULL CHECK(key_version>0),
 nonce bytea NOT NULL CHECK(octet_length(nonce)=12),
 tag bytea NOT NULL CHECK(octet_length(tag)=16),
 ciphertext bytea NOT NULL CHECK(octet_length(ciphertext)=byte_count),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(guild_id,id), UNIQUE(guild_id,evidence_id),
 FOREIGN KEY(guild_id,report_id) REFERENCES reports(guild_id,id) ON DELETE CASCADE,
 FOREIGN KEY(guild_id,evidence_id) REFERENCES report_evidence(guild_id,id) ON DELETE CASCADE,
 FOREIGN KEY(guild_id,uploaded_by) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX evidence_assets_report_idx ON evidence_assets(guild_id,report_id,created_at,id);
CREATE TABLE guild_permission_versions (
 guild_id text PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
 version integer NOT NULL DEFAULT 1 CHECK(version>0)
);
CREATE INDEX outbox_guild_stream_idx ON outbox_events(guild_id,occurred_at DESC,event_id DESC);
