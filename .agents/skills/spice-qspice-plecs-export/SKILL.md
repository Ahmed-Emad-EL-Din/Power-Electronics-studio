---
name: spice-qspice-plecs-export
description: SPICE, QSPICE (.qsch/.qsym/.qraw/C++ DLL), LTspice (.asc), and PLECS (.plecs) netlist generation, switching-converter convergence hardening, manufacturer .SUBCKT pin mapping, and automated layout/pin-collision verification for Power Electronics Studio.
sources:
  - https://github.com/FulongLi/AIPE-Simulation-Skills/blob/main/pe-ltspice-power-electronics/SKILL.md
  - https://github.com/FulongLi/AIPE-Simulation-Skills/blob/main/pe-plecs-power-electronics/SKILL.md
  - https://github.com/FulongLi/AIPE-Simulation-Skills/blob/main/pe-ngspice-switching-validation/SKILL.md
  - https://forum.qorvo.com/t/tons-of-convergence-errors/19108
  - https://www.radioeng.cz/fulltexts/2013/13_04_0945_0968.pdf
---

# SPICE, QSPICE, LTspice & PLECS Export Skill

Target modules: `src/engine/qspiceExporter.ts`, `src/engine/spiceNetlistExporter.ts`, `src/engine/ltspiceAscExporter.ts`, `src/engine/plecsExporter.ts`, `src/engine/spiceModelLibrary.ts`.

## 1. Non-Negotiable Switching Convergence Rules
1. **Never create zero-delay algebraic SR gate loops**:
   - Always drive synchronous rectifier MOSFET gates through a physical series gate resistor (`R_GSR1..4 = 4.7 Ω`) into `C_iss` (`gsrX_drv -> gsrX`) rather than tying `B_GSR` directly to the gate pin.
   - Use a smooth `tanh` comparator scaled for **paralleled low-$R_{\text{ds(on)}}$ MOSFETs** (`V_SD` threshold `10 mV`, slope `k = 120`):
     `V = V_SR_DRV * 0.5 * (1 + tanh(120 * (V_SD - 0.010)))`
     where `V_SR_DRV = 15 V` for SiC SR and `10 V` for Si SR.
   - **Why `10 mV` instead of `70 mV`**: `2× IPP110N20N3` ($R_{\text{ds(on),eff}} \approx 5.35\text{ m}\Omega$) only reaches `70 mV` at $13.1\text{ A}$; during PSFB freewheeling ($\sim 7.5\text{ A/leg} \Rightarrow 40\text{ mV}$) or light load, a `70 mV` threshold snaps the SR channel OFF mid-conduction into body-diode drop, causing MHz gate chatter and multi-hundred-volt secondary inductive spikes.
2. **Continuous Phase-Shift PWM Without Discontinuous Sawtooth Resets**:
   - Never use `V_SAW` sawtooth resets (`PULSE(...)`) inside `if()` behavioral comparators for PSFB lagging-leg gates (`B_G3`, `B_G4`); instantaneous `d_cmd` crossings stall timestep control (`timestep too small`).
   - Synthesize lagging-leg phase shift with continuous `sin(2*PI*(time/TSW) - PI*V(d_cmd_dc) - PI*TDEAD/TSW) - sin(PI*TDEAD/TSW)` wrapped in `tanh(60 * ...)`.
   - Keep proportional ripple feedthrough in `B_DCMD` bounded (`1.0×` for PCMC/ACMC, `1.5×` for VMC, never `4×–6×`) and keep `B_COMP`/`B_ERR` loop gains consistent across `.qsch`, `.cir`, and `.asc`.
3. **Solver Options & Tank Initial Conditions**:
   - Always emit `.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-11 cshunt=1e-13 method=trap trtol=2` (`method=gear trtol=7` causes artificial damping errors and stalls on stiff SR commutations).
   - Always zero reactive primary tank nodes in `.ic`: `V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0` (plus `_2` nodes for `psfb-2ph`).
4. **QSPICE C++ Ø(.DLL) Controller Safety (`_ctrl.cpp`)**:
   - Compile strictly under C++98 (DMC & MSVC compatible).
   - Never set `Trunc()` step-rejection hooks inside the controller DLL; advance discrete state cleanly at fixed `T_sample` intervals with anti-windup clamping.

## 2. Topology & Model Parity Rules
1. **Primary Tank Order (`PSFB`)**: `sw_a -> L_LK -> pri_lk -> [Optional Clamp: D_CLMP1/2 or Active Clamp] -> C_BLK -> pri_hot -> L_PRI -> R_ISNS -> sw_b`. Place clamps on `pri_lk` **before** `C_BLK` so `C_BLK` maintains bipolar AC volt-second balance.
2. **Manufacturer `.SUBCKT` Pin Mapping**:
   - 3-pin MOSFET: `D G S`.
   - 4-pin Kelvin MOSFET (`hasKelvinPin`): `D G S Sk` (bind `Sk` to Kelvin return `sk_qX`, or source node when Kelvin is disabled).
   - CoolSiC thermal/TO-247-4 libs: normalize pin counts and deduplicate `.MODEL` / `.SUBCKT` blocks via `dedupeSpiceSubcktBlocks()` so shared diode MPNs (e.g., `C4D05120A` used for both primary and secondary RCD clamp) appear **exactly once**.
3. **Hybrid Capacitor Banks**: Emit every parallel capacitor branch (`Elec + Film + MLCC`) with `Rser` and `Lser` from `resolveEffectiveDcDcPassives` / `resolveEffectiveAcDcPassives`.

## 3. Schematic Geometry & Static Verification Checklist
- Run `findQspiceComponentOverlaps`, `findQspiceWirePinCollisions`, and `findQspiceUnnamedWireNets` across every generated `.qsch` and `_cblock.qsch` (must all return `[]` — zero `V(n01)` unnamed nets).
- Verify binary `.qraw` export uses Latin-1 header + little-endian IEEE-754 `Float64` rows matching variable count.
- Verify `.cir`, `.asc`, `.qsch`, and `.plecs` all use identical passives, clamp/snubber flags (`isSecRcSnubberActive`, `isSecRcdClampActive`), and control equations.
