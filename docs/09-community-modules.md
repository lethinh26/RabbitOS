# Community domain specifications

All operations use shared application use cases for web and Discord. No model for core arithmetic, permissions, state transitions or scheduled expiry. Guild-configured rules and feature flags. Every mutation audited and replay-safe.

## Leveling (R-10/11)

Defaults from legacy: +5 XP eligible message, 2s cooldown per guild/member, initial level 1, threshold `currentLevel*100`, carry surplus on crossing, +10 Coin each new level. New member starts 0 then first eligible message +5 (avoid legacy race). Ignore bots/webhooks/DM/prefix commands/disabled channels, duplicate events, spam/identical farming. Use Redis atomic NX TTL, DB unique source ID; edit/delete does not re-award. Rate and XP config versioned. Optional voice XP off: participation metadata only, no recording; require non-AFK and minimum participants, configured rule. Multipliers by role/channel default 1; deterministic rounding floor, max eligible role multiplier * channel multiplier, cap 5x proposed. Manual adjustment audited with reason and unique ID, no unintended reward unless explicit policy. Level rewards default replace previous rank role, not unrelated roles; map role IDs not names, validate hierarchy, reconcile when permissions restored. Milestone events + Coin same transaction; card/notification async.

| Level | Legacy rank |
|---:|---|
|5| Thỏ Đá |
|10| Thỏ Than |
|20| Thỏ Đồng |
|30| Thỏ Sắt |
|40| Thỏ Vàng |
|50| Thỏ Kim Cương |
|60| Thỏ Ruby |
|70| Thỏ Ngọc Lục Bảo |
|80| Thỏ Netherite |
|90| Thỏ Enchanted Netherite |

Rank card: SVG template -> Sharp PNG, avatar fallback, display alias if authorized, current level, correct XP bar `clamp(xp/(level*100),0,1)`, next rank, theme/background. Proposed render 960x360, level-up 960x360, 1 concurrency, safe escaped text, bounded images, no arbitrary URL in SVG. Member can customize colors/template, ping boolean; preview matches Discord output. Leaderboard all-time level/xp stable tie-breaker; weekly/monthly XP transaction sums, season separate score not lifetime. Paginate, honor visibility/data policy.

## Economy (R-12)

Virtual Rabbit Coin only, no real-money exchange or gambling. Wallet bigint and immutable ledger; no direct balance edit without ledger. Level +10, accepted eligible report +50 once, daily/event/quest/minigame rewards configurable and off until defined. `/daily` once per guild-local calendar day (timezone and unique date). `/shop` cosmetic backgrounds/titles/card effects; atomic debit/inventory, no negative balance or duplicate on retry, no privileged role purchases. Admin adjustment permission, reason and audit. Use exact DB balance; no LLM transaction authority.

## Report (R-13)

Input: accused member, reason, evidence (message context menu link or attachment, not arbitrary URL), anonymous boolean (default true proposed). Reject self-report, invalid/cross-guild evidence, excessive attachments, repeated abuse. Rate limit default 3 submissions/10min/member; detect same accused/target incident, allow additional evidence without duplicate reward. Report against staff route to owner; avoid reviewer conflict. Staff may report or use manual warn with evidence. Reporter identity restricted to designated staff; anonymous excludes public and accused, not absolute anonymity to operator. Clear notice. Receipt with case ID/status/appeal. Message evidence may substitute screenshot; preserve source revision and access.

```mermaid
stateDiagram-v2
 [*] --> PENDING
 PENDING --> IN_REVIEW
 PENDING --> REJECTED
 PENDING --> ACCEPTED
 PENDING --> WITHDRAWN
 IN_REVIEW --> ACCEPTED
 IN_REVIEW --> REJECTED
 IN_REVIEW --> NEEDS_INFO
 NEEDS_INFO --> IN_REVIEW
 ACCEPTED --> APPEAL_REVIEW
 REJECTED --> APPEAL_REVIEW
 APPEAL_REVIEW --> UPHELD
 APPEAL_REVIEW --> OVERTURNED
```

Use separate appeal records rather than mutate terminal history. Acceptance locks report/member; creates exactly one warning for unique confirmed incident, credits eligible 50 Coin once, checks daily cap, inserts audit/outbox. Concurrent accepts same result or conflict, no duplicate. Rejection requires reason, no reward/warn. Duplicate accepted incident links original case, no duplicate sanction/reward. Staff review shows evidence/context, rule, AI analysis version and uncertainty, prior case status; AI never accepts/rejects. Investigate/request info, assignment, filters and history. Update Discord embed with resolved status and disabled buttons; retain history. Receipt/outcome via configured private/ephemeral or consented DM; DM failure does not rollback. Appeal within proposed 7 days configurable, independent reviewer where possible; overturned warning revoked, jail reconciled, reward corrections via explicit compensating policy, never silent negative balance.

## Warn and Jail (R-14)

Warn requires permission, guild target, rule/version/reason, evidence, hierarchy/exemption checks. No model-created warn without policy. Active warning count excludes expired/revoked; default no expiry until owner chooses, necessity review required. User own warnlist/appeal; staff only evidence. Revocation audited. Every exact active count divisible by 5 creates default Jail duration=count minutes (5->5m,10->10m,15->15m), configurable mapping, no retroactive trigger on import/config change. Unique warning ID and milestone state; count transition under lock. If already jailed, proposed max(current_due,new_due), not sum, explicitly configurable. Manual jail choices 5m,15m,30m,1h,2h,5h,12h,1d,2d,7d; indefinite only owner/admin confirmation with explicit reason and review. No AI indefinite/high-impact actions.

Jail desired state requested -> applying -> active -> release_requested -> released / failed_review; due_at nullable indefinite. Snapshot only roles actually removed, add configured Jail role, remove configured Member role if allowed; do not strip unrelated roles. Verify effective channel restrictions/hierarchy in setup. Reconcile overdue jobs after restart; restore only roles actually removed that remain authorized, never regrant privilege revoked externally. Partial failure shown as pending/failed, retry/review. `/unjail` idempotent; scheduled and manual release race safe. Timeout/kick/ban separate permissioned tools with confirmation, not AI decision.

## Engagement modules

| Module | Required behavior |
|---|---|
| AFK | explicit set/clear; reply on mention only in enabled channel, cooldown; no sensitive reason by default |
| Counting | per-channel next integer, transactional sequence, optional alternate users; no AI |
| Welcome | configured channel template, no unsolicited DM |
| Interaction | hug/pet/avatar etc, opt-out/cooldown, user-initiated, no harassment or mass mention |
| Event/poll | create schedule/timezone, registration, opted-in reminders, status/cancel; deterministic tally |
| Giveaway | free virtual/approved reward, eligibility and transparent secure random draw, one entry/user, no paid wagering; idempotent claim |
| Ticket | private channel for requester and authorized staff, open/assign/close, retention/deletion; scoped AI FAQ/summary optional |
| Confession | optional, moderation before publication, do not expose author, policy/consent required |
| Trivia/minigame | state/scoring validated by code; AI draft content optional and reviewed; no direct reward from model |

Feature flags and settings per module. Prefix `*` compatibility optional adapter for known safe commands; Slash preferred. Do not preserve obsolete novelty APIs or unsafe legacy jokes automatically.
