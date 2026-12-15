-- Short-lived structured analysis only; no prompts, message text or generated rationale.
CREATE TABLE ai_analysis_cache (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  subject_ids text[] NOT NULL CHECK(cardinality(subject_ids) BETWEEN 1 AND 26),
  source_ids text[] NOT NULL CHECK(cardinality(source_ids) BETWEEN 1 AND 25),
  verdicts jsonb NOT NULL CHECK(jsonb_typeof(verdicts)='array' AND jsonb_array_length(verdicts) BETWEEN 1 AND 10),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK(expires_at>created_at AND expires_at<=created_at+interval '10 minutes'),
  PRIMARY KEY(guild_id,fingerprint)
);
CREATE INDEX ai_analysis_cache_expiry_idx ON ai_analysis_cache(expires_at);
CREATE INDEX ai_analysis_cache_subject_idx ON ai_analysis_cache USING gin(subject_ids);
CREATE INDEX ai_analysis_cache_source_idx ON ai_analysis_cache USING gin(source_ids);

-- Durable metadata for one-shot semantic proposals. Content and results never enter
-- this table or queue payload; use an authorized, short-lived broker to resolve/deliver.
CREATE TABLE ai_structured_jobs (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  request_id uuid NOT NULL, actor_id text NOT NULL, kind text NOT NULL CHECK(kind IN ('report','summary','admin')),
  resource_id uuid NOT NULL, revision bigint NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
  config_version integer NOT NULL CHECK(config_version>=1),
  policy_version integer NOT NULL CHECK(policy_version>=0),
  status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','delivered','failed','expired','cancelled')),
  outcome text CHECK(outcome IS NULL OR outcome ~ '^[A-Z_]{2,32}$'),
  created_at timestamptz NOT NULL DEFAULT now(), deadline_at timestamptz NOT NULL,
  finished_at timestamptz,
  PRIMARY KEY(guild_id,request_id),
  CHECK(deadline_at>created_at AND deadline_at<=created_at+interval '10 minutes'),
  FOREIGN KEY(guild_id,actor_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX ai_structured_jobs_expiry_idx ON ai_structured_jobs(deadline_at);
CREATE INDEX ai_structured_jobs_actor_idx ON ai_structured_jobs(guild_id,actor_id,created_at);
