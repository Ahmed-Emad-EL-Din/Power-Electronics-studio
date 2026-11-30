---
name: precision-lab-ui
description: Design-engineering and React performance skill for Power Electronics Studio (VoltCraft). Synthesizes Anthropic frontend-design, Vercel Web Interface Guidelines & react-best-practices, Leonxlnx taste-skill (Cockpit Density 8–10), and semantic tokens for CAD/EDA UIs.
sources:
  - https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md
  - https://github.com/vercel-labs/web-interface-guidelines/blob/main/command.md
  - https://github.com/vercel-labs/agent-skills/blob/main/skills/react-best-practices/SKILL.md
  - https://github.com/Leonxlnx/taste-skill
  - https://github.com/nextlevelbuilder/ui-ux-pro-max-skill
---

# Precision Lab UI & React Performance Skill

Use alongside [`unslop`](../unslop/SKILL.md) when building or refactoring UI components (`src/App.tsx`, `src/index.css`, `src/components/*`).

## 1. Aesthetic Direction — Hardware CAD / Test Instrument Cockpit
- **Visual Density**: Level 8–9 (*Engineering Cockpit*). Compact `4px` / `8px` spacing grid, crisp `1px` structural hairlines, zero SaaS marketing card bloat, zero decorative neon glows or drop-shadow soup.
- **Subject Grounding**: Keysight PathWave, Rohde & Schwarz scopes, Altium Designer, and Linear — calm neutral slate/graphite surfaces where **color strictly carries electrical or safety meaning** (channel traces, pass/warn/danger margins, active stage).
- **No Generic AI Defaults**:
  - Never use pure `#000000` or pure `#FFFFFF` glare canvases.
  - Never use `transition: all` (name explicit properties: `transition-colors`, `transition-transform`).
  - Never repeat identical charts or KPI cards across adjacent tabs ("One Canonical Home per Tool").

## 2. Semantic Token Contract (Light + Dark Parity)
Style through CSS custom properties (`--bg-canvas`, `--bg-panel`, `--bg-elevated`, `--bg-inset`, `--border-hairline`, `--border-strong`, `--text-primary`, `--text-secondary`, `--text-muted`, `--accent-brand`, `--status-pass`, `--status-warn`, `--status-danger`) rather than hardcoded legacy dark hex backgrounds (`#111827`, `#0B0E17`).
- Keep light-mode overrides in `src/index.css` unlayered and scope `.text-white` inversions away from solid accent buttons.
- **Typography**: `'IBM Plex Sans'` for UI copy; `'IBM Plex Mono'` with `font-variant-numeric: tabular-nums` on every engineering KPI, slider readout, table cell, and scope cursor.
- **Contrast**: WCAG AA minimum (`>= 4.5:1` body text, `>= 3:1` borders & chart axes) verified in both Light and Dark modes.

## 3. React Performance Rules (`vercel-labs/react-best-practices`)
1. **Bundle & Lazy Loading**: Keep heavy workbenches, analyzers, and modal PDF builders code-split with `React.lazy` + `<Suspense>` + `<ErrorBoundary>` (verify lazy chunks don't get defeated by accidental static barrel imports).
2. **Re-render Optimization**:
   - Subscribe to derived booleans/primitives instead of bloated context objects where only 1–2 fields change.
   - Compute derived solver KPIs during render (`useMemo` only for expensive sweeps like Bode/Monte-Carlo/Pareto), never sync derived state via `useEffect`.
   - Use explicit ternary (`cond ? <A /> : null`) instead of `count && <A />` to avoid rendering stray `0`.
3. **Rendering & DOM Performance**:
   - Apply `content-visibility: auto` or pagination to large catalog/BOM tables (`> 50` rows).
   - Animate `<div>` wrappers rather than SVG nodes directly; avoid `getBoundingClientRect()` outside event handlers or `ResizeObserver`.

## 4. Accessibility & Interaction Gates (`vercel-labs/web-interface-guidelines`)
- Every icon-only button (`Undo`, `Redo`, `Close`, `Theme`, `Pin`) MUST have an explicit `aria-label`.
- Interactive actions MUST use `<button>` (never clickable `<div>`/`<span>`).
- Expose `:focus-visible` ring (`2px solid var(--accent-brand)`), never bare `outline: none`.
- Modals and drawers MUST set `overscroll-behavior: contain` and support `Esc` close.
- Loading labels end with ellipsis `…` (`Searching…`, `Recalculating…`); honor `prefers-reduced-motion`.
