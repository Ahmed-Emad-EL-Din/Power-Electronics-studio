---
name: hf-magnetics-thermal
description: High-frequency transformer and inductor design using iGSE non-sinusoidal core loss, Dowell/Litz AC proximity factor, air-gap fringing loss, saturation vs temperature-derated Bsat, window fill factor, and thermal hotspot rise.
sources:
  - K. Venkatachalam, C. R. Sullivan, T. Abdallah, H. Tacca, "Accurate Prediction of Ferrite Core Loss with Nonsinusoidal Waveforms Using Only Steinmetz Parameters" (IEEE COMPEL 2002 - iGSE)
  - P. L. Dowell, "Effects of Eddy Currents in Transformer Windings" (Proc. IEE, 1966)
  - R. P. Wojda & M. K. Kazimierczuk, "Winding Resistance of Litz-Wire and Multi-Strand Inductors"
  - Dartmouth Magnetics Group / PSMA High-Frequency Magnetics Design & Winding Loss Overview
  - Columbia MP-Lab Enhanced Area Product Method (iGSE + Dowell)
---

# High-Frequency Magnetics & Thermal Skill

Target modules: `src/engine/passiveDesignEngine.ts`, `src/engine/dcdcEngine.ts`, `src/engine/acdcEngine.ts`, `src/components/WindingWindowVisualizer.tsx`, `src/components/MagneticSaturationPanel.tsx`, `src/components/BhLoopVisualizer.tsx`.

## 1. Core Selection & Saturation Margins
1. **Transformer Peak Flux Density**:
   - PSFB / LLC square-wave volt-second check at worst-case (`Vin_max_V`, min frequency / max pulse):
     $$B_{\text{pk}} = \frac{V_{\text{pri,max}} \cdot D_{\text{eff,max}}}{4\,f_{\text{sw}}\,N_p\,A_e}$$
     (Note factor $2$ for bipolar unipolar-half-cycle vs $4$ for full bipolar peak-to-zero $B_{\text{pk}} = \Delta B / 2$).
   - **Temperature-Derated $B_{\text{sat}}(T_c)$**: Ferrites (TDK PC95/N87/3C95) lose saturation flux density at $100\text{–}120^\circ\text{C}$ ($B_{\text{sat}}(100^\circ\text{C}) \approx 390\text{–}410\text{ mT}$ vs $500\text{ mT}$ at $25^\circ\text{C}$). Enforce $B_{\text{pk}} \le 0.75\,B_{\text{sat}}(T_{\text{core}})$ for transformers and $B_{\text{pk,DC+AC}} \le 0.80\,B_{\text{sat}}(T_{\text{core}})$ for DC-biased filter/PFC inductors.
2. **Air-Gap & Fringing Flux**:
   - Inductor gap length $l_g \approx \mu_0 N^2 A_e / L - l_e / \mu_r$; compute Carter / McLyman fringing flux factor $F_f = 1 + \frac{l_g}{\sqrt{A_e}} \ln\!\left(\frac{2 G}{l_g}\right)$ and update effective turns/inductance rather than ignoring gap fringing.
   - Keep windings stepped back from discrete center-leg gaps ($\ge 2\,l_g$) or use distributed-gap powder cores (`Sendust` / `High Flux` / `Kool Mµ`) for PFC chokes with high DC/line-frequency bias.

## 2. Core Loss — Original Steinmetz vs iGSE
Never apply sinusoidal OSE ($P_v = k f^\alpha B_{\text{pk}}^\beta$) blindly to rectangular/trapezoidal PSFB or PFC waveforms!
- Use **iGSE** (Venkatachalam & Sullivan) using only standard Steinmetz parameters $(k, \alpha, \beta)$:
  $$P_v = \frac{1}{T} \int_0^T k_i \left|\frac{dB}{dt}\right|^\alpha (\Delta B)^{\beta - \alpha}\,dt, \qquad k_i = \frac{k}{(2\pi)^{\alpha - 1} \int_0^{2\pi} |\cos\theta|^\alpha 2^{\beta - \alpha}\,d\theta}$$
- Apply temperature correction curve $f_T(T_{\text{core}})$ centered near the ferrite loss minimum ($\sim 80\text{–}100^\circ\text{C}$ for PC95/N97).

## 3. Winding Loss — Skin Depth, Litz & Dowell Proximity Factor
1. **Skin Depth in Copper** at $T_w \approx 100^\circ\text{C}$ ($\rho_{\text{Cu},100^\circ\text{C}} \approx 2.25\times 10^{-8}\ \Omega\cdot\text{m}$):
   $$\delta(f) = \sqrt{\frac{\rho_{\text{Cu}}(T_w)}{\pi \mu_0 f}} \approx \frac{76\text{ mm}}{\sqrt{f\text{ [Hz]}}}$$
2. **Dowell Proximity Factor $F_r = R_{\text{ac}} / R_{\text{dc}}$**:
   - Penetration ratio $\Delta = \frac{d_{\text{eff}}}{\delta} \sqrt{\eta}$ where $\eta$ is layer porosity factor ($d_{\text{eff}} = \sqrt{\pi/4}\,d_{\text{strand}}$ for round/Litz strands).
   - For $m$ layers (halved by P-S-P winding interleaving!):
     $$F_r = \Delta \left[\frac{\sinh(2\Delta) + \sin(2\Delta)}{\cosh(2\Delta) - \cos(2\Delta)} + \frac{2(m^2 - 1)}{3}\,\frac{\sinh(\Delta) - \sin(\Delta)}{\cosh(\Delta) + \cos(\Delta)}\right]$$
   - Enforce **Litz strand gauge selection** such that $d_{\text{strand}} \le 1.2\,\delta(f_{\text{sw}})$ (e.g., AWG 38–42 at $65\text{–}200\text{ kHz}$), and compute harmonic-weighted $I_{\text{rms},h}^2 R_{\text{ac}}(h f_{\text{sw}})$.

## 4. Window Fit, Isolation & Thermal Rise
- **Bobbin Fill Factor**: Enforce $K_u = \frac{N_{\text{pri}} A_{\text{Cu,pri}} + N_{\text{sec}} A_{\text{Cu,sec}}}{A_w} \le 0.42$ for Litz/bobbin-wound transformers (accounting for insulation tape, triple-insulated wire / margin tape for IEC 60950/62368 reinforced isolation).
- **Thermal Estimation**: Compute $R_{\theta,\text{core}} \approx 53\,(V_e\text{ [cm}^3\text{]})^{-0.54}\ [^\circ\text{C/W}]$ (or empirical surface area convection) and enforce $\Delta T_{\text{mag}} + T_{\text{amb}} \le 110^\circ\text{C}$ ($125^\circ\text{C}$ max hotspot).
