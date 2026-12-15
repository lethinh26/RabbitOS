-- AI configuration, durable admission, explicit consent and knowledge. No raw chat history.
CREATE TABLE ai_providers (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(), name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 100),
  base_url text NOT NULL CHECK(char_length(base_url)<=1024), approved_host text NOT NULL,
  enabled boolean NOT NULL DEFAULT false, config_version integer NOT NULL DEFAULT 1 CHECK(config_version>=1),
  approval_version integer NOT NULL DEFAULT 0 CHECK(approval_version>=0),
  approval jsonb CHECK(approval IS NULL OR jsonb_typeof(approval)='object'),
  ciphertext bytea NOT NULL, nonce bytea NOT NULL CHECK(octet_length(nonce)=12), tag bytea NOT NULL CHECK(octet_length(tag)=16),
  key_version integer NOT NULL CHECK(key_version>=1), key_last4 text NOT NULL CHECK(char_length(key_last4)<=4),
  created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id), CHECK(NOT enabled OR (approval_version>0 AND approval IS NOT NULL))
);
CREATE TABLE ai_models (
  guild_id text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), provider_id uuid NOT NULL,
  remote_model_id text NOT NULL CHECK(char_length(remote_model_id) BETWEEN 1 AND 128),
  tier text NOT NULL CHECK(tier IN ('FAST','BALANCED','ADVANCED')),
  capabilities jsonb NOT NULL CHECK(jsonb_typeof(capabilities)='object'),
  context_limit integer NOT NULL CHECK(context_limit BETWEEN 1 AND 10000000),
  output_limit integer NOT NULL CHECK(output_limit BETWEEN 1 AND 10000000),
  input_price_micro_usd_per_million bigint NOT NULL CHECK(input_price_micro_usd_per_million BETWEEN 0 AND 1000000000000),
  output_price_micro_usd_per_million bigint NOT NULL CHECK(output_price_micro_usd_per_million BETWEEN 0 AND 1000000000000),
  price_version integer NOT NULL DEFAULT 1 CHECK(price_version>=1),
  version integer NOT NULL DEFAULT 1 CHECK(version>=1), concurrency integer NOT NULL CHECK(concurrency BETWEEN 1 AND 4),
  rpm integer NOT NULL CHECK(rpm BETWEEN 1 AND 1000000),tpm integer NOT NULL CHECK(tpm BETWEEN 1 AND 100000000),
  embedding_dimensions integer CHECK(embedding_dimensions BETWEEN 1 AND 8192), enabled boolean NOT NULL DEFAULT false,
  PRIMARY KEY(guild_id,id),UNIQUE(guild_id,provider_id,remote_model_id),
  FOREIGN KEY(guild_id,provider_id) REFERENCES ai_providers(guild_id,id) ON DELETE CASCADE
);
CREATE TABLE ai_routes (
  guild_id text NOT NULL, task_type text NOT NULL CHECK(task_type IN ('chat','moderation','report','summary','admin','embedding','evaluation','probe')),
  priority integer NOT NULL CHECK(priority BETWEEN 0 AND 100),model_id uuid NOT NULL,
  config_version integer NOT NULL CHECK(config_version>=1),enabled boolean NOT NULL DEFAULT false,
  PRIMARY KEY(guild_id,task_type,priority), UNIQUE(guild_id,task_type,model_id),
  FOREIGN KEY(guild_id,model_id) REFERENCES ai_models(guild_id,id) ON DELETE CASCADE
);
CREATE TABLE ai_admissions (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE, id text NOT NULL,
  request_id text NOT NULL CHECK(char_length(request_id) BETWEEN 1 AND 128),
  user_id text, provider_id text NOT NULL, task text NOT NULL,
  attempt integer NOT NULL CHECK(attempt BETWEEN 0 AND 2),price_version integer NOT NULL CHECK(price_version>=0),
  started_at timestamptz NOT NULL, deadline_at timestamptz NOT NULL CHECK(deadline_at>=started_at),
  estimated_tokens integer NOT NULL CHECK(estimated_tokens>0), charged_micro_usd bigint NOT NULL CHECK(charged_micro_usd>=0),
  status text NOT NULL CHECK(char_length(status)<=32), input_tokens integer CHECK(input_tokens>=0),output_tokens integer CHECK(output_tokens>=0),
  cached_tokens integer CHECK(cached_tokens>=0),settled_at timestamptz,
  PRIMARY KEY(guild_id,id), UNIQUE(guild_id,request_id,attempt)
);
CREATE INDEX ai_admission_time_idx ON ai_admissions(started_at);
CREATE INDEX ai_admission_scope_idx ON ai_admissions(guild_id,user_id,started_at);
CREATE INDEX ai_admission_provider_idx ON ai_admissions(guild_id,provider_id,started_at);
CREATE INDEX ai_admission_active_idx ON ai_admissions(deadline_at) WHERE status='reserved';

