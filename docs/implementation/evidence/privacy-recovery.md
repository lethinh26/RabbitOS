# Privacy deletion, legacy import and recovery evidence

Date: 2026-12-15. Local synthetic development only. No production data, credentials, old export archive, offsite storage, Discord or AI provider requests were used.

## Implementation and integration

- `PrivacyDeletionService.request` validates the scope and obtains authorization before committing an idempotent deletion tombstone. The existing database privacy fences reject cooperating writes for deleted members/guilds.
- `process` collects tenant-scoped resource/action/event/request references, requires acknowledgment of transient cleanup, then performs relational cleanup and completion in an exclusive guild transaction. Failed cleanup stays pending for retry. `processPending` is the worker-facing bounded batch interface.
- `BullMqPrivacyPurge` removes matching waiting and retained jobs and releases admission reservations. It requires an acknowledged bot-context purge and defers if an affected job is active. Opaque chat/moderation references cannot be attributed safely by their payload alone, so member deletion conservatively clears those jobs in the affected guild, not other guilds.
- Relational cleanup covers membership and preferences, moderation/report evidence and encrypted asset rows, AI admission/cache/job metadata, engagement and reminders, wallet/XP ownership, legacy source records, receipts, outbox and audit attribution. It redacts associated audit payloads. Other members' established warnings/jails and wallet amounts survive; linked reporter attribution/evidence and transaction metadata are removed. This preserves monetary amounts and avoids issuing new punishments or compensation. Legacy batch summaries and digests referring to erased members become explicitly redacted, not falsely reconciled.
- `restore(authoritativeLedger)` replays tombstones from a ledger outside the restored snapshot with application traffic disabled. Reapplication is intentional, even for entries already complete in the authoritative ledger.
- Existing migration 0003 defines the deletion ledger; existing 0004 defines legacy import tracking. This change requires neither editing those migrations nor adding a new migration.

Runtime wiring is separate: the worker must call the deletion service with a real acknowledged bot-purge port (not the offline fixture stub). The production caller must enforce authorization, and recovery must use a separately retained authoritative ledger before admitting traffic. The offline fixture port is restricted to freshly created databases that have no worker, bot, Redis, or external asset connections.

## Executed verification

Environment: Windows development host; Node 26.15.0 via npm exec; repository-local Docker PostgreSQL 17.12 and Redis on loopback. Test databases/schemas and Redis queue prefixes are randomly named and isolated; only those created by these tests are cleaned up. Set the synthetic local `TEST_DATABASE_URL` and `TEST_REDIS_URL` explicitly to run integration tests.

| Command (via Node 26) | Observed result |
| --- | --- |
| `pnpm exec vitest run --project integration tools/recovery/privacy.integration.test.ts packages/security/src/privacy-queue.integration.test.ts` | 3/3 passed, 13:34:07 local; 6.73 s |
| `pnpm exec vitest run --project unit tools/legacy-migration/legacy.test.ts` | 6/6 passed, 13:36:52 local |
| `pnpm exec vitest run --project integration tools/legacy-migration/legacy.integration.test.ts tools/recovery/privacy.integration.test.ts` | 3/3 passed, 13:36:58 local; 5.29 s |
| `pnpm exec eslint packages/security/src tools/legacy-migration tools/recovery` | Exit 0 |
| `pnpm exec vitest run --project integration tools/legacy-migration/legacy.integration.test.ts tools/recovery/privacy.integration.test.ts packages/security/src/privacy-queue.integration.test.ts` | 5/5 passed, 13:39:43 local; 5.81 s, after source-reference cleanup fix |

The integration tests verify denied authorization without a tombstone, immediate write fencing, pending deletion on failed transient acknowledgment, retry, scoped cleanup, preservation of the other guild and other member's wallet/sanctions, repeat processing, selective real BullMQ cleanup, active-job deferral, and cross-batch import/reconciliation without duplicate opening entries.

