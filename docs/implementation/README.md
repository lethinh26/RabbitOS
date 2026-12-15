# Implementation baseline and evidence

Baseline commit 1705e18 preserves the 22 approved documents, 24 functional requirements and 69 acceptance cases. The 42 tasks in tasks.json refine docs/17-implementation-roadmap.md, not replace it. Each phase ID is separate from task priority. Status TODO / IN_PROGRESS / BLOCKED / VERIFIED; only VERIFIED with executed evidence. Additional 20 audit regression groups are explicit. Production blocker does not prevent local synthetic implementation.

- [Task registry](tasks.json)
- [Requirement and acceptance matrix](traceability.md)
- [ADR register](adr/index.md)

Owner inputs from docs/00-decisions-and-scope.md: Discord applications/credentials/intents, guild/channel/role IDs, policy/reward settings, privacy and consent, provider approval and budget, legacy export and rights, VPS/domain/SSH, offsite backup/key custody. No live calls, production migration or deployment authorized by implementation request. External approval remains BLOCKED.

Initial audit findings F01–F20 correspond to ADR-001..014 and EXT-01..20. Missing test-report template addressed by foundation; schema/API contracts to be expanded per slice. Evidence references are local repo paths and exact commands, not design estimates.
