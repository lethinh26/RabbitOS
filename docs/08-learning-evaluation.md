# Adaptive improvement and evaluation

No autonomous model weight changes, no fine-tuning from Discord API messages. Improve application via approved rules, prompts, knowledge, user-controlled preferences, routing and aggregate/de-identified feedback. Discord Developer Policy restricts training on API message content without express permission and restricts profiling and reuse. Treat feedback evidence as restricted case data for resolving that case, not raw training corpus. Generate fictional synthetic cases independently; do not simply copy private chat into fixtures. Do not use AI provider responses as training data unless terms permit.

## Feedback lifecycle

1. Staff sees proposed verdict/evidence in case inbox; chooses correct/false positive/false negative/uncertain and actual rule outcome. Restrict raw evidence access and retention.
2. Record error taxonomy (ambiguous abbreviation, missing context, quote, sarcasm, diacritics, rule ambiguity, false targeting, schema failure, privacy violation, latency). Aggregate or irreversibly de-identify permitted metrics before improvement use.
3. Create proposal: modify dictionary weights, policy examples, context budget, prompt or route. Versioned draft with author, reason and expected benefit. Never auto-publish.
4. Run deterministic regression suite and real-provider eval only in separately approved synthetic-data workflow. Compare frozen independent holdout dataset, baseline and candidate; no fitting to holdout. Staff reviews sampled synthetic errors and false negatives.
5. Publish with owner approval, shadow canary for one configured guild/category, rollback if safety/quality/cost regression. Version pin per job, revalidate active policy before enforcement.

## Metrics and gates

Precision TP/(TP+FP), recall TP/(TP+FN), FPR FP/(FP+TN), FNR FN/(TP+FN), macro-F1 by category, abstention rate, coverage, confusion matrix, appeal reversal rate, cost/request, p50/p95 latency, schema validity, context leakage rate. Separate local-gate recall from semantic-model accuracy; report denominators and uncertainty, not just aggregate accuracy. When no true positives, metric N/A. Track false positives on benign Discord terms and quotation, multilingual/no-diacritic/slang and indirect abuse. Do not estimate production recall only from flagged cases. Do not use model self-confidence as probability.

Proposed gate for a low-risk auto-warning category: >=95% precision and >=85% recall on independent labeled synthetic dataset with at least 100 positive and 100 negative cases per enabled category; show uncertainty intervals, zero cross-guild/private leakage in security tests, valid output >=99%, no critical regressions, staff review and owner explicit approval. Dataset may not represent real community; shadow validation and appeals remain mandatory. High severity never auto-punished by semantic AI. If gates unmet keep shadow/assist. If quality drops, disable guarded_auto and restore previous config pointer. Do not lower thresholds just to ship.

## Evaluation dataset format

Markdown example (implement JSONL test fixtures later):

```json
{"caseId":"vi-dm-001","source":"synthetic","messages":[{"id":"m1","author":"A","text":"gui nick di"},{"id":"m2","author":"B","text":"dm toi di"}],"targetIds":["m2"],"ruleVersion":"fixture-v1","expected":[{"id":"m2","verdict":"allowed","category":"discord_terminology"}],"tags":["vi","abbreviation","context"]}
```

Partition by scenario family to avoid leakage between train/tune and holdout. Include ambiguous cases expected uncertain; measure abstention rather than force false decisions. Fixtures: 100+ initial mixed tests; expand categories for real gates. Use mocked provider in PR for contract and workflow checks (not semantic accuracy). Real model runs report model ID, date, prompt hash, parameters, input/output usage, dataset version and results. Budget per eval, cap retries, no production key in PR.

## Dashboard

Learning page: overview baseline vs candidate (precision/recall/abstention/cost); failure taxonomy; dataset versions; draft suggestions, diff, run eval, approve/rollback. Separate settings from report evidence. Show only aggregate data and synthetic examples by default. Never present synthetic accuracy as observed production accuracy. Fine-tuning is future optional ADR only if provider and Discord permission plus licensed data are established.
