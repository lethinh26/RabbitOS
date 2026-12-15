---
name: rabbit-ai-integration
description: Implement model adapters, AI call decisions, chat buffering, moderation, memory, RAG, learning and structured outputs while minimizing remote calls and data.
---

# AI integration rules

Read `docs/05-ai-orchestration.md`, `06-ai-moderation.md`, `07-chat-memory-knowledge.md`, `08-learning-evaluation.md`, `18-prompts-and-model-contracts.md`, `14-security-privacy.md` in repository docs.

1. Make local route decision before provider call. Zero model for ordinary public chat/XP/Coin/rules/known commands; explicit chat debounce 2s/max5s/8 fragments; mod batch 4s/max10 targets, urgent staff queue immediate. Do not call LLM to decide every message. Record reason codes and call counters.
2. Scope context to guild/channel/thread/session and authorized linked evidence. No broad history, personal profiles or embedding all chat; no raw prompt logs. Verify permission and revision before provider and before output. Redact sensitive input and disable unapproved provider/fallback.
3. Use ONLY central AI gateway, capability probes, FAST/BALANCED/ADVANCED route, global concurrency4, per-provider limits, budgets, timeout/retry/circuit. Prefer exact FAQ/DB or cache with version and ACL before AI. No model-specific hardcode.
4. Use strict typed response schema, validate IDs/revisions/rules, reject invalid/uncertain output for enforcement. Model proposes, policy/action executor decides. No direct Discord token or write tools on chat. Default semantic shadow mode, severe actions human-confirmed.
5. Memory explicit opt-in/confirmation and deletion; use same chat call for optional candidate, no passive extraction. Learning uses synthetic labeled evals and permitted aggregate feedback; never train on Discord API message content absent express permission.
6. Test mock call counts, batching, ambiguity, 429/timeout, schema injection, cross-tenant/private context, budget exhaustion and disabled provider. Actual semantic evaluation separately approved, not inferred from mocks.
