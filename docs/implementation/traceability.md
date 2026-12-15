# Requirement traceability

Generated from baseline specs and task registry by `node scripts/check-trace.mjs --write`. A mapping is not proof of acceptance.

| Requirement | Scope | Tasks |
|---|---|---|
| R-01 | Dedicated AI channel, mention and reply chat; bounded follow-up sessions | P5-01, P5-02 |
| R-02 | Real-time event processing with rule-first AI gate | P0-02, P2-01, P2-02, P5-02 |
| R-03 | Contextual moderation for Vietnamese and Discord slang | P6-01, P6-02, P6-03, P6-04 |
| R-04 | Authorized cross-channel context retrieval | P2-02, P6-01, P6-02 |
| R-05 | User-controlled memory and alias registry | P5-04 |
| R-06 | Configurable personality and rules | P5-03, P7-01, P7-02 |
| R-07 | Multi-provider model routing | P2-03, P2-04, P7-04, P10-02 |
| R-08 | Improvement over time | P6-03, P7-02, P7-03 |
| R-09 | Rich community engagement | P8-02, P8-03, P8-04 |
| R-10 | Legacy Level and XP | P3-02, P3-04 |
| R-11 | Rank and Level Up cards | P3-03, P3-04, P8-04 |
| R-12 | Rabbit Coin | P3-01, P3-02, P3-04, P8-03, P8-04 |
| R-13 | Report workflow | P4-01, P4-03, P4-04 |
| R-14 | Warn / Jail / unjail | P4-02 |
| R-15 | Shared administrative use cases | P3-04, P4-03, P4-04 |
| R-16 | Discord OAuth2, RBAC, multi-guild tenant isolation | P0-02, P1-01, P1-02, P1-03, P1-04, P10-02 |
| R-17 | Polished Rabbit Rose UI | P1-04, P3-04, P4-04, P5-03, P7-04, P9-04 |
| R-18 | Provider cost dashboard | P2-04, P7-04 |
| R-19 | Reliability under provider outage | P1-03, P2-01, P2-04, P5-02, P6-03, P6-04, P9-04 |
| R-20 | Production deployment | P0-01, P0-03, P9-02, P9-03, P9-04, P10-01, P10-02, P10-03 |
| R-21 | Data protection and lifecycle | P0-02, P1-01, P2-02, P2-03, P4-01, P5-04, P7-01, P8-04, P9-03, P9-04, P10-01 |
| R-22 | Legacy migration | P9-01, P10-03 |
| R-23 | Admin natural-language actions | P8-01 |
| R-24 | Realtime management inbox | P4-04 |

