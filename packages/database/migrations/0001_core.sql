-- Core guild, authentication, community and transactional event schema.
CREATE TABLE guilds (
  id text PRIMARY KEY CHECK (id ~ '^[1-9][0-9]{0,19}$' AND id::numeric <= 18446744073709551615),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  active boolean NOT NULL DEFAULT true, locale text NOT NULL DEFAULT 'vi' CHECK (locale IN ('vi','en')),
  setup_state text NOT NULL DEFAULT 'pending' CHECK (setup_state IN ('pending','ready','blocked')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE guild_members (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id text NOT NULL CHECK (user_id ~ '^[1-9][0-9]{0,19}$' AND user_id::numeric <= 18446744073709551615),
  display_name text CHECK (char_length(display_name)<=200),
  role_ids jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(role_ids)='array'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','left')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,user_id)
);
CREATE TABLE guild_settings (
  guild_id text PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version>=1), settings jsonb NOT NULL CHECK (jsonb_typeof(settings)='object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE channel_settings (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  channel_id text NOT NULL CHECK (channel_id ~ '^[1-9][0-9]{0,19}$'),
  settings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings)='object'),
  version integer NOT NULL DEFAULT 1 CHECK (version>=1), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,channel_id)
);
CREATE TABLE staff_permissions (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  role_id text NOT NULL CHECK (role_id ~ '^[1-9][0-9]{0,19}$'),
  permission text NOT NULL CHECK (char_length(permission) BETWEEN 1 AND 100),
  PRIMARY KEY(guild_id,role_id,permission)
);
CREATE TABLE dashboard_sessions (
  session_hash text PRIMARY KEY, user_id text NOT NULL CHECK (user_id ~ '^[1-9][0-9]{0,19}$'),
  locale text NOT NULL DEFAULT 'vi' CHECK (locale IN ('vi','en')),
  issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  revoked_at timestamptz, oauth_token_refs jsonb,
  CHECK (expires_at>issued_at)
);
CREATE INDEX dashboard_sessions_expiry_idx ON dashboard_sessions(expires_at);
CREATE TABLE oauth_states (
  state_hash text PRIMARY KEY, binding_hash text NOT NULL, verifier text,
  return_to text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX oauth_states_expiry_idx ON oauth_states(expires_at);

CREATE TABLE member_levels (
  guild_id text NOT NULL, user_id text NOT NULL,
  level integer NOT NULL DEFAULT 1 CHECK (level>=1),
  xp bigint NOT NULL DEFAULT 0 CHECK (xp>=0),
  lifetime_xp bigint DEFAULT 0 CHECK (lifetime_xp>=0),
  lifetime_provenance text NOT NULL DEFAULT 'observed' CHECK (lifetime_provenance IN ('observed','reconstructed','unknown')),
  last_award_at timestamptz, version integer NOT NULL DEFAULT 1 CHECK (version>=1),
  PRIMARY KEY(guild_id,user_id),
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE,
  CHECK ((lifetime_xp IS NULL)=(lifetime_provenance='unknown'))
);
CREATE INDEX member_levels_rank_idx ON member_levels(guild_id,level DESC,xp DESC,user_id);
CREATE TABLE xp_transactions (
  guild_id text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), user_id text NOT NULL,
  source_event_id text NOT NULL, source_type text NOT NULL,
  amount bigint NOT NULL CHECK (amount<>0), level_before integer NOT NULL CHECK (level_before>=1),
  level_after integer NOT NULL CHECK (level_after>=1), occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id), UNIQUE(guild_id,user_id,source_event_id),
  FOREIGN KEY(guild_id,user_id) REFERENCES member_levels(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX xp_transactions_time_idx ON xp_transactions(guild_id,user_id,occurred_at);
-- Retain every admission decision (including a suppressed message), so an old retry cannot earn XP.
CREATE TABLE xp_admissions (
  guild_id text NOT NULL,user_id text NOT NULL,source_event_id text NOT NULL,
  awarded boolean NOT NULL,amount bigint NOT NULL CHECK(amount>=0),occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,user_id,source_event_id),
  FOREIGN KEY(guild_id,user_id) REFERENCES member_levels(guild_id,user_id) ON DELETE CASCADE,
  CHECK (awarded=(amount>0))
);
CREATE TABLE level_rewards (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE, level integer NOT NULL CHECK(level>=1),
  role_id text NOT NULL CHECK(role_id ~ '^[1-9][0-9]{0,19}$'),
  mode text NOT NULL DEFAULT 'replace' CHECK(mode IN ('replace','stack')), active boolean NOT NULL DEFAULT true,
  PRIMARY KEY(guild_id,level,role_id)
);
CREATE TABLE rank_card_settings (
  guild_id text NOT NULL,user_id text NOT NULL,template text NOT NULL DEFAULT 'classic',
  asset_ref text, accent_token text NOT NULL DEFAULT 'rose', ping_level_up boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY(guild_id,user_id),
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE wallets (
  guild_id text NOT NULL,user_id text NOT NULL,balance bigint NOT NULL DEFAULT 0 CHECK(balance>=0),
  version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,user_id),
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE coin_transactions (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),wallet_user_id text NOT NULL,
  delta bigint NOT NULL CHECK(delta<>0),reason text NOT NULL,source_type text NOT NULL,source_id text NOT NULL,
  idempotency_key text NOT NULL,balance_after bigint NOT NULL CHECK(balance_after>=0),occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id),UNIQUE(guild_id,idempotency_key),
  FOREIGN KEY(guild_id,wallet_user_id) REFERENCES wallets(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX coin_transactions_time_idx ON coin_transactions(guild_id,wallet_user_id,occurred_at DESC,id DESC);
CREATE TABLE economy_config (
  guild_id text PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
  daily_reward bigint NOT NULL DEFAULT 0 CHECK(daily_reward>=0)
);
CREATE TABLE daily_claims (
  guild_id text NOT NULL,user_id text NOT NULL,local_day date NOT NULL,amount bigint NOT NULL CHECK(amount>0),
  created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,user_id,local_day),
  FOREIGN KEY(guild_id,user_id) REFERENCES wallets(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE shop_items (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,item_id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,price bigint NOT NULL CHECK(price>=0),available boolean NOT NULL DEFAULT false,
  type text NOT NULL CHECK(type IN ('background','title','card_effect')),asset_ref text,
  PRIMARY KEY(guild_id,item_id)
);
CREATE TABLE inventory (
  guild_id text NOT NULL,user_id text NOT NULL,item_id uuid NOT NULL,quantity integer NOT NULL CHECK(quantity>0),
  acquired_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,user_id,item_id),
  FOREIGN KEY(guild_id,user_id) REFERENCES wallets(guild_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,item_id) REFERENCES shop_items(guild_id,item_id) ON DELETE RESTRICT
);

CREATE TABLE moderation_cases (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),target_user_id text NOT NULL,
  origin text NOT NULL CHECK(origin IN ('report','manual','semantic','deterministic','legacy')),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','dismissed','overturned')),
  channel_id text,rule_id text,rule_version integer,reviewer text,verdict text,severity text,
  created_at timestamptz NOT NULL DEFAULT now(),resolved_at timestamptz,version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,id),UNIQUE(guild_id,id,target_user_id),
  FOREIGN KEY(guild_id,target_user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE incident_evidence_keys (
  guild_id text NOT NULL,target_user_id text NOT NULL,channel_id text NOT NULL,message_id text NOT NULL,case_id uuid NOT NULL,
  PRIMARY KEY(guild_id,target_user_id,channel_id,message_id),
  FOREIGN KEY(guild_id,case_id,target_user_id) REFERENCES moderation_cases(guild_id,id,target_user_id) ON DELETE CASCADE
);
CREATE TABLE reports (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),reporter_user_id text NOT NULL,accused_user_id text NOT NULL,
  case_id uuid NOT NULL,reason text NOT NULL CHECK(char_length(reason) BETWEEN 1 AND 2000),anonymous boolean NOT NULL DEFAULT true,
  reporter_staff boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_review','needs_info','accepted','rejected','withdrawn')),
  reviewed_by text,resolution_reason text,rule_id text,assigned_to text,coin_awarded bigint NOT NULL DEFAULT 0 CHECK(coin_awarded>=0),
  warning_id uuid,version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),resolved_at timestamptz,
  PRIMARY KEY(guild_id,id),UNIQUE(guild_id,id,case_id),
  FOREIGN KEY(guild_id,reporter_user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,case_id,accused_user_id) REFERENCES moderation_cases(guild_id,id,target_user_id) ON DELETE CASCADE,
  CHECK(reporter_user_id<>accused_user_id)
);
CREATE INDEX reports_inbox_idx ON reports(guild_id,status,created_at DESC,id DESC);
CREATE INDEX reports_reporter_idx ON reports(guild_id,reporter_user_id,created_at DESC,id DESC);
CREATE TABLE report_evidence (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),report_id uuid,case_id uuid NOT NULL,
  evidence_type text NOT NULL DEFAULT 'message' CHECK(evidence_type IN ('message','attachment')),
  message_id text,channel_id text,revision bigint NOT NULL DEFAULT 0 CHECK(revision BETWEEN 0 AND 9007199254740991),
  storage_ref text,checksum text,expires_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id),
  FOREIGN KEY(guild_id,case_id) REFERENCES moderation_cases(guild_id,id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,report_id,case_id) REFERENCES reports(guild_id,id,case_id) ON DELETE CASCADE,
  CHECK((evidence_type='message' AND message_id IS NOT NULL AND channel_id IS NOT NULL) OR
    (evidence_type='attachment' AND storage_ref IS NOT NULL AND checksum IS NOT NULL))
);
CREATE INDEX report_evidence_case_idx ON report_evidence(guild_id,case_id);
CREATE INDEX report_evidence_expiry_idx ON report_evidence(expires_at);
CREATE TABLE warnings (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),user_id text NOT NULL,case_id uuid NOT NULL,
  report_id uuid,source_key text NOT NULL,rule_id text NOT NULL,rule_version integer NOT NULL CHECK(rule_version>=1),
  actor_id text NOT NULL,reason text NOT NULL,status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked','expired')),
  expires_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz,revoked_by text,revoke_reason text,
  PRIMARY KEY(guild_id,id),UNIQUE(guild_id,id,case_id),UNIQUE(guild_id,case_id),UNIQUE(guild_id,source_key),UNIQUE(guild_id,report_id),
  FOREIGN KEY(guild_id,case_id,user_id) REFERENCES moderation_cases(guild_id,id,target_user_id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,report_id,case_id) REFERENCES reports(guild_id,id,case_id) ON DELETE CASCADE
);
ALTER TABLE reports ADD CONSTRAINT reports_warning_fk FOREIGN KEY(guild_id,warning_id,case_id) REFERENCES warnings(guild_id,id,case_id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX warnings_active_idx ON warnings(guild_id,user_id,status,expires_at);
CREATE TABLE warning_milestones (
  guild_id text NOT NULL,user_id text NOT NULL,active_count integer NOT NULL CHECK(active_count>0),
  warning_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,user_id,active_count),UNIQUE(guild_id,warning_id),
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,warning_id) REFERENCES warnings(guild_id,id) ON DELETE CASCADE
);
CREATE TABLE report_reward_claims (
  guild_id text NOT NULL,report_id uuid NOT NULL,case_id uuid NOT NULL,reporter_user_id text NOT NULL,local_day date NOT NULL,
  amount bigint NOT NULL CHECK(amount>0),created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,case_id),UNIQUE(guild_id,report_id),
  FOREIGN KEY(guild_id,report_id,case_id) REFERENCES reports(guild_id,id,case_id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,reporter_user_id) REFERENCES wallets(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX report_reward_day_idx ON report_reward_claims(guild_id,reporter_user_id,local_day);
CREATE TABLE jail_records (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),user_id text NOT NULL,trigger_warning_id uuid,
  reason text NOT NULL,actor_id text NOT NULL,starts_at timestamptz NOT NULL DEFAULT now(),release_due_at timestamptz,
  manual_hold boolean NOT NULL DEFAULT false, manual_release_due_at timestamptz,
  status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','applying','active','release_requested','released','failed_review')),
  changed_roles jsonb NOT NULL DEFAULT '[]',version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  released_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id),UNIQUE(guild_id,trigger_warning_id),
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,trigger_warning_id) REFERENCES warnings(guild_id,id)
);
CREATE UNIQUE INDEX jail_one_active_idx ON jail_records(guild_id,user_id) WHERE status<>'released';
CREATE INDEX jail_due_idx ON jail_records(release_due_at) WHERE status IN ('requested','applying','active','failed_review') AND release_due_at IS NOT NULL;
CREATE TABLE jail_triggers (
  guild_id text NOT NULL,jail_id uuid NOT NULL,warning_id uuid NOT NULL,release_due_at timestamptz NOT NULL,
  PRIMARY KEY(guild_id,warning_id),
  FOREIGN KEY(guild_id,jail_id) REFERENCES jail_records(guild_id,id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,warning_id) REFERENCES warnings(guild_id,id) ON DELETE CASCADE
);
CREATE TABLE appeals (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),report_id uuid NOT NULL,appellant_user_id text NOT NULL,
  reason text NOT NULL CHECK(char_length(reason) BETWEEN 1 AND 2000),
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','upheld','overturned')),
  reviewer text,outcome_reason text,resolved_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id),
  FOREIGN KEY(guild_id,report_id) REFERENCES reports(guild_id,id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,appellant_user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX appeals_one_pending_idx ON appeals(guild_id,report_id,appellant_user_id) WHERE state='pending';

CREATE TABLE outbox_events (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  type text NOT NULL,schema_version integer NOT NULL DEFAULT 1 CHECK(schema_version>=1),entity_id text NOT NULL,
  actor jsonb NOT NULL,correlation_id uuid NOT NULL,causation_id uuid,occurred_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL DEFAULT '{}',status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','dispatching','published','failed','cancelled')),
  available_at timestamptz NOT NULL DEFAULT now(),attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  lease_token uuid,lease_until timestamptz,published_at timestamptz,
  PRIMARY KEY(event_id),UNIQUE(guild_id,event_id)
);
CREATE INDEX outbox_due_idx ON outbox_events(available_at,event_id) WHERE status IN ('pending','dispatching');
CREATE TABLE action_executions (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,action_id uuid NOT NULL DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL,action_type text NOT NULL,target text NOT NULL,desired_state jsonb NOT NULL,actor jsonb NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','executing','applied','failed','unknown','reconciled','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),lease_token uuid,lease_until timestamptz,
  external_result_ref text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,action_id),UNIQUE(guild_id,idempotency_key)
);
CREATE TABLE audit_logs (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_kind text NOT NULL,actor_id text NOT NULL,action text NOT NULL,resource_type text NOT NULL,resource_id text NOT NULL,
  request_id text NOT NULL,before_after jsonb NOT NULL DEFAULT '{}',outcome text NOT NULL,at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id)
);
CREATE INDEX audit_time_idx ON audit_logs(guild_id,at DESC,id DESC);
CREATE TABLE idempotency_records (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,actor_id text NOT NULL,key text NOT NULL,
  operation text NOT NULL,request_hash text NOT NULL,result jsonb,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,actor_id,key)
);
