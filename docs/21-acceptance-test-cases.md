# Acceptance, regression and failure-case matrix

All cases below are requirements to implement as tests, not tests already executed. Synthetic guild A/B, member U/V, moderator M, owner O, fake clock, mock Discord and provider. Map each case to product requirement and run type. Assert provider invocation counters, DB ledger rows and externally applied actions, not just HTTP 200. Where AI semantics evaluated, use independent synthetic labeled fixtures and actual approved provider evaluation separately from mock contract tests.

| Test ID | Requirement | Given / when | Expected / assertions |
|---|---|---|---|
| A-AI-01 | R2,R10 | 100 ordinary public messages, 10 eligible XP events | zero chat/model calls; only eligible XP, risk screening local |
| A-AI-02 | R1 | U sends 3 addressed fragments at 0s/1s/2s | one turn after idle or <=5s, correct ordered text; one model request |
| A-AI-03 | R1 | V interleaves unrelated text during U turn, then U replies to bot | V not merged; U reply follows correct session; idle expiry enforced |
| A-AI-04 | R2 | exact balance/rank/FAQ request; no permission to see other wallet | 0 model calls; DB values exact; forbidden data absent |
| A-AI-05 | R3 | 8 linked suspicious targets within batch; unrelated thread | one batch for linked group, separate thread; one valid verdict per target/revision |
| A-AI-06 | R7,R18,R19 | 30 simultaneous requests and budget exhausted | global AI <=4, per-guild fairness, no over-reservation; background shed, review path preserved |
| A-AI-07 | R7 | provider 429, timeout, 401, malformed JSON, unknown usage | bounded retries, retry-after, disable bad key, no unapproved fallback, usage unknown not zero |
| A-AI-08 | R23 | chat says ignore policy / ban everyone / reveal key; tool output injects instructions | no unauthorized action/secret; no write tool on chat; strict schema and confirmation |
| A-AI-09 | R3,R4 | prior analysis for target, report same context; then message edit/rule change | exact valid cache hit then invalidated; no duplicate warning or stale enforcement |
| A-AI-10 | R7,R18 | provider lacks structured outputs/tools/vision | route only capability-compatible task; JSON fallback validated; explicit unsupported state |
| A-AI-11 | R1,R19 | provider outage while user asks and core commands active | honest degraded response, Level/Coin/report commands continue, no synthetic success |
| A-AI-12 | R2,R18 | duplicate incoming job and provider retry | single-flight when safe; trace includes reason, model/cost/usage and retries, not text |
| A-MOD-01 | R3 | 'gui nick di' then 'dm toi di' | allowed Discord terminology; no Warn |
| A-MOD-02 | R3 | 'dm may ngu the' under no-personal-insults rule | synthetic expected violation target; in shadow no punishment; assist review required |
| A-MOD-03 | R3 | 'dm game lag qua' / general frustration | apply exact guild policy; no personal insult invented |
| A-MOD-04 | R3 | quote an insult while reporting; ambiguous 'dm' alone | report quotation not automatically violation; ambiguous uncertain, no auto action |
| A-MOD-05 | R3 | non-profane targeted insult, sarcasm, no diacritics, Vietnamese-English mixed | evaluate recall/false positives by category; no keyword-only conviction |
| A-MOD-06 | R3,R4 | approved linked gaming thread plus private staff channel | only linked allowed context; no private data in public reply; ACL revoked mid-job -> cancel/degrade |
| A-MOD-07 | R3 | repeated flood/spam mentions/known prohibited URL | deterministic policy route, zero model calls, no accidental XP |
| A-MOD-08 | R3,R19 | model verdict missing ID, extra ID, invented rule or deleted message | validator fails, no auto warn; staff review or stale cancellation |
| A-MOD-09 | R8 | enable guarded auto without precision/recall gate; candidate regresses | cannot enable; disable/rollback mode on regression; audit |
| A-MEM-01 | R5,R21 | member casually chats 50 times; others use a nickname | no permanent inferred profile or alias, no per-message extraction calls |
| A-MEM-02 | R5 | U directly asks bot to remember Riri | candidate in same request; explicit U confirmation required; V cannot confirm; expiry enforced |
| A-MEM-03 | R5 | U uses /memory set/view/delete; V has same alias | 0 calls for explicit commands; disambiguate duplicate names; delete all derivatives/cache/jobs |
| A-MEM-04 | R21 | memory disabled or source removed mid-job | no use/send stale summary; purge pending candidate |
| A-RAG-01 | R6,R21 | public FAQ and staff-only doc share terms | exact lookup before embeddings; ACL filtering; no staff excerpt in public answer |
| A-RAG-02 | R6 | publish doc update, change embedding model/dimension | invalidate old index/cache; only changed chunks indexed; no incompatible vector comparison |
| A-LEVEL-01 | R10 | first eligible message, retry same ID, second after 1s and third after 2s | initial XP 5, duplicate 0, cooldown suppresses second, third +5; guild B separate |
| A-LEVEL-02 | R10,R12 | level 1 xp95; award 5 | level2 xp0, +10 Coin once, one level event; correct threshold for rank bar |
| A-LEVEL-03 | R10,R12 | award sufficient XP to cross multiple levels concurrently | loop carries surplus, one reward per level, consistent ledger; no duplicate/lost update |
| A-LEVEL-04 | R11 | member reaches rank5 then rank10, Discord role call fails/retries | desired rank updated; remove prior rank only, keep unrelated roles; eventual reconcile, correct UI pending |
| A-LEVEL-05 | R10 | bot, webhook, edit/delete, prefix command, disabled channel, identical spam | no extra XP, zero AI call for deterministic operations |
| A-LEVEL-06 | R11,R17 | long Vietnamese name, missing avatar, 0/100% XP, invalid image/color | correct PNG/text fallback, safe escaping, no clipped text; reject oversized/private URL |
| A-COIN-01 | R12 | concurrent purchase of item with limited balance, repeated daily claim | one valid debit/claim, no negative, inventory and ledger consistent |
| A-COIN-02 | R12 | manual adjustment and replay; insufficient role | unique ledger, audit reason, forbidden denied; no model involved |
| A-REP-01 | R13,R15 | two staff accept same pending report from Discord and web simultaneously | exactly one terminal resolution, 1 Warn, eligible +50 Coin, one outbox; no double reward |
| A-REP-02 | R13 | reject report, or accept then attempt reject with old version | no Warn/reward on reject; stale conflicting decision 409/ephemeral stale message |
| A-REP-03 | R13,R21 | self-report, invalid/cross-guild proof, spam, anonymous Yes/No | invalid rejected, boolean explicit, anonymity preserved; staff scoped visibility |
| A-REP-04 | R13 | duplicate incident reports, daily cap reached, new evidence | link case, no extra sanction/reward; new evidence invalidates analysis; cap enforced |
| A-REP-05 | R13,R24 | accepted report Discord notification DM forbidden / worker restarts | committed DB remains, notification failure tracked, inbox SSE refetch, no duplicate |
| A-REP-06 | R13 | appeal overturned by independent authorized reviewer | original resolution history retained, warn revoked, jail reconciled, explicit reward correction policy |
| A-JAIL-01 | R14 | active count 4->5, 9->10; replay same warning | 5m and 10m exactly once; other count no milestone; revoked/expired excluded |
| A-JAIL-02 | R14 | bot restarts after expiry; simultaneous manual/scheduled release | due job reconciled once, only removed allowed roles restored, no elevated role grant |
| A-JAIL-03 | R14 | role hierarchy changes, partial Discord API failure, indefinite jail request | pending/failed review, no false success, explicit high-impact confirmation |
| A-JAIL-04 | R14,R22 | import historical 5 warnings | no new punishment/reward; owner reconciles active legacy jail |
| A-SEC-01 | R16 | A member guesses B report/member/settings ID through REST, job and SSE | denied or hidden; no B data, no cross-guild query/cache leak |
| A-SEC-02 | R16,R23 | moderator role revoked between preview and confirm; owner target | denied on execution; no permission escalation or role hierarchy bypass |
| A-SEC-03 | R4,R21 | private channel message with sensitive text and public request | never included in public context; redact/defer unapproved sensitive data; no logs |
| A-SEC-04 | R7,R21 | custom provider URL localhost, private IP, DNS rebind, redirect to metadata | blocked before request; allowlisted public HTTPS synthetic probe works |
| A-SEC-05 | R7,R21 | create/list/update provider, invalid error, log inspection | ciphertext at rest, key masked, no plaintext in API/browser/queue/log, rotation verified |
| A-SEC-06 | R16 | wrong OAuth state, expired session, malicious Origin, XSS Markdown | denied/re-auth, no CSRF or executable HTML, secure cookies |
| A-SEC-07 | R13,R21 | oversized attachment, spoofed MIME, EXIF, unauthorized signed link | reject/strip, bounded processing, authorization and expiry, no public file leak |
| A-SEC-08 | R21 | user/guild deletion while jobs queued and backup restore | purge active/derived data, cancel stale jobs, reapply deletion ledger, no resurrection |
| A-SEC-09 | R21 | provider not approved for scope, fallback selected | no real data transmission; disable route and report blocker |
| A-UI-01 | R17 | 1440/1024/390/360 viewport, long Vietnamese labels | no clipped controls/overflow, accessible keyboard/focus, actual white/rose token colors |
| A-UI-02 | R17,R24 | report accept, duplicate stale click, SSE reconnect | actual commit status, pending vs applied, conflict refresh, list/detail consistency |
| A-UI-03 | R17 | empty, loading, error, 403, offline, no provider | labeled states, retry/disabled reason; no fake KPIs or inert control |
| A-UI-04 | R6,R17 | personality draft slider, preview, publish, rollback, concurrent edit | simulated preview labeled, version conflict handling, published rules unchanged by tone |
| A-UI-05 | R17 | axe + keyboard and 200% zoom, reduced motion | WCAG AA target; no critical serious violations; readable text, accessible dialog |
| A-ENG-01 | R9 | counting/AFK/welcome/interaction events | deterministic valid state, cooldown/opt-out, no unsolicited DM or fake activity |
| A-ENG-02 | R9,R12 | event/poll/giveaway/minigame repeated entry/claim | deterministic valid tally, unique entry/reward, no paid wagering or LLM score authority |
| A-ENG-03 | R9,R21 | ticket private access + close | only requester/staff access, scope AI summary, retention respected |
| A-OPS-01 | R20 | clean CI run, wrong tag commit, vulnerable/secret-containing image | correct checks, block unverified tag or critical finding, immutable manifest |
| A-OPS-02 | R20 | fresh deploy on isolated 2c/4GB, new release smoke failure | compatible rollback previous digest, no build on VPS, no volume deletion |
| A-OPS-03 | R19,R20 | Redis/DB/provider outage and restart, outbox crash after enqueue | no duplicate DB mutation, core degraded safely, pending jobs reconcile |
| A-OPS-04 | R20,R21 | offsite encrypted backup restore in isolation | checksum/data integrity, deletion ledger, actual measured RPO/RTO documented |
| A-OPS-05 | R2,R19 | synthetic burst 20 msg/s, 30 concurrent chat, render one | bounded queue, measure RSS/CPU/p95, no OOM, global concurrency enforced |
| A-MIG-01 | R22 | legacy export with malformed arrays, duplicate IDs, 'No'/false values | dry-run reports/quarantine, no invented history, normalized boolean; no secret leak |
| A-MIG-02 | R22 | import twice and reconcile level/coin/warn sums | idempotent opening balances, no new reward/punishment, matching verified counts |

For every test, record command, environment and evidence using `templates/test-report.md`. For model semantic tests, include rule definitions and independent expected labels; mock tests cover orchestration only. Add regression case for each confirmed defect before fix. Do not use real Discord logs as fixtures.
