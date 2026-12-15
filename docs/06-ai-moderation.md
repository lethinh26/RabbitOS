# Context-aware moderation (Vietnamese)

Goal: interpret actual context, not punish keywords. Separate detection, semantic classification, policy decisions and execution. Default disabled until setup; shadow mode until evaluated and owner approved.

## Five layers

| Layer | Processing | AI |
|---|---|---|
| L0 | Rule checks: rate window, repeated text hash/SimHash, mentions, URL host allow/deny, counting, XP farming | no |
| L1 | Unicode normalization, Vietnamese/teencode dictionary, Aho-Corasick/regex, ambiguous term detection, targeting/reply and dispute signals | no |
| L2 | Group related targets and retrieve permitted context | no |
| L3 | Fast model classifies each target against versioned guild rules | yes if risk/ambiguity |
| L4 | More context, approved stronger model, staff review | conditional |

Keep original evidence only where needed; normalized copy is not evidence. Unicode NFKC/casefold, map common repeated symbols/zero width for detection, retain diacritics and alternate comparison form, word boundary awareness (avoid matching substrings). Local detectors produce signals not semantic conviction. Optional lightweight NLP classifier later after synthetic benchmark; no training from Discord messages. Detect spam via configured thresholds (e.g. >6 messages/5s, >4 identical/30s, >5 mentions/message: proposed defaults, tune/allowlist bots and channels); rule-specific action. No broad scanning of DMs.

## Risk routing initial heuristic

`score=clamp(30*keyword +20*targeted +25*conflict +15*repeated +10*ambiguous -20*benign,0,100)` where indicators boolean. >=70 urgent queue; 25-69 batch; <25 no LLM unless ambiguity/other explicit review trigger; do not suppress possible high severity due to benign pattern. Risk is priority, not probability or conviction. Explicit report, credible serious harm signals and known ambiguity can override score. Use exact safe FAQ/terminology rules only if sufficient context; `dm` alone ambiguous, do not punish. Test non-profane harassment, coded insults, quotes, satire and mixed languages. Avoid scoring identity, inferred relationships or past punishments when judging current message. Measure missed cases with synthetic tests and approved reports, not indiscriminate audit of raw chat.

## Batching and context

Normal moderation batch 3-5s max, 10 target messages/request, 10-25 prior relevant messages, 1500-3000 input tokens. Key by guild/channel/thread and incident linkage; do not merge unrelated disputes across channels. Prioritize quoted/replied message, thread, adjacent context, explicitly linked case; fetch only needed authorized channel refs, no full history. Urgent review enqueue immediately, staff notified with minimal necessary details. Use per-message target ID/revision and actor label; classify each separately. If too many targets split preserving relevant context. Before any action check latest content revision, deleted status, rules and actor/target permissions. Edits invalidate previous decisions; no duplicate warnings on same incident unless explicit policy and staff review.

Example cases (synthetic): `dm toi di` following request to send username = Discord direct message; `dm game lag qua` general frustration -> depends on written rule; `dm may ngu the` targeted insult if rule forbids; quoting insults to report not automatically violation; `ban ay bao dm toi` ambiguous -> additional context/review; no context -> abstain rather than guess. A case may include gaming context only if linked by message link/thread/case evidence, permissions checked.

## Verdict schema and policy

Model returns `decisions[]` one per requested ID with revision, `verdict: allowed|violation|uncertain`, `category`, `severity: none|low|medium|high`, `rule_id|null`, `evidence_message_ids[]`, short reason, `needs_more_context`. Reject unknown IDs, hallucinated rule IDs, mismatched revisions, missing entries, duplicates, unsupported severity, excessive text. Model never outputs punishment duration or direct commands. Staff sees evidence links, model/prompt/rule revision and uncertainty; no confidence percentage unless measured/calibrated.

| Mode | Semantic outcome |
|---|---|
| off | no semantic calls; explicit user reports available |
| shadow | analysis only; no user-facing warning/role changes |
| assist | create staff review case; staff explicitly approves |
| guarded_auto | only validated low-risk categories after precision/recall and owner gate; policy-derived warning, no severe auto action |

Deterministic violations can trigger configured proportional local rule action; respect staff exemptions, role hierarchy and review rights. Severe or uncertain semantic action requires staff confirmation. Policy Engine uses active warnings ONLY after verified violation to compute consequence. No automatic bans/kicks or indefinite jail from AI; high-impact natural-language actions preview/confirm. Warn idempotent per case/source. Report duplicate links same incident, no double sanction. Appeal route and audit available. No model direct access to Discord token or unrestricted tools. If model invalid/offline, no semantic punishment; staff review or skip low priority with recorded reason.

## Example rule structure

`rule_id, version, title, definition, allowed_examples[], violation_examples[], scope(channelIds), exceptions, severity, action_policy_id, enabled`. Admin preview/test, publish version, rollback, invalidate cache. Explicitly define difference between profanity in general and personal abuse; do not encode protected traits as risk. Policy precedence guild defaults -> narrower channel override (cannot weaken required platform/security rules). UI supports per-channel exclusions and shadow/review controls.
