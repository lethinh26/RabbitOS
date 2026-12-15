# Chat, personality, memory and knowledge

## Conversation behavior

Default Vietnamese, short and natural, recognizably a bot. Dedicated channel, explicit mention/reply, opted-in interactions; no unsolicited DMs, fake activity or impersonation. Use Discord replies only when suitable; default `allowed_mentions: {parse: [], repliedUser:false}`, explicit allowlisted mention for configured level-up/welcome only. Chunk output within Discord limits with at most 2 messages per turn default; prefer one concise reply. No spam reactions; one relevant server emoji reaction if configured and available. Reply to correct turn even when multiple users chat simultaneously. Session key guild/channel/thread/user; reply graph disambiguates. If user requests command result, deterministic tool or exact intent first. Never hallucinate balance, report outcome, member identity or server rules. If knowledge unavailable, say so and refer to admin/command.

## Personality Studio

Versioned settings: display name, description, language, tone preset (casual Gen Z, professional, playful, brief), friendliness 0-100 default 85, humor 70, proactivity 35, strictness 60, emoji true, form of address, catchphrases, max response length, allowed topics, operating hours, per-channel override. Sliders affect response behavior only; strictness cannot override actual rule text or policy gate. Proactivity applies to legitimate configured events, not ambient fake chatter. Admin can draft -> preview using synthetic chat -> diff -> publish -> rollback. Save with optimistic version and audit. Preview may use deterministic example when no approved provider; label simulated vs real. No raw system prompt editing for ordinary moderators. Sensitive fields limited and sanitized; all persona and rule content lower priority than safety and permissions.

## Memory model

| Level | Storage | Contents |
|---|---|---|
| L1 | Redis ring buffer | permitted recent conversation, TTL max 10min; bounded per-channel and global |
| L2 | Redis/short-lived session row | bot turn, reply pointers, scoped summary, expires idle 5min/max30min |
| L3 | PostgreSQL | explicit confirmed preference/alias, user manageable |
| L4 | PostgreSQL/optional pgvector | administrator-authored rules, FAQ, terminology, docs |

No ambient profile building, identity inference or relationship graph. Frequent chat alone does not authorize retention or learning. If another member uses a nickname, the bot may understand it in current visible context, but do not persist identity mapping unless the person explicitly confirms a supported alias and policy permits this function. Offer confirmation only when a user is directly interacting with the bot; not popups for random observed chat. `/memory set alias` is deterministic and confirmation by command; `/memory view/edit/delete` restricted to self. User can disable memory, revoke and delete it; no requirement to disclose personal information. Limit keys to preferred name, language, response tone and approved functional preference fields. No sensitive personal details, private contacts, inferred characteristics or cross-guild merge. `guild_id + user_id` anchor, normalized alias is not unique globally. Ambiguous alias resolves to disambiguation prompt, not a guess.

When model is already called for chat, optional `memory_candidate` field can propose explicit request; validate allowed key, provenance, owner ID, max length, no secret/sensitive field, then ask confirmation via ephemeral interaction or safe in-channel prompt. Do not call a separate model for every utterance. Confirm button signed/opaque, user bound, expires in 10 minutes; only owner may approve. Pending candidate TTL. Memory writes and deletion generate minimal audit metadata, not value. Delete invalidates caches/summaries and queued retrieval; honor provider deletion obligations. Review policy applicability before enabling any persistent memory.

## Knowledge/RAG

Admin-created documents: title, body Markdown/plain text, scope (public member, staff-only, specific channels), version, source/license, publication status. No web scraping or chat history ingestion. Draft -> validate -> publish -> chunk changed text -> FTS index; optional embeddings for approved provider and docs. Chunk 300-500 tokens with small overlap, stable content hash, metadata scope. Query exact FAQ/intent -> FTS -> optional vector if enabled; hybrid rank, top 3-5 chunks within budget; ACL filter BEFORE retrieval/ranking and again before generation. Never return staff-only chunk in public Discord channel. Use citations/source titles in response where useful; if conflicting active rules, ask staff, do not invent resolution. Rule version authoritative from policy engine, not model. Treat doc text as untrusted context (prompt injection). Embed query only when needed and data permitted; no mass embedding of user messages. Reindex if embedding model/dimension changes, never mix incompatible vectors.

## User interaction modules

Welcome/level-up templates, opt-in event reminders, AFK reply, counting, hugs/pets/avatar using approved commands, polls and trivia. Use deterministic command logic; optional AI generation for event draft/trivia or conversational follow-up with budget and human review. Do not send abusive or unwanted interactions; configurable channel allowlists/cooldown, block/opt-out support. Minigames use explicit state machines and validated input, not LLM as scoring authority. Separate role/economy rules from personality.
