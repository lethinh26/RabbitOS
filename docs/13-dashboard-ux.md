# Dashboard information architecture and screen specifications

AppShell groups: Workspace (Overview, AI Chat/Playground, Memory, Knowledge, Personality); Community (Leveling, Economy, Reports, Moderation, Events, Members, Tickets); System (AI Control Center/Models, Learning, Audit Log, System Monitor, Settings). Member view shows only own memory, rank/card, wallet, reports/appeals, permitted events; staff view is permission-filtered. Every route independently authorized. Guild switch resets query cache scope and SSE, confirms unsaved changes. Default Vietnamese with optional English; no hardcoded AI-generated marketing copy.

| Screen / route | Layout and key behavior |
|---|---|
| `/login`, `/setup` | clear Rabbit wordmark, one Discord sign-in; setup wizard: guild, permissions/intents, channels, staff roles, rules/notice, AI provider approval, test, enable modules; checklist and blockers |
| `/g/:id/overview` | restrained welcome header with status; 4 KPIs (members, activity, AI interactions, pending reports), 7/30d chart + event/activity feed, moderation inbox preview, date filter; no mock stats |
| `/g/:id/ai/chat` | left conversations/synthetic test scenarios, main chat, right collapsible model/trace panel; compare routes/latency/cost; safe sandbox (no real action), abort, retry; disclose if preview mock |
| `/g/:id/personality` | left sliders, style, xung ho, emoji and per-channel overrides; right live preview, version diff; draft/publish/rollback, no accidental activation |
| `/g/:id/memory` | member self opt-in, supported fields, confirmed timestamp, visibility, edit/delete/export request, clear explanation; staff no browse-all-profiles |
| `/g/:id/knowledge` | list title/scope/status/version, Markdown editor with preview, validation, publish/reindex states, rule links; warn private scopes, no chat ingest |
| `/g/:id/reports` | toolbar filters status/severity/channel/assignee, paginated list + detail pane; mobile separate route. Details: report ID, restricted identity, reason, evidence/context, AI analysis, rule/versions, audit timeline; sticky Accept/Reject/Investigate with review dialog and pending action state |
| `/g/:id/moderation` | case inbox, shadow vs assist mode banner, risk/verdict evidence IDs, rule match, ambiguous/abstain label; staff decision and appeal queue; rule editor and policy test panel |
| `/g/:id/leveling` | configuration XP/cooldown/multipliers/exclusions, reward role milestone ladder, leaderboard period filter, XP adjustment modal, Rank Card Studio and Level Up preview with theme selector/XP simulation; config draft/version |
| `/g/:id/economy` | own balance/ledger or staff authorized aggregates, reward rules, shop inventory, daily reward; purchase preview and confirmed receipt, admin adjustment reason |
| `/g/:id/events` | calendar/list, timezone, event form, registration, poll/giveaway settings, state and cancel confirmation; explicit opt-in reminders |
| `/g/:id/members` | permitted minimal membership metadata, search/pagination, role/level/warn actions only if permission; no inferred profile or relationship stats |
| `/g/:id/ai/control` | calls vs processed events, request reduction computed with defined denominator, actual spend/budget, queue wait, route breakdown, errors/latency/cache; per-route/model filters; no content logs |
| `/g/:id/ai/models` | provider list, masked key last4, approved scopes, capability badges, endpoint validation, test using synthetic input, health; route matrix FAST/BALANCED/ADVANCED, limits, budget, disable fallback |
| `/g/:id/ai/decisions` | metadata-only Decision Inspector: event/task ID, NO_CALL reason, batch count, token estimate/actual, model, cache, policy version, retry; filter/sample; no raw chat |
| `/g/:id/learning` | versioned draft changes, eval baseline/candidate results, precision/recall/confusion matrix with sample counts, synthetic label, reviewer approval and rollback |
| `/g/:id/audit` | searchable action timeline actor/action/resource/time/outcome, redacted before/after, request ID, permission-scoped export only if allowed |
| `/g/:id/system` | CPU/RAM/disk, queue/backlog, gateway/DB/Redis/worker heartbeat, provider degraded state, current release and backup status; metrics actual or unavailable |
| `/g/:id/settings` | channels, feature flags, staff permissions, notice/retention, rate limits, localization, policy versions, safe default/unsaved save UX |

## Wireframe (desktop report inbox)

```text
+-- Rabbit / guild selector -------------------- Search  User --+
| Workspace     | Reports                      [New report]    |
| Community     | [Pending] [Assigned] [Resolved]  [Filters]    |
|   Reports >   | +----------------+-------------------------+ |
|   Moderation  | | #0024 Pending  | Case #0024   Pending    | |
|   Leveling    | | reason summary | Rule / target / source  | |
|   Economy     | | #0023 Resolved | Evidence with access    | |
| System        | | ...            | AI: uncertain, why      | |
|   AI Control  | | pagination     | Timeline / staff notes   | |
|   Settings    | +----------------+ [Investigate] [Reject] [Accept]|
+---------------+------------------------------------------------+
```

No details leaked in list preview if reporter/evidence restricted. Accept modal includes exact rule, warning consequence and reward eligibility, target and current version, staff reason and confirm. UI never pretends AI analysis is fact. Show `No AI analysis`, `Pending`, `Uncertain`, `Needs more context`, `Provider unavailable` distinctly. Report status transitions update both surfaces via SSE and Discord embed edit.

## Wireframe (AI Control Center)

```text
[AI Control Center]   [24h / 7d / 30d] [Guild]
  Calls / eligible events | Input / output | Cost / budget
  Request distribution chart       Queue latency and depth
  Route matrix: Chat -> Balanced, Moderation -> Fast/Advanced
  Provider status and capability checks
  Decision Inspector: time, reason code, route, batch, latency
```

Use tooltip explaining metrics (calls/events may exceed 100% if retry/tool rounds, label denominator), actual reported usage vs estimate/unknown. Budget progress with reset timezone and hard/soft mode. No chart fabricated for empty state.

## Navigation and UX QA

Deep links preserve filters as query parameters; browser back works; destructive state changes require permission server-side. Skeleton matches layout; no full-screen spinner for every fetch. All forms use Zod/shared schemas; accessible keyboard, mobile and Vietnamese string tests. Use React Router loader/guard as convenience only, server is security boundary. TanStack Query keys include guild + access scope, invalidate on SSE. Error handling 401 login, 403 permission, 409 stale diff, 429 retry timing, 503 degraded. UI never stores provider key or OAuth token in localStorage; use secure session cookie. Detailed design rules in `12-rabbit-rose-design.md`.
