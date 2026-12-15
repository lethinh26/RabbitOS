---
name: rabbit-ui-design
description: Build or review Rabbit AI web dashboard, Discord embeds, Rank Cards and interactive settings with white and muted rose design, accessible responsive layouts and polished states.
---

# Design workflow

Read `docs/12-rabbit-rose-design.md` and `docs/13-dashboard-ux.md`; use API contracts and permission rules. Match the approved Rabbit Rose design, not a generic SaaS template.

- White dominant #FFFFFF, soft #FFF1F3, rose accent #E98296, deep accessible #B83D58, text #292326. Use semantic CSS tokens, not scattered hex values. Pale pink is non-text accent; check contrast. Clean editorial typography, warm sidebar, restrained border/shadow, meaningful whitespace, Lucide icons. No neon, gradients, excessive cards/emoji/badges or fake analytics.
- Implement AppShell/guild switcher/role-scoped navigation, responsive sidebar and table/detail workflows. Design hierarchy first; one primary action, consistent states and keyboard navigation. Use Radix/shadcn controls with actual actions, localized Vietnamese text; no inert buttons or placeholder pages masquerading as done.
- Provide loading, empty, error, forbidden, stale, offline, saving, version conflict and confirmation states. Use server permissions, actual data and SSE invalidation; dangerous actions show exact consequence and wait committed response. Privacy scope in report and memory UI; no secrets or raw prompts.
- Rank cards SVG/Sharp matching preview, correct current-level XP denominator, safe assets and fallback. Discord embeds neutral white/rose accent, native components retain Discord colors; concise and scoped, ephemeral sensitive receipts.
- Test 1440x900,1024x768,390x844,360x800, 200% zoom, long Vietnamese names, keyboard/focus, reduced motion, contrast and accessibility. Run Playwright screenshots and axe if available; visually inspect actual screenshots, fix clipping/overflow and record paths. Do not call mockups implemented until verified.
