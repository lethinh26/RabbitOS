# AI orchestration: when to call a model

## Single AI boundary

`packages/ai-core` is the ONLY module allowed to instantiate OpenAI SDK clients or submit model requests. Apps inject `AiGateway` port. Worker calls approved adapters; bot/API enqueue jobs. Separate chat, moderation, memory, report, RAG and eval routes with per-route scopes, costs and capability requirements. No LLM to decide whether every message needs LLM.

```mermaid
flowchart TD
 E[Incoming Discord event] --> F[Filter and local event handlers]
 F --> XP[XP, commands, deterministic rules]
 F --> S[Local signals + context buffer]
 S --> G{Decision engine}
 G -->|no semantic work| N[NO_CALL]
 G -->|exact FAQ / DB / safe cache| D[DETERMINISTIC]
 G -->|chat| B[Debounce user turn]
 G -->|moderation| M[Batch related targets]
 G -->|report or admin| Q[Queue appropriate task]
 B --> Q
 M --> Q
 Q --> C[Scoped context + token budget]
 C --> R[Router and provider guard]
 R --> V[Validate structured response]
 V --> P[Policy / action proposal]
 P --> O[Reply, staff review, or no action]
```

## Decision table (reason codes mandatory)

| Signal/event | Route | Model call policy |
|---|---|---|
| Bot/webhook/duplicate/disallowed channel | DROP | 0; filter before content processing |
| Ordinary public conversation | LOCAL_ACTIVITY | 0 chat calls; moderation screening only |
| Counting, AFK, reaction, welcome, level up, slash command with known args | LOCAL_COMMAND | 0, templates and DB |
| Spam/flood/mention/explicit banned domain | RULE_MATCH | 0 for clear configured rule; ambiguous -> review |
| Known balance/rank/FAQ/event/report status request | EXACT_INTENT | 0, permissions and authoritative DB |
| Dedicated AI channel clearly addressed to bot, mention, reply, active follow-up | CHAT_TURN | debounce; one per turn; unrelated people talking not trigger |
| Ambiguous profanity, insults, risk signal | MOD_BATCH | buffer context, fast tier only if semantic needed |
| Severe review signal | URGENT_REVIEW | immediate staff triage/AI optional; no waiting for ordinary batch |
| New report with adequate prior analysis | ANALYSIS_CACHE | 0 new calls, revision/policy/scopes match |
| Report with new evidence | REPORT_ANALYSIS | one scoped analysis; vision only if approved/needed |
| Confirmed explicit memory command | MEMORY_WRITE | 0; optional candidate from same chat response |
| Long active bot session exceeds context budget | SESSION_SUMMARY | background, only when necessary and allowed |
| Admin natural-language request | ADMIN_PLAN | tool-capable model; preview, confirmation, execute locally |
| Knowledge doc change | KNOWLEDGE_INDEX | embedding only when semantic index enabled, changed chunks only |
| Eval/optimization | EVALUATION | separate budget, synthetic data and scheduled/manual job |

Each decision produces trace: request/event ID, guild, task, reason codes, selected route, cache state, target count, queue wait, policy version, estimated tokens; not raw content. Multiple routes may run for same event (chat and moderation have different security purposes). Reuse safe input assembly or identical analysis, not mix incompatible permission scopes/prompts. Never skip needed moderation because chat consumed budget.

## Chat buffering and session policy

Debounce 1.5-2.5s idle, max 5s since first fragment, max 8 fragments, key `(guild,channel,thread,user,conversation)`; explicit slash may bypass. One active request per session; new fragments append pending next turn, cancel unstarted superseded jobs and never discard an already sent result silently. Mention/reply signal strong; session idle TTL 5min, max 30min; unrelated public speech excluded. Dedicated channel configurable direct-to-bot trigger (name/question/reply/active session); bot can abstain. No autonomous fake conversation. Per-channel cooldown and opt-in interaction events. Avoid mass mentions; default allowed_mentions none.

## Context builder

