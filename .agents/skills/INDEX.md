# Power Electronics Studio — AI Agent Skills Index

Curated, verified, and domain-adapted AI coding agent skills synthesized from open-source GitHub skill ecosystems (`anthropics/skills`, `vercel-labs/agent-skills`, `AIPE-Labs/AIPE-Simulation-Skills`, `aklofas/kicad-happy`, `tscircuit/jlcsearch`, `heydamir/unslop`) and authoritative power-electronics references (Ridley, TI, Infineon, Vishay, Venkatachalam/Sullivan).

Any AI agent developing in this repository should read the relevant `SKILL.md` before modifying solver physics, magnetics, control loops, SPICE/QSPICE/PLECS exporters, schematics, tests, or UI components.

## Core 10 Engineering & Development Skills

| # | Skill | File | Upstream & Technical Sources | Use When |
| --- | --- | --- | --- | --- |
| 1 | `spice-qspice-plecs-export` | [`spice-qspice-plecs-export/SKILL.md`](./spice-qspice-plecs-export/SKILL.md) | `AIPE-Simulation-Skills` (`pe-ltspice`, `pe-plecs`, `pe-ngspice`), Qorvo QSPICE forum, SPICE convergence theory | Editing `.qsch`/`.cir`/`.asc`/`.plecs` exporters, SR gate drive (`tanh`), `.SUBCKT` pin maps, QSPICE C++ DLLs, netlist layout checks |
| 2 | `psfb-llc-power-stage` | [`psfb-llc-power-stage/SKILL.md`](./psfb-llc-power-stage/SKILL.md) | TI `SLUP414`, `SDAA262`, `SPRABR1`, `TIDUET7G`; Vishay `AN833`; Infineon `AN-1160`, `EVAL_600W_LLC_C7`, `REF_3K3W_HFHD_PSU` | PSFB ZVS / `ΔD` / `Cblk` / clamp/snubber physics, LLC FHA tank gain & ZVS boundary, PFC topologies, 2-stage cascade |
| 3 | `hf-magnetics-thermal` | [`hf-magnetics-thermal/SKILL.md`](./hf-magnetics-thermal/SKILL.md) | Venkatachalam/Sullivan iGSE, Dowell & Wojda Litz proximity, Dartmouth/PSMA, Columbia MP-Lab | Transformer/inductor core sizing, $B_{\text{sat}}(T)$ margin, iGSE core loss, Dowell $R_{\text{ac}}/R_{\text{dc}}$, gap fringing, window fill & thermal rise |
| 4 | `pcmc-type2-control` | [`pcmc-type2-control/SKILL.md`](./pcmc-type2-control/SKILL.md) | Ridley (1990), TI `SLVA662` & `SPRABE7A`, `switchmode.io`, `AIPE-Simulation-Skills` (`pe-control-loop-debug`, `pe-dsp-fpga-control-debug`) | PCMC slope comp, Op-Amp & OTA Type-II, Type-III (3P3Z), ACMC/PFC loops, LLC PFM, Tustin 2P2Z/3P3Z, DSP C firmware |
| 5 | `semiconductor-soa-gatedrive` | [`semiconductor-soa-gatedrive/SKILL.md`](./semiconductor-soa-gatedrive/SKILL.md) | Infineon EiceDRIVER & CoolSiC/OptiMOS3 app notes, Vishay `AN833` | Si/SiC/GaN $V_{\text{gs}}$ & Kelvin-source rules, Miller $dv/dt$, $R_{\text{ds(on)}}(T_j)$ thermal iteration, SOA derating, OCP/shunt sizing |
| 6 | `capacitor-bank-emi` | [`capacitor-bank-emi/SKILL.md`](./capacitor-bank-emi/SKILL.md) | TI `SLAA701B`, `SBVA012`, `SNVA489C`; Cornell Dubilier Al-Elec Guide | Multi-branch `Elec+Film+MLCC` sharing, MLCC DC-bias derating, anti-resonance, Arrhenius $L_{10}$ life, DM/CM EMI & Middlebrook stability |
| 7 | `cad-schematics-and-plotting` | [`cad-schematics-and-plotting/SKILL.md`](./cad-schematics-and-plotting/SKILL.md) | `vercel-labs/react-best-practices`, `aklofas/kicad-happy` | Live IEEE/IEC SVG schematics (with SPICE parity & zero-overlap audits), HiDPI Canvas oscilloscope/Bode plots, KaTeX math |
| 8 | `precision-lab-ui` | [`precision-lab-ui/SKILL.md`](./precision-lab-ui/SKILL.md) | `anthropics/skills`, `vercel-labs/agent-skills`, `Leonxlnx/taste-skill`, `nextlevelbuilder/ui-ux-pro-max-skill` | Semantic Light/Dark tokens, cockpit density, WCAG AA, accessibility gates, React bundle & re-render performance |
| 9 | `lcsc-live-sourcing` | [`lcsc-live-sourcing/SKILL.md`](./lcsc-live-sourcing/SKILL.md) | `tscircuit/jlcsearch`, `aklofas/kicad-happy` (`lcsc`, `jlcpcb`, `bom`) | Zero-auth LCSC/JLCPCB live search, stock/price enrichment, datasheet PDF parsing, BOM CSV validation & proxy rate-limiting |
| 10 | `verification-ai-and-reports` | [`verification-ai-and-reports/SKILL.md`](./verification-ai-and-reports/SKILL.md) | `anthropics/skills` (`mcp-builder`), `vercel-labs/agent-skills`, `aklofas/kicad-happy` | RK4 transient & Monte Carlo engines, `aiAgentEngine` dry-run patches, `server.ts` AI proxy, Engineering Report Book & mandatory test/build gates |

## Design Polish Companion Skill

| Skill | File | Upstream Source | Use When |
| --- | --- | --- | --- |
| `unslop` | [`unslop/SKILL.md`](./unslop/SKILL.md) | `heydamir/unslop` (CC-BY-4.0, Damir Sokolovsky) | 9-pass redline design polish (spacing on 4px grid, quiet chrome, icons, copy, type, layout, details, visuals, motion) |
