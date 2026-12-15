# Authorized VPS staging trial — 2026-12-15

Scope: R-20, A-OPS-01..05; owner authorized SSH and deployment of an isolated, non-public staging instance. No real Discord or AI provider, production data, public DNS, destructive host changes, or live migration is authorized. VPS access values and credentials remain in GitHub Secrets; evidence uses run IDs only.

## SSH, CI and first release gate

- VPS preflight [49498624123](https://github.com/lethinh26/RabbitOS/actions/runs/49498624123): exact ED25519 fingerprint verified; SSH success; Linux amd64, 2 logical CPUs, 7935 MiB RAM, 20445 MiB available storage; intended workdir absent and nearest existing parent writable; no Rabbit production project; ports 80, 443, 8443, 18443 free. No writes made. The first attempt 49498444405 rejected an incompatible pasted fingerprint format; normalization accepts only one SHA256 fingerprint or a standard ED25519 ssh-keygen line, and mismatched keys still fail closed.
- Follow-up preflight [49499414279](https://github.com/lethinh26/RabbitOS/actions/runs/49499414279): success; Docker server 29.10.2, Compose 5.8.1.
- Initial CI [49497037494](https://github.com/lethinh26/RabbitOS/actions/runs/49497037494) failed 2/7 dashboard regressions due to the shared loopback IP exhausting the 120/minute rate bucket. ADR-016 and commit 6f5f61d isolate the test fixture budget and configure exact immediate Caddy peer trust without relaxing production/default rate limits. Local Node 26.15.0 security regression 5/5, config 4/4, full dashboard regressions 7/7, root E2E 2/2, lint/typecheck passed.
- CI [49499413770](https://github.com/lethinh26/RabbitOS/actions/runs/49499413770) for 5a1dd07e48b45e3126af72d04bfaac83e1b77a02: all gates passed, including frozen install, trace, shell contract tests, lint, typecheck, unit/integration/security/mock AI/eval/load, both browser suites, build, audit, source secret scan.
- Release tag `v0.1.0-staging.1`, run [49499924380](https://github.com/lethinh26/RabbitOS/actions/runs/49499924380): failed at app image vulnerability scan before GHCR login/publication. Debian 12 base reported 24 HIGH and one CRITICAL; bundled npm node-tar reported 22 HIGH. No package published and no VPS deployment from this attempt. Runtime remediation must retain the full scan gate.

## Staging deployment acceptance

Pending a successful scanned release and actual remote smoke. The private staging path provisions fresh database/Redis/application secrets, uses separate restricted runtime and schema-owner roles, denies real Discord/AI and test authentication, binds HTTPS only to 127.0.0.1:18443, verifies exact running image IDs and release SHA, and preserves database/Redis state on failure. Existing-data release updates, offsite backups, public production and all live service approvals remain separate gates.
