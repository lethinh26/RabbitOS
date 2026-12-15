# Rabbit Bot 2025: source audit and migration

Source inspected: user-uploaded `rabbit bot old.zip` (233 archive entries). Static analysis of the Level, Report, Warn, Jail, settings, money modules and requirements; no bot execution, MongoDB connection or real data migration. No old ZIP or credential values included in this handoff. `utils/.env` exists: owner must rotate any still-valid bot tokens and MongoDB credentials; keep archive private. Never load or print its secrets, never commit the archive.

## Verified legacy behavior

| Source file and approximate lines | Observed behavior / porting requirement |
|---|---|
| `requirements.txt` | Pycord 2.5.0, pymongo 4.10.1, easy-pil 0.3.0, requests 2.32.3; replace runtime with TS stack |
| `cogs/Level/database.py:16-37` | initializes Player.level (`id`, name, description, level 1, xp 5), Player.money (money 0), Player.settings (color white, pingOnlvlup true, image default) |
| `cogs/Level/level.py:34-60` | rank roles at 5/10/20/30/40/50/60/70/80/90; removal map for previous ranks; exact names in community spec |
| `cogs/Level/level.py:63-118` | non-bot/non-prefix message, 2s in-memory cooldown, +5 XP, level*100 threshold, +10 Coin on level-up |
| `cogs/Level/level.py:120-161,165-264` | image level-up/rank card, background/color/ping, rank XP text current threshold but bar uses `(level+1)*100` |
| `cogs/Moderations/warn.py:39-147` | Staff accept by hardcoded list, +50 money, increment warn/report_count, evidence and notification, DM thank-you, delete pending report; every 5 warns Jail for count minutes |
| `cogs/Moderations/warn.py:149-176,344-393` | Deny notification/delete; /report with target/reason/proof and string Yes/No; self-report rejected |
| `cogs/Moderations/warn.py:228-341,400-626` | manual warn, list/remove warn, time checks; automatic fifth-warning jail |
| `cogs/Moderations/jail.py:27-142` | manual duration options incl indefinite; remove Member and add Jail role, unjail; timestamps mixed formats |
| `cogs/Moderations/settings.py:18-39` | color and ping setting writes using username and textual ping values |
| `cogs/Economy/money.py:13-19` | balance aliases money/bal/tien/coin |

Archive also contains AFK, counting, GIF/interaction, giveaway, bump leaderboard, ticket and owner/welcome code. These are reference-only; behavior for the new implementation is defined in the community spec. Do not port obsolete integrations or third-party assets blindly.

## Correct known defects rather than reproduce

Hardcoded guild/channel/role/mod IDs -> config by guild and permission; synchronous pymongo inside async -> async PG; user-only state -> guild isolation; listener init/award race -> single atomic initialization; memory cooldown reset -> Redis + durable dedup; bar denominator -> current level threshold; legacy `anonymous` and `pingOnlvlup` strings -> explicit boolean parsing (unknown quarantine); username settings lookup -> user ID; warning remaining-count formula -> `(5-(count%5))%5` or next strictly greater milestone; no duplicated accept/reward, keep resolution history; parallel arrays in warning/jail -> normalized rows; role restore safety and restart reconciliation; UTC timestamp parsing with explicit source timezone. Do not treat a missing report as rejected or accepted.

## Mapping

| Mongo source (Player namespace in source) | PostgreSQL mapping |
|---|---|
| `level` | guild/user level, xp; derive lifetime only if valid legacy formula and label reconstructed, otherwise unknown |
| `money` | wallet balance plus one opening-balance ledger entry; never mint a second opening balance |
| `settings` | rank card settings; `color` allowlist, ping parse bool, image licensed asset ref or fallback |
| `warn` | normalized warning rows aligned by index of reason/by/timestamps/proof; count discrepancy quarantined |
| `jail` + old scheduling system | historical jail rows, active desired state only after owner validates due date and current role state |
| `report` | aggregate report_count if needed and permitted, not fabricated historical case records |
| pending report collection (`data_report` variable) | report and evidence refs; verify actual collection name from authorized export manifest, no assumptions |

IDs string, guild ID explicitly supplied (old source mostly single guild), no username joins unless owner approves unambiguous map. Parse timestamps with documented source zone; ambiguous/malformed -> quarantine, do not invent. Do not fetch expired Discord attachment URLs automatically. Copy only allowed evidence and assets with rights and retention approval. Missing legacy history remains unknown. Imported warns don't trigger fresh punishment/rewards.

## Migration runbook

1. Owner provides sanitized export (read-only, no credentials embedded), confirms source guild, timezone and retention; stop old bot for final cutover. Record SHA256 of export, collection counts and snapshot time. First test with synthetic export.
2. `tools/legacy-migration` CLI contract: `validate --input <dir> --guild <id>`, `dry-run`, `import --batch <id>`, `reconcile --batch <id>`; commands to implement, not present in this archive. Never connect live by default. Check malformed, negative, duplicate, orphan and mismatched arrays. Output report with counts and redacted IDs, quarantine rows restricted/encrypted.
3. Create mapping IDs deterministic from import batch/source stable ID. Import in bounded transactions, idempotent keys, no external actions/notifications/AI. For duplicate source rows do not guess merging balances; require review. Reconcile counts, sums of XP balances and Coin, rank thresholds, active warn counts, representative samples. Hash and store manifest.
4. Test run on isolated DB, backup production, pause old bot, export final delta/full snapshot, repeat dry-run, import, compare. Owner approves before switching token/webhook/command settings. Do not run old and new consumers concurrently. Start new bot with semantic moderation shadow, reconcile desired roles only after staff verifies.
5. Rollback: stop new bot, preserve its new writes, restore compatible previous application/version or plan data reconciliation before switching to old bot. Never overwrite production balances with stale export. Keep old export encrypted with limited retention; delete on schedule. No raw production data in Git or CI.
