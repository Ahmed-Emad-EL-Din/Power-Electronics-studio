---
name: pcmc-type2-control
description: Complete control-loop engineering for Peak Current-Mode Control (PCMC), Voltage-Mode Type-III (3P3Z), Average Current-Mode Control (ACMC/PFC), LLC PFM small-signal modeling, Op-Amp & OTA Type-II synthesis, Tustin digital 2P2Z/3P3Z, and DSP/MCU C-header porting.
sources:
  - R. B. Ridley, "A New Small-Signal Model for Current-Mode Control," Ph.D. Diss., Virginia Tech, 1990
  - TI Application Report SLVA662 (Type II Op-Amp & Transconductance Compensator Design)
  - TI Application Report SPRABE7A (Digital Peak Current Mode Control With Slope Compensation)
  - https://switchmode.io/resources/current-mode-compensator-design-part1
  - https://switchmode.io/resources/current-mode-compensator-design-part2
  - https://github.com/FulongLi/AIPE-Simulation-Skills/blob/main/pe-control-loop-debug/SKILL.md
  - https://github.com/FulongLi/AIPE-Simulation-Skills/blob/main/pe-dsp-fpga-control-debug/SKILL.md
---

# PCMC, Type-II/III & Digital DSP Control Skill

Target modules: `src/engine/dcdcEngine.ts`, `src/engine/acdcEngine.ts`, `src/components/SmallSignalDashboard.tsx`, `src/components/BodeStabilityGraph.tsx`, `src/engine/spiceNetlistExporter.ts`, `src/engine/qspiceExporter.ts`.

