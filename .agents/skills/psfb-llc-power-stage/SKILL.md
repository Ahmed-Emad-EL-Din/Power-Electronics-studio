---
name: psfb-llc-power-stage
description: Physics-first power-stage design, ZVS energy & dead-time bounding, transformer turns synchronization, DC-blocking capacitor sizing, clamp/snubber synthesis, and AC-DC PFC cascade coupling for PSFB, LLC, and Totem-Pole/Boost PFC converters.
sources:
  - TI Power Supply Design Seminar SLUP414 (Phase-Shifted Full-Bridge Converter Fundamentals)
  - TI Application Note SDAA262 (Design Considerations of Active Clamping Circuit in Full Bridge Converter)
  - TI Application Report SPRABR1 (PSFB Control Using C2000 Microcontrollers)
  - Vishay Siliconix AN833 (Switching Analysis of SR MOSFETs With PSFB Converter)
  - Infineon AN-1160 & EVAL_600W_12V_LLC_C7 (LLC FHA & ZVS Design)
  - Infineon REF_3K3W_HFHD_PSU & TI TIDUET7G (CCM Totem-Pole PFC + Isolated DC-DC)
---

# PSFB, LLC & AC-DC PFC Power-Stage Physics Skill

Target modules: `src/engine/dcdcEngine.ts`, `src/engine/acdcEngine.ts`, `src/engine/autoOptimizer.ts`, `src/engine/systemCascadeEngine.ts`.

## 1. PSFB Physics & ZVS Operating Boundaries
1. **Turns Ratio & Duty-Cycle Loss**:
   - Keep `Np_turns` and `Ns_turns` strictly integer and synchronized with `turnsRatio_n = Np_actual / Ns_actual` via `syncDcdcTurnsRatioState`.
   - Effective duty cycle vs applied phase-shift duty:
     $$D_{\text{eff}} = \frac{V_{\text{out}} + V_{\text{rect,drop}}}{V_{\text{in}} / n}, \qquad \Delta D = \frac{4\,L_{\text{lk}}\,I_{o,\text{ref}}\,f_{\text{sw}}}{V_{\text{in}}}, \qquad D_{\text{applied}} = D_{\text{eff}} + \Delta D$$
   - At `Vin_min_V`, verify $D_{\text{applied,max}} \le 0.94$ (leaving dead-time margin); otherwise trigger `dcdc-duty-saturation` and reduce $n$ or $L_{\text{lk}}$.
2. **Leading vs Lagging Leg ZVS**:
   - **Leading leg** ($Q_1/Q_2$): Assisted by reflected load current $I_o/n + I_{m,\text{pk}}$; achieves ZVS easily down to light load.
   - **Lagging leg** ($Q_3/Q_4$): Only resonant leakage energy $\frac{1}{2} L_{\text{lk}} I_{\text{pri,turnoff}}^2$ (minus reflected transformer/SR capacitance) discharges $2\,C_{\text{oss(tr)}} + C_{\text{stray}}$ across $V_{\text{in}}$ within $t_{\text{dead}}$.
   - Use **$C_{\text{oss(er)}}$** (energy-related) for stored energy / hard-switching loss and **$C_{\text{oss(tr)}}$** (time-related) for dead-time voltage slew:
     $$t_{\text{ZVS,req}} \approx \frac{2\,C_{\text{oss(tr)}}\,V_{\text{in}}}{I_{\text{pri,turnoff}}}, \qquad t_{\text{dead}} \ge 1.25\,t_{\text{ZVS,req}}$$
   - Bound `deadTime_ns`: too short causes partial hard turn-on; too long lets resonant tank reverse and lose ZVS (valley-switching loss).
3. **DC-Blocking Capacitor (`C_blk`) & Primary/Secondary Clamps**:
   - Always include series `C_blk` on PSFB primaries to prevent volt-second imbalance core saturation; verify $f_{\text{blk}} = \frac{1}{2\pi\sqrt{L_{\text{lk}} C_{\text{blk}}}} \ll f_{\text{sw}}$ (typically $\le f_{\text{sw}}/6$) and size for full primary RMS current + AC ripple voltage stress ($\Delta V_{C\text{blk}} = I_{\text{pri,rms}}/(2 f_{\text{sw}} C_{\text{blk}})$).
   - **Secondary voltage stress**: Resonance between $L_{\text{lk}}/n^2$ and $C_{\text{oss,SR}}$ drives ideal ringing up to $2 V_{\text{sec}}$. Size RC snubber (`Rsnub`, `Csnub`) from parasitic tank impedance $Z_0 = \sqrt{(L_{\text{lk}}/n^2)/C_{\text{oss,SR}}}$ ($R_{\text{snub}} \approx Z_0$) or enable active/RCD clamp (`Vpk <= 0.80 * V_BR_SR`).

## 2. LLC Resonant Tank Design (FHA)
1. **Resonant Frequencies & Ratios**:
   $$f_r = \frac{1}{2\pi\sqrt{L_r C_r}}, \quad L_n = \frac{L_m}{L_r}, \quad Z_0 = \sqrt{\frac{L_r}{C_r}}, \quad R_{\text{ac}} = \frac{8 n^2}{\pi^2}\frac{V_{\text{out}}^2}{P_{\text{out}}}, \quad Q = \frac{Z_0}{R_{\text{ac}}}$$
2. **FHA Voltage Gain & Inductive ZVS Region**:
   $$M(f_n, Q, L_n) = \frac{1}{\sqrt{\left(1 + \frac{1}{L_n}\left(1 - \frac{1}{f_n^2}\right)\right)^2 + Q^2\left(f_n - \frac{1}{f_n}\right)^2}}$$
   - Verify at `Vin_min_V` (max required gain $M_{\max}$) that the operating point remains **strictly to the right of the peak gain ridge** (inductive ZVS region, $dM/df_n < 0$)—never allow entry into the capacitive ZCS region!
   - Verify peak magnetizing current $I_{m,\text{pk}} = \frac{n V_{\text{out}}}{4 L_m f_{\text{sw}}}$ is sufficient to charge/discharge $2 C_{\text{oss(tr)}}$ within $t_{\text{dead}}$ at no load.

## 3. AC-DC PFC Front-End & 2-Stage Cascade Coupling
1. **Topologies**: Support Classic CCM Boost, Dual-Boost Bridgeless, and 1-Phase / 2-Phase Interleaved Totem-Pole PFC (SiC/GaN fast legs + low-frequency synchronous return leg).
2. **Boost Inductor & Ripple**: Size $L_{\text{pfc}}$ at worst-case low-line peak ($\sqrt{2}\,V_{\text{ac,min}}$) for target $\Delta I_L \le 25\text{–}40\%$ of $I_{\text{in,pk}}$; for 2-phase interleaving ($180^\circ$), compute net bulk ripple cancellation factor $K_{\text{cancel}}(D)$.
3. **2-Stage Cascade (`systemCascadeEngine.ts`)**: Propagate $V_{\text{dc,bus}}$ (including $2 f_{\text{line}}$ bus ripple valley $V_{\text{dc,min}}$) into DC-DC `Vin_nom_V` / `Vin_min_V` when linked, and restore standalone specs cleanly on unlink.
