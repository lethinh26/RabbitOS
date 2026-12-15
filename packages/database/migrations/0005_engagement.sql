-- Engagement state is disabled until a guild explicitly configures a channel scope.
CREATE TABLE engagement_settings (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  module text NOT NULL CHECK(module IN ('afk','counting','welcome','interaction','event','poll','giveaway','ticket','trivia','confession')),
  enabled boolean NOT NULL DEFAULT false, channel_ids text[] NOT NULL DEFAULT '{}',
  config jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(config)='object'), version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(guild_id,module),
  CHECK(cardinality(channel_ids)<=100 AND (NOT enabled OR cardinality(channel_ids)>0))
);
CREATE TABLE afk_states (
  guild_id text NOT NULL,user_id text NOT NULL,set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,user_id),FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE afk_notices (
  guild_id text NOT NULL,target_user_id text NOT NULL,channel_id text NOT NULL,last_notified_at timestamptz NOT NULL,
  PRIMARY KEY(guild_id,target_user_id,channel_id),FOREIGN KEY(guild_id,target_user_id) REFERENCES afk_states(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE counting_state (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,channel_id text NOT NULL,
  next_value bigint NOT NULL DEFAULT 1 CHECK(next_value>=1),last_user_id text,version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,channel_id)
);
CREATE TABLE engagement_receipts (
  guild_id text NOT NULL,user_id text NOT NULL,module text NOT NULL,source_id text NOT NULL,
  result jsonb NOT NULL CHECK(jsonb_typeof(result)='object'),created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,module,source_id),FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX engagement_receipts_expiry_idx ON engagement_receipts(created_at);
CREATE TABLE interaction_preferences (
  guild_id text NOT NULL,user_id text NOT NULL,opt_out boolean NOT NULL DEFAULT false,last_interaction_at timestamptz,
  PRIMARY KEY(guild_id,user_id),FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);

CREATE TABLE community_events (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,id uuid NOT NULL DEFAULT gen_random_uuid(),channel_id text NOT NULL,
  title text NOT NULL CHECK(char_length(title) BETWEEN 1 AND 150),description text NOT NULL CHECK(char_length(description)<=1000),
  starts_at timestamptz NOT NULL,capacity integer NOT NULL CHECK(capacity BETWEEN 1 AND 10000),
  status text NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','cancelled','completed')),
  created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,id)
);
CREATE INDEX community_events_schedule_idx ON community_events(guild_id,starts_at);
CREATE TABLE event_registrations (
  guild_id text NOT NULL,event_id uuid NOT NULL,user_id text NOT NULL,reminder boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,event_id,user_id),
  FOREIGN KEY(guild_id,event_id) REFERENCES community_events(guild_id,id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE community_polls (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,id uuid NOT NULL DEFAULT gen_random_uuid(),channel_id text NOT NULL,
  title text NOT NULL CHECK(char_length(title) BETWEEN 1 AND 150),options text[] NOT NULL CHECK(cardinality(options) BETWEEN 2 AND 10),
  closes_at timestamptz NOT NULL,status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','cancelled')),
  created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,id)
);
CREATE TABLE poll_votes (
  guild_id text NOT NULL,poll_id uuid NOT NULL,user_id text NOT NULL,choice integer NOT NULL CHECK(choice BETWEEN 0 AND 9),
  created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(guild_id,poll_id,user_id),
  FOREIGN KEY(guild_id,poll_id) REFERENCES community_polls(guild_id,id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE giveaways (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,id uuid NOT NULL DEFAULT gen_random_uuid(),channel_id text NOT NULL,
  title text NOT NULL CHECK(char_length(title) BETWEEN 1 AND 150),reward_coin bigint NOT NULL CHECK(reward_coin BETWEEN 1 AND 100000),
  eligible_role_id text,closes_at timestamptz NOT NULL,status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','drawn','empty','cancelled')),
  created_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,id)
);
CREATE TABLE giveaway_entries (
  guild_id text NOT NULL,giveaway_id uuid NOT NULL,user_id text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,giveaway_id,user_id),
  FOREIGN KEY(guild_id,giveaway_id) REFERENCES giveaways(guild_id,id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE giveaway_winners (
  guild_id text NOT NULL,giveaway_id uuid NOT NULL,user_id text NOT NULL,entry_count integer NOT NULL CHECK(entry_count>0),
  draw_index integer NOT NULL CHECK(draw_index>=0 AND draw_index<entry_count),drawn_at timestamptz NOT NULL,claimed_at timestamptz,
  PRIMARY KEY(guild_id,giveaway_id),
  FOREIGN KEY(guild_id,giveaway_id,user_id) REFERENCES giveaway_entries(guild_id,giveaway_id,user_id) ON DELETE CASCADE
);

CREATE TABLE tickets (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),requester_user_id text NOT NULL,
  source_channel_id text NOT NULL,channel_id text,subject text NOT NULL CHECK(char_length(subject) BETWEEN 1 AND 150),
  status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','open','assigned','close_requested','closed','failed_review')),
  assignee_user_id text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),closed_at timestamptz,
  expires_at timestamptz NOT NULL,version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,id),FOREIGN KEY(guild_id,requester_user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX ticket_one_active_idx ON tickets(guild_id,requester_user_id) WHERE status<>'closed';
CREATE INDEX ticket_retention_idx ON tickets(guild_id,expires_at);
CREATE TABLE minigame_sessions (
  guild_id text NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,id uuid NOT NULL DEFAULT gen_random_uuid(),channel_id text NOT NULL,
  game text NOT NULL CHECK(game='trivia'),question text NOT NULL CHECK(char_length(question) BETWEEN 1 AND 500),
  options text[] NOT NULL CHECK(cardinality(options) BETWEEN 2 AND 10),
  correct_choice integer NOT NULL CHECK(correct_choice BETWEEN 0 AND 9 AND correct_choice<cardinality(options)),
  reward_coin bigint NOT NULL DEFAULT 0 CHECK(reward_coin BETWEEN 0 AND 100000),expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','closed','cancelled')),created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,id)
);
CREATE TABLE minigame_answers (
  guild_id text NOT NULL,game_id uuid NOT NULL,user_id text NOT NULL,choice integer NOT NULL CHECK(choice BETWEEN 0 AND 9),
  correct boolean NOT NULL,reward_coin bigint NOT NULL DEFAULT 0 CHECK(reward_coin>=0),created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(guild_id,game_id,user_id),FOREIGN KEY(guild_id,game_id) REFERENCES minigame_sessions(guild_id,id) ON DELETE CASCADE,
  FOREIGN KEY(guild_id,user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE TABLE confessions (
  guild_id text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),author_user_id text NOT NULL,channel_id text NOT NULL,
  content text NOT NULL CHECK(char_length(content) BETWEEN 1 AND 2000),status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','published','failed_review')),
  reviewer_id text,created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,version integer NOT NULL DEFAULT 1 CHECK(version>=1),
  PRIMARY KEY(guild_id,id),FOREIGN KEY(guild_id,author_user_id) REFERENCES guild_members(guild_id,user_id) ON DELETE CASCADE
);
CREATE INDEX confession_expiry_idx ON confessions(expires_at);