## 1. Ridley Peak Current-Mode Control (PCMC) Plant Model
Under PCMC with inner sense gain $R_i$ ($\Omega$) and external ramp slope $S_e$, the inductor current loop splits the $LC$ double pole into:
- **Dominant low-frequency output pole** $\omega_{p1}$ (Ridley load + current-loop damping):
  $$m_c = 1 + \frac{S_e}{S_n}, \qquad \omega_{p1} = \frac{1}{R_{\text{load}} C_o} + \frac{m_c D' - 0.5}{L_{o,\text{eq}} C_o f_{\text{eff}}}$$
  where for PSFB full-wave rectification $f_{\text{eff}} = 2 f_{\text{sw}}$ ($T_{s,\text{eff}} = 1/(2 f_{\text{sw}})$) and $D' = 1 - D_{\text{eff}}$; for primary-sensed current sense transformer/shunt, $R_i = R_{\text{sense}} / n$.
- **Exact DC control-to-output gain**:
  $$H_{\text{dc}} = \frac{R_{\text{load}}}{R_i} \cdot \frac{1}{1 + \frac{R_{\text{load}} T_{s,\text{eff}}}{L_{o,\text{eq}}}\left(m_c D' - 0.5\right)}$$
- **ESR zero**: $\omega_{z,\text{esr}} = \frac{1}{R_{\text{esr}} C_o}$.
- **Sample-and-hold subharmonic double pole** at $\omega_n = \pi f_{\text{eff}}$:
  $$H_e(s) = \frac{1}{1 + \frac{s}{\omega_n Q_p} + \frac{s^2}{\omega_n^2}}, \qquad Q_p = \frac{1}{\pi (m_c D' - 0.5)}$$
  Enforce $m_c > \frac{0.5}{D'}$ and target $Q_p \le 1.2$ across the entire input line range $[V_{\text{in,min}}, V_{\text{in,max}}]$ (checking worst-case $D'_{\min} = 1 - D_{\text{eff,max}}$ at $V_{\text{in,min}}$).

## 2. Type-II (2P2Z) Synthesis — Op-Amp & OTA ($g_m$)
Because PCMC has only $\sim -90^\circ$ plant phase near crossover ($f_c \in [f_{\text{sw}}/20, f_{\text{sw}}/6]$), Type-II provides up to $+90^\circ$ boost:
$$G_c(s) = \frac{\omega_{p0}}{s} \cdot \frac{1 + s/\omega_z}{1 + s/\omega_p}$$
1. Required boost at $f_c$: $\phi_{\text{boost}} = \text{PM}_{\text{target}} - \angle H_p(j\omega_c) - \angle e^{-j\omega_c T_d} - 90^\circ$.
2. $k$-factor symmetric placement ($f_z f_p = f_c^2$):
   $$k = \tan\!\left(45^\circ + \frac{\phi_{\text{boost}}}{2}\right), \qquad f_z = \frac{f_c}{k}, \qquad f_p = \min\!\left(f_c \cdot k,\; f_{\text{esr}},\; 0.45 f_{\text{sw}}\right)$$
3. Exact gain magnitude $G = 1 / |H_p(j\omega_c)|$ fixes $R_2, C_1, C_2$ (TI `SLVA662`):
   - **Op-Amp Type-II** (`COMP`–`FB` feedback):
     $$R_2 = G\,R_1 \frac{f_p}{f_p - f_z} \frac{\sqrt{1+(f_c/f_p)^2}}{\sqrt{1+(f_z/f_c)^2}}, \quad C_1 = \frac{1}{2\pi f_z R_2}, \quad C_2 = C_1 \frac{f_z}{f_p - f_z}$$
   - **OTA ($g_m$) Type-II** (`COMP` to `GND`, shunt termination):
     $$R_2 = G \frac{R_1 + R_4}{R_4\, g_m} \frac{f_p}{f_p - f_z} \frac{\sqrt{1+(f_c/f_p)^2}}{\sqrt{1+(f_z/f_c)^2}}$$
   - Snap $R_1, R_2, R_4$ to E96 1%, clamp $C_1 \le 47\text{ nF}$ and $C_2 \ge 15\text{ pF}$ (C0G/NP0) while preserving exact $f_z, f_p$.

## 3. Voltage-Mode Type-III (3P3Z), ACMC/PFC & LLC PFM Loops
- **Type-III (Voltage-Mode PSFB)**: When $-180^\circ$ $LC$ double pole sits well below $f_c$, add a second zero-pole pair via input lead branch ($R_3, C_3$ across $R_1$) to provide up to $+150^\circ$ phase boost ($k_{\text{III}} = \tan(45^\circ + \phi_{\text{boost}}/4)$). Keep $f_c \notin [0.7 f_0, 1.4 f_0]$ to avoid resonance gain-drop hazards.
- **AC-DC PFC Loop Separation**: Keep outer DC-bus voltage loop crossover $f_{c,v} \le 10\text{–}15\text{ Hz}$ (below $2 f_{\text{line}} = 100/120\text{ Hz}$ ripple to prevent 3rd-harmonic input current distortion!) and inner average current loop $f_{c,i} \in [f_{\text{sw}}/15, f_{\text{sw}}/8]$ with $V_{\text{dc}}$ feedforward.
- **LLC PFM Small-Signal**: Account for operating-point-dependent $f_{\text{sw}}(V_{\text{in}}, I_o)$ beat-pole shift ($f_{\text{beat}} = |f_{\text{sw}} - f_r|$) above/below resonance.

## 4. Digital DSP / MCU Porting & Anti-Windup
- Include full digital delay $T_d = T_{\text{adc}} + T_{\text{comp}} + 0.5\,T_{\text{pwm}}$ (ZOH + shadow-load PWM update) in phase-margin evaluation!
- Discretize analog $G_c(s)$ via frequency-pre-warped Tustin transform ($f_c$) into Direct Form II / Transposed Direct Form II (`b0, b1, b2, a1, a2` with $a_1 + a_2 = 1$).
- Verify integrator anti-windup clamping (`[u_min, u_max]`), Q15/Q31 or `float32` coefficient saturation, and SPICE `B_COMP`/`B_DCMD` behavioral parity (avoiding excess proportional ripple feedthrough into phase-shift modulators).
