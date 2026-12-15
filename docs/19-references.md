# References and provenance

Baseline from the conversation approved by the owner on 2026-12-14; old bot static inspection is documented in `10-legacy-migration.md`. Additional detailed defaults are proposed and recorded in `00-decisions-and-scope.md`. No external source code is bundled. Verify live policies and dependency docs before implementation/deploy; version compatibility, quotas, provider terms and plan capabilities can change. The following policy/version references were checked during handoff; other official documentation is provided as implementation reading, not a claim every page was audited.

## Checked primary sources

- [Discord Developer Policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy), particularly API Data necessary-use, profiling, improvement and model-training restrictions. Do not interpret permission to read as authorization to train or broadly retain.
- [Discord Developer Terms of Service](https://support-dev.discord.com/hc/en-us/articles/8562894815383-Discord-Developer-Terms-of-Service), API Data sharing, retention, privacy policy and security obligations.
- [Node.js release status](https://nodejs.org/en/about/previous-releases) — Node 26 LTS as of Dec 2026.
- [PostgreSQL version support](https://www.postgresql.org/support/versioning/) — PostgreSQL 17 supported; choose patched minor pinned digest.

## Official implementation references to consult

- [Discord API docs](https://docs.discord.com/developers/intro), [Gateway](https://docs.discord.com/developers/events/gateway), [OAuth2](https://docs.discord.com/developers/topics/oauth2), [Interactions](https://docs.discord.com/developers/interactions/receiving-and-responding), [Permissions](https://docs.discord.com/developers/topics/permissions), [Rate limits](https://docs.discord.com/developers/topics/rate-limits); confirm current privileged intent thresholds in Developer Portal, not a hardcoded count.
- [discord.js](https://discord.js.org/), [Fastify](https://fastify.dev/docs/latest/), [Drizzle](https://orm.drizzle.team/docs/overview), [pgvector](https://github.com/pgvector/pgvector), [PostgreSQL 17 docs](https://www.postgresql.org/docs/17/), [BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production), [Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/).
- [OpenAI API docs](https://platform.openai.com/docs/), [OpenAI Node SDK](https://github.com/openai/openai-node), [Structured outputs](https://platform.openai.com/docs/guides/structured-outputs), [Prompt caching](https://platform.openai.com/docs/guides/prompt-caching). Each custom provider requires separate capability/data-handling verification.
- [React](https://react.dev/), [Vite](https://vite.dev/), [shadcn/ui](https://ui.shadcn.com/), [Tailwind](https://tailwindcss.com/), [TanStack Query](https://tanstack.com/query/latest), [WCAG 2.2](https://www.w3.org/TR/WCAG22/), [Playwright](https://playwright.dev/), [Vitest](https://vitest.dev/).
- [Docker Compose](https://docs.docker.com/compose/), [Caddy HTTPS](https://caddyserver.com/docs/automatic-https), [GitHub Actions](https://docs.github.com/en/actions), [GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry), [GitHub environments](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment).

Do not hardcode current provider prices, model names or Discord approval thresholds into application logic. Keep runtime configuration and verify live docs. No benchmark, CI run, deployed application, real user consent or provider agreement is implied by this document.