| Acceptance ID | Original requirement | Tasks | Status/evidence |
|---|---|---|---|
| A-AI-01 | R2,R10 | P2-02 | UNVERIFIED |
| A-AI-02 | R1 | P5-01 | UNVERIFIED |
| A-AI-03 | R1 | P5-01 | UNVERIFIED |
| A-AI-04 | R2 | P2-02, P3-04, P5-02 | UNVERIFIED |
| A-AI-05 | R3 | P6-02 | UNVERIFIED |
| A-AI-06 | R7,R18,R19 | P2-04, P7-04 | UNVERIFIED |
| A-AI-07 | R7 | P2-03, P2-04, P7-04 | UNVERIFIED |
| A-AI-08 | R23 | P5-02, P6-03, P8-01 | UNVERIFIED |
| A-AI-09 | R3,R4 | P6-02, P7-02 | UNVERIFIED |
| A-AI-10 | R7,R18 | P2-03, P2-04, P7-04 | UNVERIFIED |
| A-AI-11 | R1,R19 | P5-02, P6-04 | UNVERIFIED |
| A-AI-12 | R2,R18 | P2-01, P2-04, P7-04 | UNVERIFIED |
| A-MOD-01 | R3 | P6-01 | UNVERIFIED |
| A-MOD-02 | R3 | P6-01, P6-03 | UNVERIFIED |
| A-MOD-03 | R3 | P6-01 | UNVERIFIED |
| A-MOD-04 | R3 | P6-01 | UNVERIFIED |
| A-MOD-05 | R3 | P6-01 | UNVERIFIED |
| A-MOD-06 | R3,R4 | P6-01 | UNVERIFIED |
| A-MOD-07 | R3 | P2-02, P6-01 | UNVERIFIED |
| A-MOD-08 | R3,R19 | P2-02, P6-02, P6-03 | UNVERIFIED |
| A-MOD-09 | R8 | P6-03, P7-02, P7-03 | UNVERIFIED |
| A-MEM-01 | R5,R21 | P5-04 | UNVERIFIED |
| A-MEM-02 | R5 | P5-04 | UNVERIFIED |
| A-MEM-03 | R5 | P5-04 | UNVERIFIED |
| A-MEM-04 | R21 | P5-04 | UNVERIFIED |
| A-RAG-01 | R6,R21 | P7-01 | UNVERIFIED |
| A-RAG-02 | R6 | P7-01 | UNVERIFIED |
| A-LEVEL-01 | R10 | P3-02 | UNVERIFIED |
| A-LEVEL-02 | R10,R12 | P3-02 | UNVERIFIED |
| A-LEVEL-03 | R10,R12 | P3-02 | UNVERIFIED |
| A-LEVEL-04 | R11 | P3-03 | UNVERIFIED |
| A-LEVEL-05 | R10 | P3-02 | UNVERIFIED |
| A-LEVEL-06 | R11,R17 | P3-03, P8-04 | UNVERIFIED |
| A-COIN-01 | R12 | P3-01, P3-04 | UNVERIFIED |
| A-COIN-02 | R12 | P3-01, P3-04 | UNVERIFIED |
| A-REP-01 | R13,R15 | P4-03 | UNVERIFIED |
| A-REP-02 | R13 | P4-03 | UNVERIFIED |
| A-REP-03 | R13,R21 | P4-01 | UNVERIFIED |
| A-REP-04 | R13 | P4-01, P4-03 | UNVERIFIED |
| A-REP-05 | R13,R24 | P4-03, P4-04 | UNVERIFIED |
| A-REP-06 | R13 | P4-04 | UNVERIFIED |
| A-JAIL-01 | R14 | P4-02 | UNVERIFIED |
| A-JAIL-02 | R14 | P4-02 | UNVERIFIED |
| A-JAIL-03 | R14 | P4-02 | UNVERIFIED |
| A-JAIL-04 | R14,R22 | P4-02, P9-01 | UNVERIFIED |
| A-SEC-01 | R16 | P0-02, P1-01, P1-02, P4-04 | UNVERIFIED |
| A-SEC-02 | R16,R23 | P1-01, P1-03, P4-02, P4-04, P8-01 | UNVERIFIED |
| A-SEC-03 | R4,R21 | P2-02, P6-01, P7-01 | UNVERIFIED |
| A-SEC-04 | R7,R21 | P2-03 | UNVERIFIED |
| A-SEC-05 | R7,R21 | P0-02, P2-03, P7-04 | UNVERIFIED |
| A-SEC-06 | R16 | P1-02 | UNVERIFIED |
| A-SEC-07 | R13,R21 | P4-01 | UNVERIFIED |
| A-SEC-08 | R21 | P1-01, P5-04, P9-03 | UNVERIFIED |
| A-SEC-09 | R21 | P2-03, P10-01 | UNVERIFIED |
| A-UI-01 | R17 | P1-04, P3-04 | UNVERIFIED |
| A-UI-02 | R17,R24 | P4-04, P6-04 | UNVERIFIED |
| A-UI-03 | R17 | P1-04, P3-04, P6-04, P7-04 | UNVERIFIED |
| A-UI-04 | R6,R17 | P5-03, P7-02 | UNVERIFIED |
| A-UI-05 | R17 | P1-04, P9-04 | UNVERIFIED |
| A-ENG-01 | R9 | P8-02 | UNVERIFIED |
| A-ENG-02 | R9,R12 | P8-03, P8-04 | UNVERIFIED |
| A-ENG-03 | R9,R21 | P8-04 | UNVERIFIED |
| A-OPS-01 | R20 | P0-01, P0-02, P0-03, P9-02 | UNVERIFIED |
| A-OPS-02 | R20 | P9-02, P10-02, P10-03 | UNVERIFIED |
| A-OPS-03 | R19,R20 | P0-03, P1-03, P2-01, P9-03, P10-02 | UNVERIFIED |
| A-OPS-04 | R20,R21 | P9-03, P10-03 | UNVERIFIED |
| A-OPS-05 | R2,R19 | P2-04, P9-04 | UNVERIFIED |
| A-MIG-01 | R22 | P9-01 | UNVERIFIED |
| A-MIG-02 | R22 | P9-01 | UNVERIFIED |

| Regression | Task | Scenario | Status |
|---|---|---|---|
| EXT-01 | P3-02 | Redis restart/lease expiry and durable cooldown | TODO |
| EXT-02 | P3-02 | Manual downgrade/re-cross reward | TODO |
| EXT-03 | P4-03 | Concurrent distinct reports and reporter day cap | TODO |
| EXT-04 | P4-03 | Shared incident across report/manual/semantic | TODO |
| EXT-05 | P4-02 | Warning revoke/expiry and re-cross | TODO |
| EXT-06 | P1-03 | Role revoked between preview and commit | TODO |
| EXT-07 | P4-04 | SSE session revoke and guild switch | TODO |
| EXT-08 | P2-02 | Context TTL and no AOF plaintext | TODO |
| EXT-09 | P2-03 | Provider disabled/revoked in flight | TODO |
| EXT-10 | P2-04 | Budget crash/retry/reconcile | TODO |
| EXT-11 | P5-04 | Deletion during inference | TODO |
| EXT-12 | P5-01 | Edit/delete before flush and stale response | TODO |
| EXT-13 | P6-03 | Guarded-auto consequence Jail | TODO |
| EXT-14 | P9-01 | Migration final delta/crash resume | TODO |
| EXT-15 | P9-01 | Cutover rollback with new writes | TODO |
| EXT-16 | P9-02 | Incompatible migration rollback refusal | TODO |
| EXT-17 | P9-02 | Concurrent deployment lock | TODO |
| EXT-18 | P7-03 | Feedback/holdout/approval/rollback | TODO |
| EXT-19 | P3-04 | Shared use case parity | TODO |
| EXT-20 | P1-04 | Page permission and failure states | TODO |