CREATE TABLE memory_consents (
  guild_id text NOT NULL,user_id text NOT NULL, notice_version text NOT NULL,enabled boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK(version>=1),updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,user_id),FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE user_preferences (
  guild_id text NOT NULL,user_id text NOT NULL,key text NOT NULL CHECK(key IN ('preferred_name','language','tone','alias')),
  value text NOT NULL CHECK(char_length(value) BETWEEN 1 AND 100),normalized_value text NOT NULL,
  visibility text NOT NULL DEFAULT 'self' CHECK(visibility IN ('self','guild')),confirmed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,user_id,key),FOREIGN KEY(guild_id,user_id) REFERENCES memory_consents(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX user_preference_alias_idx ON user_preferences(guild_id,normalized_value) WHERE key IN ('preferred_name','alias') AND visibility='guild';
CREATE TABLE memory_candidates (
  guild_id text NOT NULL,user_id text NOT NULL, token_hash text NOT NULL, key text NOT NULL CHECK(key IN ('preferred_name','language','tone','alias')),
  value text NOT NULL CHECK(char_length(value) BETWEEN 1 AND 100),source_turn_id text NOT NULL,consent_version integer NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(guild_id,token_hash),FOREIGN KEY(guild_id,user_id) REFERENCES memory_consents(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX memory_candidate_expiry_idx ON memory_candidates(expires_at);
CREATE TABLE knowledge_documents (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,id uuid NOT NULL DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK(char_length(title) BETWEEN 1 AND 200),
  body text NOT NULL CHECK(char_length(body)<=100000),source text NOT NULL CHECK(char_length(source)<=500),license text NOT NULL CHECK(char_length(license)<=500),
  access_scope jsonb NOT NULL CHECK(jsonb_typeof(access_scope)='object'),version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','archived')),allow_embedding boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id)
);
CREATE TABLE knowledge_chunks (
  guild_id text NOT NULL,document_id uuid NOT NULL,document_version integer NOT NULL, ordinal integer NOT NULL CHECK(ordinal>=0),
  text text NOT NULL CHECK(char_length(text) BETWEEN 1 AND 6000),content_hash text NOT NULL,
  embedding_model text,embedding_version text,embedding_dimension integer,embedding jsonb,
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple',text)) STORED,
  PRIMARY KEY(guild_id,document_id,document_version,ordinal),
  FOREIGN KEY(guild_id,document_id) REFERENCES knowledge_documents(guild_id,id) ON DELETE CASCADE,
  CHECK((embedding IS NULL AND embedding_model IS NULL AND embedding_version IS NULL AND embedding_dimension IS NULL) OR
    (embedding IS NOT NULL AND embedding_model IS NOT NULL AND embedding_version IS NOT NULL AND embedding_dimension BETWEEN 1 AND 8192))
);
CREATE INDEX knowledge_fts_idx ON knowledge_chunks USING gin(search_vector);
CREATE TABLE knowledge_document_revisions (
  guild_id text NOT NULL,document_id uuid NOT NULL,version integer NOT NULL CHECK(version>=1),
  title text NOT NULL,body text NOT NULL,source text NOT NULL,license text NOT NULL,access_scope jsonb NOT NULL,allow_embedding boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,document_id,version),
  FOREIGN KEY(guild_id,document_id) REFERENCES knowledge_documents(guild_id,id) ON DELETE CASCADE
);
CREATE TABLE knowledge_document_drafts (
  guild_id text NOT NULL,document_id uuid NOT NULL,base_version integer NOT NULL CHECK(base_version>=1),draft_version integer NOT NULL DEFAULT 1 CHECK(draft_version>=1),
  title text NOT NULL,body text NOT NULL,source text NOT NULL,license text NOT NULL,access_scope jsonb NOT NULL,allow_embedding boolean NOT NULL,
  PRIMARY KEY(guild_id,document_id),FOREIGN KEY(guild_id,document_id) REFERENCES knowledge_documents(guild_id,id) ON DELETE CASCADE
);
CREATE TABLE rule_versions (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,version integer NOT NULL CHECK(version>=1),
  status text NOT NULL CHECK(status IN ('draft','active','archived')),rules jsonb NOT NULL CHECK(jsonb_typeof(rules)='array'),
  created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,version)
);
CREATE UNIQUE INDEX rule_active_idx ON rule_versions(guild_id) WHERE status='active';
CREATE TABLE personalities (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,version integer NOT NULL CHECK(version>=1),
  status text NOT NULL CHECK(status IN ('draft','active','archived')),settings jsonb NOT NULL CHECK(jsonb_typeof(settings)='object'),
  created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,version)
);
CREATE UNIQUE INDEX personality_active_idx ON personalities(guild_id) WHERE status='active';
CREATE TABLE prompt_versions (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,task text NOT NULL,version integer NOT NULL CHECK(version>=1),
  template text NOT NULL CHECK(char_length(template)<=10000),hash text NOT NULL,status text NOT NULL CHECK(status IN ('draft','active','archived')),
  created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,task,version)
);
CREATE UNIQUE INDEX prompt_active_idx ON prompt_versions(guild_id,task) WHERE status='active';
CREATE TABLE evaluation_runs (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,id uuid NOT NULL DEFAULT gen_random_uuid(),
  dataset_version text NOT NULL, fingerprint text NOT NULL,category text NOT NULL,metrics jsonb NOT NULL,
  actual_provider boolean NOT NULL DEFAULT false,approval_status text NOT NULL DEFAULT 'draft' CHECK(approval_status IN ('draft','approved','revoked')),
  approved_by text,approved_at timestamptz,started_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id), CHECK(approval_status<>'approved' OR (actual_provider AND approved_by IS NOT NULL AND approved_at IS NOT NULL))
);
CREATE TABLE feedback_records (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),case_id uuid,error_category text NOT NULL,
  staff_outcome text NOT NULL CHECK(staff_outcome IN ('correct','false_positive','false_negative','uncertain')),
  expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id),FOREIGN KEY(guild_id) REFERENCES guilds(id) ON DELETE CASCADE
);
