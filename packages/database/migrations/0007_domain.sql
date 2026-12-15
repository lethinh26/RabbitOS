-- Durable domain maintenance and bounded, consented reminders.
ALTER TABLE moderation_cases ADD COLUMN review_reason text CHECK(char_length(review_reason)<=2000);
ALTER TABLE warnings ADD COLUMN retention_redacted_at timestamptz;
CREATE INDEX warnings_expiry_due_idx ON warnings(expires_at) WHERE status='active' AND expires_at IS NOT NULL;
CREATE INDEX warnings_retention_due_idx ON warnings(COALESCE(revoked_at,expires_at)) WHERE status IN ('revoked','expired') AND retention_redacted_at IS NULL;
ALTER TABLE tickets ADD COLUMN retention_purged_at timestamptz;
CREATE TABLE event_reminders (
  guild_id text NOT NULL,event_id uuid NOT NULL,user_id text NOT NULL,
  due_at timestamptz NOT NULL,version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','queued','cancelled','sent','failed')),
  action_id uuid,sent_at timestamptz,updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,event_id,user_id),
  FOREIGN KEY(guild_id,event_id,user_id) REFERENCES event_registrations(guild_id,event_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,action_id) REFERENCES action_executions(guild_id,action_id) DEFERRABLE INITIALLY DEFERRED,
  CHECK(status NOT IN ('queued','sent','failed') OR action_id IS NOT NULL)
);
CREATE INDEX event_reminders_due_idx ON event_reminders(due_at,guild_id,event_id,user_id) WHERE status='pending';
-- Preserve only the opt-ins for events still in the future on upgrade.
INSERT INTO event_reminders(guild_id,event_id,user_id,due_at)
SELECT r.guild_id,r.event_id,r.user_id,GREATEST(now(),e.starts_at-interval '15 minutes')
FROM event_registrations r JOIN community_events e ON e.guild_id=r.guild_id AND e.id=r.event_id
WHERE r.reminder AND e.status='scheduled' AND e.starts_at>now();

-- Canonical incident keys must remain deduplicated when raw evidence refs expire.
-- Digests are scoped to the original guild/member/case and cascade on deletion.
CREATE TABLE incident_evidence_digests (
  guild_id text NOT NULL,target_user_id text NOT NULL,digest text NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$'),case_id uuid NOT NULL,
  PRIMARY KEY(guild_id,target_user_id,digest),
  FOREIGN KEY(guild_id,case_id,target_user_id) REFERENCES moderation_cases(guild_id,id,target_user_id) ON DELETE CASCADE
);
INSERT INTO incident_evidence_digests(guild_id,target_user_id,digest,case_id)
SELECT guild_id,target_user_id,encode(sha256(convert_to(channel_id||':'||message_id,'UTF8')),'hex'),case_id FROM incident_evidence_keys;
CREATE FUNCTION rabbit_incident_digest() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior uuid;
BEGIN
  INSERT INTO incident_evidence_digests(guild_id,target_user_id,digest,case_id)
    VALUES(NEW.guild_id,NEW.target_user_id,encode(sha256(convert_to(NEW.channel_id||':'||NEW.message_id,'UTF8')),'hex'),NEW.case_id)
    ON CONFLICT(guild_id,target_user_id,digest) DO NOTHING;
  SELECT case_id INTO prior FROM incident_evidence_digests
    WHERE guild_id=NEW.guild_id AND target_user_id=NEW.target_user_id AND digest=encode(sha256(convert_to(NEW.channel_id||':'||NEW.message_id,'UTF8')),'hex');
  IF prior IS DISTINCT FROM NEW.case_id THEN
    RAISE EXCEPTION 'Incident evidence already bound' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER rabbit_incident_digest_insert BEFORE INSERT ON incident_evidence_keys FOR EACH ROW EXECUTE FUNCTION rabbit_incident_digest();

CREATE TABLE xp_seasons (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 100),
  starts_at timestamptz NOT NULL,ends_at timestamptz NOT NULL,
  created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,id),CHECK(ends_at>starts_at AND ends_at<=starts_at+interval '366 days')
);
CREATE INDEX xp_seasons_window_idx ON xp_seasons(guild_id,starts_at,ends_at);
CREATE INDEX xp_transactions_period_idx ON xp_transactions(guild_id,occurred_at,user_id);