The final fixture additionally includes an AI analysis cache that references the removed evidence source without identifying the erased member in its subject list. Both cache entries are removed. Surviving moderation case versions advance once, invalidating stale evidence snapshots, and a repeated restore does not advance the version again.

### Actual local PostgreSQL dump/restore

Run with `APP_ENV=test`, the explicit synthetic Docker test URL, and:

```text
npm exec --yes --package=node@26.15.0 -- pnpm exec tsx tools/recovery/local-rehearsal.ts --confirm-synthetic
```

The rehearsal verifies the known local PostgreSQL container, creates isolated source/destination databases, applies migrations through 0010, seeds synthetic relational data, and makes a custom-format `pg_dump` before deletion. It deletes a member and a guild on the source, restores the earlier dump into the destination with `pg_restore --exit-on-error --single-transaction`, verifies that pre-deletion data was actually restored, then reapplies the authoritative tombstones from the source database. It checks erasure, preservation of unrelated data, fence enforcement and a second replay. Both test databases and the dump are cleaned up in a finally block.

First observed successful run:

- PostgreSQL 17.12; migrations 0001, 0002, 0003, 0004, 0005, 0006, 0007, 0008, 0010.
- Dump size: 193805 bytes; SHA-256: `52b9a4ac326084f942b0877f1e955cfb4c3d99fd2e55b5367c0532f3bb2eb286`.
- Dump: 544 ms; restore: 2001 ms; ledger replay: 1898 ms; total: 13830 ms.
- Two authoritative tombstones; restored pre-deletion data, post-replay erasure and repeated replay all verified; exit 0.

Latest observed successful run after the source-reference and version regression fix:

- PostgreSQL 17.12; the same nine migrations through 0010.
- Dump size: 193848 bytes; SHA-256: `7abe8fb38c5de8268d1e8793c862b71235e9e2a3fba396ec05f2bb7c798218c0`.
- Dump: 302 ms; restore: 858 ms; ledger replay: 545 ms; total: 5187 ms.
- Two authoritative tombstones; restored pre-deletion data, post-replay erasure and repeated replay all verified; exit 0. Scoped ESLint also exited 0.

These times are measurements for a small synthetic database, not production RTO/RPO or capacity evidence.

## Legacy CLI

`tools/legacy-migration/cli.ts` supports validate, dry-run, import and reconcile. It accepts only explicit normalized synthetic JSON; import/reconcile additionally require test mode, a named local test database and a batch UUID. Dry-run and validate return counts, row indices and quarantine reasons, with no raw rejected content. Actual source file SHA-256 is reported separately from the normalized manifest fingerprint.

Malformed identifiers, ambiguous timestamps, non-boolean values, duplicate identities, invalid legacy parallel arrays and active jails are quarantined. Explicit historical released jails and warnings create history without punishment, reward or outbox side effects. Unknown lifetime XP remains NULL; reconstruction requires explicit provenance and valid inputs. Source identity is stable across batches; nonzero opening balances create one ledger entry, and zero creates none. Reconciliation checks the imported snapshot against persisted records and opening-ledger totals; a privacy-redacted batch cannot be considered matched. Live migration and owner review of active jails remain outside this authorization.

## Release boundaries

- No production deletion, live bot integration, production migration or real backup was attempted here. The bot/worker acknowledgment wiring is owned by the runtime worker. It requires separate integrated evidence.
- A database tombstone/fence and cleanup cannot retract messages or provider requests already delivered externally. An in-flight producer can leave an opaque stale queue reference until cleanup/expiry; deleted durable sources and execution fences must prevent replay. Free-form content containing incidental personal information without explicit linkage needs a separate approved review policy.
- The local rehearsal does not prove encrypted offsite backups, external authoritative-ledger durability, key custody, production ACLs, retention-policy approval or disaster recovery SLOs.
- The first root typecheck reported an error outside these files: `scripts/evaluate.ts(15,44) TS2367`. The latest root `pnpm exec tsc --noEmit -p tsconfig.json` completed with exit 0 after concurrent workspace updates; scoped ESLint also passed.
