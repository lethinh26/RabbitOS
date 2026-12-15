# Rabbit Rose design system

Approved visual direction: **white primary, muted soft red / rose pink accent**. Modern editorial SaaS, Swiss typography, spacious but operationally dense where needed. Clean deliberate design, not generic AI dashboard. Friendly rabbit identity, mature admin tools. White remains dominant; rose highlights selection, progress, calls to action. No oversized emoji mascot on every screen, gradients, neon/glassmorphism, excessive pills or repeated equal-size card grids. Use actual Discord avatars, clean Lucide icons, data visualization with purpose, original/simple licensed rabbit mark. Do not fabricate logo assets; create or use approved asset with license. No unauthorized old font/image bundle.

## Tokens (CSS variables / Tailwind semantic mapping)

| Token | Value | Usage |
|---|---|---|
| background / primary surface | #FFFFFF | page, panels |
| sidebar | #FFFAFB | subtle warm navigation |
| surface-muted | #FFF1F3 | selected section/preview |
| surface-secondary | #F8F7F7 | table stripe / neutral panel |
| rose-400 | #E98296 | non-text accent, chart, progress |
| rose-100 | #FCE4EA | selected nav fill |
| rose-700 | #B83D58 | primary action, active link (white text when contrast verified) |
| rose-800 | #873047 | hover/pressed, headings |
| border | #F1DDE2 | decorative separators; stronger #C7A3AD for input boundary if needed |
| text | #292326 | main text |
| muted-text | #66585E | secondary text; verify contrast |
| success | #24784B | semantic success, not brand |
| warning | #8F5B16 | review/attention |
| danger | #B42338 | destructive action, not normal rose accent |
| focus | #B83D58 | 2px focus ring + offset |

Typography: system sans / licensed Inter or similar; Vietnamese full glyph coverage. 14-16 body, 12-13 metadata only, 18-20 section, 26-32 page title, 28-36 key KPI. Line height >=1.45 body. Use tabular numerals for KPIs/XP. Font weight 400/500/600/700, no all-caps long copy. Space scale 4,8,12,16,24,32,48. Radius 8 controls, 12 panels, 16 hero/preview, circular avatars only. Subtle border; restrained shadow on overlays. Icons 16-20. Buttons primary deep rose, secondary white border, ghost for low-priority, danger explicit and confirmation. Height 40 desktop, 44 touch. Do not style non-clickable elements as buttons.

## Layout

Desktop >=1280: 232-248px left nav, 56-64 top bar, 24-32 content padding, max content width ~1440; workspace switcher, groups Workspace/Community/System, clear active item. 1024 compact sidebar; tablet icon rail/drawer; mobile <=767 nav drawer, one-column flow, tables adapt to stacked rows or accessible horizontal scroll. Preserve actual content hierarchy: one primary page action, clear title and helper, secondary details in drawer. Review inbox split-pane desktop, single detail route mobile. Don't place every field into card. Use density for lists; roomy settings and forms. Sticky action bars for long forms only if not obscuring content. Provide breadcrumbs and deep links to case IDs.

## Components and states

- AppShell, GuildSwitcher, PageHeader, SectionNav, DataTable (sorting/filter/pagination), StatusTag, MetricCard, EmptyState, ErrorState, Skeleton, ConfirmDialog, FieldError, AuditTimeline, EvidenceViewer, SidePanel, PermissionGate, ChartLegend, UsageBudget, RankCardPreview, PersonalityPreview.
- All controls keyboard accessible, label and error association, focus restore in dialogs, disabled reason tooltip/text. WCAG 2.2 AA target; normal text contrast >=4.5:1, large >=3:1, non-text UI >=3:1 where required. Don't use pale rose as small text on white; verify actual computed contrast. Color never sole status signal (text/icon). Respect reduced motion; 120-220ms transitions, no animation on critical confirm, no continuous decoration. 200% zoom and mobile 360px tested.
- Loading: skeleton matching layout and `aria-busy`; empty: reason and clear next action; error: actionable retry, no stack trace; forbidden: explanation no sensitive data; offline/degraded: persistent status; stale data timestamp; optimistic update only reversible low-risk edits, moderation and Coin wait committed result.
- Confirm dialogs describe target, rule/consequence, irreversible impact, require reason for moderation and destructive changes. No dark patterns, no hidden default opt-in. Input validation inline and summary. Save bar unsaved changes, version conflict offers reload/diff, success toast plus visible state. Never fake functioning buttons. Charts actual data with legend, units, time range, empty state; status colors semantic, not all rose.

## Discord visual standard

Brand embeds default accent `0xE98296` or white `0xFFFFFF` for neutral; soft rose banners and deep rose text on generated PNG. Discord native background, buttons and select colors follow Discord, cannot arbitrarily recolor. Use succinct embed title/body, clear fields, footer `Rabbit AI | <feature>`, date and case IDs; avoid dense ASCII art or decorative emoji chains. Semantic buttons: Accept success, Reject danger, Investigate secondary, destructive confirmation. Ephemeral receipt and error; public messages only allowed audience. Use accessible text fallback for PNG cards, alt/description when possible. Rank card preview: white/soft rose background, avatar left, level and title, XP bar, ratio, rank; theme choices Rose/Blue/Purple/Dark personal only, dashboard brand unchanged. Render with safe fonts Vietnamese support.

## Visual review

Implement actual pages; run Playwright screenshots at 1440x900, 1024x768, 390x844 and 360x800; verify no overflow, clipping, unreadable labels, truncated names, keyboard focus, contrast, realistic long Vietnamese strings. Compare screenshots to layout spec rather than generic templates. Use synthetic fixture data explicitly tagged dev/demo; no mock counters in production. Review first three representative pages (Overview, Moderation Inbox, Personality Studio) before proliferating design. Store screenshots in CI artifact, not secrets. UI acceptance in testing docs.
