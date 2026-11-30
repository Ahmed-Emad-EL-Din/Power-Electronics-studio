---
name: cad-schematics-and-plotting
description: IEEE/IEC SVG CAD schematic construction, 1:1 topological parity with SPICE/QSPICE exporters, JSDOM bounding-box zero-overlap audits, HiDPI Canvas/SVG oscilloscope & Bode plotting, and strict KaTeX TeX formatting.
sources:
  - https://github.com/vercel-labs/agent-skills/blob/main/skills/react-best-practices/SKILL.md
  - https://github.com/aklofas/kicad-happy/blob/main/skills/kicad/SKILL.md
---

# CAD Schematics, Plotting & Math Visuals Skill

Target modules: `src/components/CircuitSchematics.tsx`, `src/components/OscilloscopeViewer.tsx`, `src/components/InteractiveChart.tsx`, `src/components/BodeStabilityGraph.tsx`, `src/components/EfficiencyLoadPowerChart.tsx`, `src/components/report/ReportSvgCharts.tsx`, `src/utils/mathTexHelper.ts`.

## 1. IEEE/IEC SVG CAD Schematic Rules (`CircuitSchematics.tsx`)
1. **1:1 Topological Parity With Simulation Netlists**:
   - Every visible power-stage component exported to QSPICE/SPICE/LTspice MUST appear in its exact topological position on the live CAD schematic.
   - Example: PSFB primary must render `Llk -> [pri_lk clamp: Dc1/Dc2 or Qcl/Ccl] -> Cblk (DC Block) -> Lm || Np` so engineers never see a discrepancy between the live tool diagram and the exported QSPICE schematic.
   - Conditionally render secondary RC snubber (`isSecRcSnubberActive`), secondary RCD clamp (`isSecRcdClampActive`), Kelvin-source indicators, and exact selected semiconductor MPNs (`res.priDevice.id`, `res.secDevice.id`, `res.priClampDiode.mpn`, `res.secRcdDiode.mpn`).
2. **Primitive Geometry & Label Collision Prevention**:
   - Always use shared CAD primitives (`MosfetSymbol`, `DiodeSymbol`, `CapacitorH`, `CapacitorV`, `ResistorV`, `InductorH`) with explicit `labelSide` (`"left"` / `"right"`) when adjacent to vertical rails or transformer windings.
   - Maintain a minimum `>= 20 px` clear margin inside `viewBox` (`"0 0 1205 510"` for DC-DC, `"0 0 1205 1135"` for Combined 2-Stage) so right-edge load labels (`Iout=`, `Vout=`) and stacked headers never clip.
   - **Mandatory Verification**: After any schematic geometry edit, parse rendered SVG with `JSDOM`, resolve ancestor `translate(tx, ty)` transforms on all `<text>` nodes, and assert **`overlaps === 0`** and **`out_of_bounds === 0`** across all topology/clamp/rectifier combinations!

## 2. Precision Oscilloscope & Bode Chart Rules
1. **Color & Scale Discipline**:
   - Use the dedicated colorblind-safe channel palette (`CH1 Sky #0EA5E9`, `CH2 Amber #F59E0B`, `CH3 Emerald #10B981`, `CH4 Violet #A855F7`, `CH5 Magenta #EC4899`, `CH6 Indigo #6366F1`; dashed `#94A3B8` for pinned reference overlay).
   - Never repeat identical plots across adjacent tabs ("One Canonical Home per Tool").
2. **HiDPI Canvas & Responsive Performance**:
   - Scale `<canvas>` backing store by `window.devicePixelRatio` with CSS pixel dimensions from `ResizeObserver`; never call `getBoundingClientRect()` inside tight render loops.
   - Animate wrapper `<div>` containers, never raw `<svg>` nodes directly; reduce SVG coordinate precision to `1–2` decimals.
3. **Interactive Readouts**:
   - Format all cursor readouts (`Δt`, `1/Δt`, RMS, Peak, Phase Margin, Crossover $f_c$) with `IBM Plex Mono` and `tabular-nums` so numbers never jitter when scrubbing.
   - Include zero-cross / crossover / resonant-frequency (`fr`, `fc`, `PM`, `GM`) callout markers directly on Bode and gain curves.

## 3. Strict KaTeX TeX Helper (`mathTexHelper.ts`)
- Every formula emitted by `calcStringToTexLines` must render with zero KaTeX parse errors in strict mode across all presets and report chapters (verified by Test 12 in `dcdcSolver.test.ts`).
- Escape `%`, `_`, `&` cleanly, avoid raw Unicode superscripts inside math mode, and prefer `\frac{}{}`, `\cdot`, `\text{}`.