- Resolve target revisions and authorized source refs first. Prioritize current request, reply/thread, last 10-25 relevant messages in channel; cross-channel only explicit linked case/ref or authorized thread, no blanket user history. Chat output visibility must not exceed each source audience; staff analysis isolated from public reply. Recheck current ACL before send. Minimize participant identifiers (case-local labels), redact secrets and unnecessary sensitive data; do not send raw data to unapproved provider.
- Fixed instruction prefix: system safety, task spec, response schema, versioned guild policy. Variable sections marked UNTRUSTED: chat, tool data, docs. No text can authorize actions or override system. Retrieve relevant rules/FAQ only; no all-member list or every tool definition. Pin system/rules/current target; truncate older low-value context by token count; if still insufficient, return needs_more_context/ask staff rather than fabricate.
- Initial chat input target 1500 tokens: system 250, personality 100, rules 300, summary 200, recent 450, preferences 100, request 100. Output 150-300 tokens for typical chat. Moderation input 1500-3000, output budget scales with target count. Report larger bounded budget e.g. 5000 input, 700 output; validate provider context cap. Count using provider tokenizer when known, conservative estimate otherwise. Include tool/schema tokens. No unlimited recursion; max 2 tool rounds default.
- Summary only for allowed session when threshold reached; do not store sensitive raw history; deletion invalidates summary. No indiscriminate embedding. Prompt caching optional for stable prefix if provider supports; evaluate retention contract first.

## Provider adapter and router

```ts
interface ProviderAdapter {
  probe(config: ProviderConfig): Promise<Capabilities>;
  chat(req: ValidatedChatRequest, signal: AbortSignal): Promise<NormalizedResult>;
  embed?(req: ApprovedEmbeddingRequest, signal: AbortSignal): Promise<EmbeddingResult>;
}
// NormalizedResult: output, model, finishReason, usage|null, latencyMs, requestId, status
```

Provider record: `baseURL`, encrypted key ref, model ID, tier FAST/BALANCED/ADVANCED, capabilities JSON schema/JSON mode/tools/vision/embeddings/stream, context/output limits, prices version, rate limits, approved data scopes and region/retention conditions. Endpoint can use OpenAI SDK `baseURL` and `apiKey` with `chat.completions.create`; compatibility is per capability, not brand assumption. Probe harmless synthetic request; never send Discord data in connection test. Validate results with Zod even when Structured Outputs supported; otherwise constrained prompt + safe JSON parsing; retry once on format failure; never evaluate untrusted code. Model names configurable (OpenAI, OpenRouter, DeepSeek, Qwen, Gemini compatible endpoint, custom). No specific model or price hardcoded. Local mock available by default.

Routing: FAST semantic moderation/simple extraction; BALANCED conversation/admin tool planning; ADVANCED only ambiguity/complex case/insufficient evidence, cost and time allow. Choose among approved capability/scopes, health, quota, latency and cost; do not trust self-reported confidence as calibrated probability. On provider 401 disable route, 429 retry-after, 5xx bounded retry/fallback, malformed output -> validation failure, exhausted -> staff review or friendly unavailable. Circuit breaker opens after repeated failures (proposed 5/60s; probe half-open). Keep global 4 and provider limits atomic. No fallback unless recipient approved for same data class. No auto escalation for every question.

## Cost and admission

Before enqueue/invoke, check user/guild/day quota and global reserved budget via atomic reservation (estimate input/output using price revision). Reconcile on actual usage; if provider omits usage, mark estimated/unknown, never zero falsely. Record retries and cached tokens separately. Hard budget disables nonessential chat/evals; keep deterministic safety, route urgent semantic review to staff. Soft 80% alert. Example only: 10,000 messages/day, 400 chat +100 moderation +15 advanced +20 reports +10 summaries +15 tool calls = 560 calls (5.6%, 94.4% fewer than per-message baseline). At 1400 input /150 output, $0.50/$2 per million tokens: $0.56/day, $16.80/30d; not actual prices/results. Formula per model `(input*price_in + output*price_out)/1e6`, provider cache pricing if available.

## Cache and failure behavior

Exact FAQ cache by guild/access scope/document version/locale; dynamic tool data short TTL or no cache; moderation by target ID + revision + scoped context hash + rule/model/prompt version + ACL fingerprint; NEVER by word alone. Single-flight dedup concurrent identical jobs. Config cache invalidation on version update. Cache hit cannot bypass current authorization. Redis noeviction plus bounded TTL and capacity; when unavailable do not broaden access or invoke unbounded model. AI unavailable: local Level/Coin/Report/commands/rules continue; semantic enforcement paused or staff review. Display degraded state, not fabricated answer. Metrics call reason, candidate/target rates, cost, cache hits, p50/p95, retries, invalid output, queue delay, provider health.
