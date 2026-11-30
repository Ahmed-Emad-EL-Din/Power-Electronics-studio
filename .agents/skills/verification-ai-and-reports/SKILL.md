---
name: verification-ai-and-reports
description: RK4 transient ODE & Monte Carlo solvers, automated TypeScript/UI/netlist regression verification gates, deterministic dry-run AI Copilot tool sessions, server proxy safety, and Engineering Report Book / PDF generation.
sources:
  - https://github.com/anthropics/skills/blob/main/skills/mcp-builder/SKILL.md
  - https://github.com/vercel-labs/agent-skills/blob/main/skills/react-best-practices/SKILL.md
  - https://github.com/aklofas/kicad-happy/blob/main/skills/kicad/SKILL.md
---

# Verification, AI Copilot & Engineering Reports Skill

Target modules: `src/engine/transientOdeSolver.ts`, `src/engine/monteCarloEngine.ts`, `src/engine/aiAgentEngine.ts`, `src/engine/aiToolRegistry.ts`, `src/engine/projectStorage.ts`, `src/utils/designReportModel.ts`, `src/utils/pdfReportBuilder.ts`, `server.ts`, `src/engine/dcdcSolver.test.ts`, `src/uiVerification.test.tsx`.

## 1. Numerical Solvers (`transientOdeSolver.ts`, `monteCarloEngine.ts`)
1. **RK4 Stability**: Verify timestep $h \le \frac{0.1}{\max(\omega_{\text{LC}}, 1/\tau_{\text{esr}})}$ and clamp saturation / duty limits smoothly at every RK4 sub-stage ($k_1..k_4$) so stiff low-ESR ceramic banks never blow up.
2. **Monte Carlo Tolerance Sweeps**: Sample passive tolerances ($\pm 10\%\ L$, $\pm 20\%\ C_{\text{elec}}$, $\pm 10\%\ C_{\text{film}}$, E96 $\pm 1\%$ compensator $R$, $\pm 5\%$ $C_0G$) across `N >= 200` runs with seeded PRNGs for deterministic test reproducibility, reporting 5th/50th/95th percentiles and worst-case corner `PM`, `Bpk`, `Tj`, and `Vout_pp`.

## 2. Deterministic AI Engineer & Tool Registry (`aiAgentEngine.ts`, `aiToolRegistry.ts`)
- **Never trust an LLM's mental arithmetic for power electronics**:
  1. Keep `buildAiDesignSnapshot(ctx, { compactForChat: true })` lean (`< 40%` of full snapshot bytes) by stripping verbose candidate descriptions while keeping 100% of numerical KPIs, alert IDs, and selected component IDs.
  2. Validate every AI-proposed fix deterministically through `dryRunProposedFix` / `simulateSequentialSafeBatch` (calling `solveDcDcDesign`, `solveAcDcDesign`, `evaluateDesignAlerts`) before allowing UI commit, and store rollback snapshots.
  3. In multi-turn tool sessions (`createAiToolSession`), restrict mutations to explicit verified patches (`set_dcdc_params`, `run_auto_optimizer`, `rank_cores`, `run_transient_step`) and return structured before/after diffs.
  4. In `server.ts`, normalize provider configs (`gemini`, `openai`, `anthropic`, `openai-compatible`), handle reasoning-model parameter restrictions, and never log or expose user API keys.

## 3. Project Storage & Report Integrity
- **Legacy JSON Migration (`projectStorage.ts`)**: Normalize all imported v1/v2 JSON fields (`normalizeImportedDcDcState`, `normalizeImportedAcDcState`), clamp `Rsense_mOhm` (`[0.5, 200]`), `Vgs_drive_V` (`[5, 22]`), and replace invalid/legacy device or core IDs with valid catalog defaults so imported projects always export clean SPICE/QSPICE netlists.
- **Engineering Report Book (`designReportModel.ts`, `pdfReportBuilder.ts`)**: Ensure Page 9 audit catches chapter-level failures even when `scopedAlerts` is empty, preserve chapter numbers and vector schematic figures, and verify zero KaTeX warnings across all chapters.

## 4. Mandatory Verification Gates Before Committing
1. `npm run lint` (`tsc --noEmit`) — **0 TypeScript errors**.
2. `npx tsx --test src/engine/dcdcSolver.test.ts src/uiVerification.test.tsx` — **100% tests passing** (never leave skipped/failing tests; run JSDOM UI interaction + Light/Dark + lazy-chunk tests).
3. `npm run build` (`vite build`) — **clean production bundle**.
4. **Git Hygiene**: Verify `git status` contains zero untracked scratch scripts or accidental `package-lock.json` / `/tmp` artifacts before committing or opening a PR.
