---
name: capacitor-bank-emi
description: Multi-technology hybrid capacitor bank modeling (Al-Elec + Film + MLCC), MLCC Class-II DC bias derating, anti-resonance damping, Arrhenius L10 lifetime, and conducted DM/CM EMI filter design with Middlebrook stability and touch-current limits.
sources:
  - TI Application Note SLAA701B (LC Filter Design & Capacitor Ripple Current / dv/dt)
  - TI Application Bulletin SBVA012 (ESR, ESL, Ripple Current & Capacitor Lifespan)
  - TI Application Report SNVA489C (Input Conducted EMI Filter Design & Middlebrook Damping)
  - Cornell Dubilier Aluminum Electrolytic Capacitor Application Guide (Arrhenius L10 Life)
---

# Hybrid Capacitor Bank & Conducted EMI Filter Skill

Target modules: `src/engine/passiveDesignEngine.ts`, `src/data/passiveDatabase.ts`, `src/components/CapacitorBankAnalyzer.tsx`, `src/components/EmiFilterDesignAssistant.tsx`, `src/components/AllCapacitorsDesigner.tsx`.

## 1. Multi-Branch Hybrid Capacitor Bank Physics
Real power converters combine **Bulk Electrolytic** (energy storage / low-frequency hold-up), **DC-Link Film** (high $I_{\text{rms}}$ / medium frequency), and **MLCC** (low-ESL MHz commutation bypass).
1. **Per-Branch Complex Impedance**:
   $$Z_k(\omega) = R_{\text{esr},k} + j\left(\omega L_{\text{esl},k} - \frac{1}{\omega C_{\text{eff},k}(V_{\text{dc}})}\right), \qquad Y_k(\omega) = \frac{1}{Z_k(\omega)}$$
2. **MLCC DC-Bias Derating**: Class-II X7R/X5R ceramics lose `20–65%` of nominal $C$ under DC bias! Always compute $C_{\text{eff}}(V_{\text{dc}})$ from the voltage-derating curve before computing impedance, ripple voltage, or compensator $f_{z,\text{esr}}$.
3. **Admittance Current Sharing**:
   - Harmonic current in branch $k$ at harmonic $h$:
     $$I_{k,h} = I_{\text{tot},h} \cdot \frac{|Y_k(j 2\pi h f_{\text{sw}})|}{\left|\sum_i Y_i(j 2\pi h f_{\text{sw}})\right|}, \qquad I_{\text{rms},k} = \sqrt{\sum_h |I_{k,h}|^2}$$
   - Verify $I_{\text{rms},k} \le I_{\text{rated},k}(T_{\text{amb}}, f)$ for **every branch independently** (never just sum branch ripple ratings!).
4. **Anti-Resonance Detection**:
   - Parallel branches with mismatched $f_{\text{SRF}}$ ($L_{\text{esl,elec}}$ resonating with $C_{\text{film/mlcc}}$) produce high parallel impedance peaks $|Z_{\text{anti}}| \approx \frac{L_{\text{loop}}}{C_{\text{mlcc}} (R_{\text{esr,elec}} + R_{\text{esr,mlcc}})}$. Ensure ESR damping keeps $|Z(\omega)|$ bounded cleanly at $f_{\text{sw}}$ harmonics.

## 2. Arrhenius $L_{10}$ Lifetime & Voltage Derating
- Core hotspot temperature:
  $$T_{\text{core},k} = T_{\text{amb}} + P_{\text{esr},k} \cdot R_{\theta,k}, \qquad P_{\text{esr},k} = \sum_h I_{k,h}^2 R_{\text{esr},k}(h f_{\text{sw}})$$
- **Electrolytic Lifetime** (doubles per $10^\circ\text{C}$ below $T_{\max}$, plus voltage multiplier $M_V$):
  $$L_{10} = L_{\text{base}} \cdot M_V \cdot 2^{(T_{\max} - T_{\text{core}})/10}$$
- **Film Capacitor Lifetime** (Arrhenius + inverse power-law voltage stress):
  $$L_{\text{film}} = L_{\text{base}} \cdot \left(\frac{V_{\text{rated}}}{V_{\text{op}}}\right)^n \cdot 2^{(T_{\max} - T_{\text{core}})/10}$$
- Enforce DC voltage derating: $V_{\text{op}} \le 0.80\,V_{\text{rated}}$ (Electrolytic/Film), $\le 0.65\,V_{\text{rated}}$ (X7R MLCC), and warn if $L_{10} < 20,000\text{ h}$.

## 3. Conducted EMI Filter & Middlebrook Stability
1. **Differential-Mode (DM) & Common-Mode (CM) Separation**:
   - Estimate DM noise spectrum ($f_{\text{sw}}$ harmonics of discontinuous input current) vs CISPR 11/32 Class A / Class B quasi-peak & average limits (`150 kHz – 30 MHz`).
   - Effective DM inductance $L_{\text{dm,eff}} = L_{\text{dm}} + L_{\text{leakage,CM}}$; $C_x$ rated `X2` across line-neutral.
   - Effective CM inductance $L_{\text{cm}}$ (high-$\mu$ nanocrystalline/MnZn toroid) + $C_y$ (`Y2` line-to-PE).
2. **Safety Touch-Current Gate on $C_y$**:
   - Total $C_y$ capacitance is hard-capped by AC leakage current:
     $$I_{\text{leak}} = 2\pi f_{\text{line}} V_{\text{ac,max}} C_{y,\text{total}} \le 3.5\text{ mA (industrial)} \text{ or } 0.75\text{ mA (IT/medical)}$$
3. **Middlebrook Input Filter Stability**:
   - Verify filter output impedance peak $|Z_{\text{out,EMI}}(f)|_{\max} \ll |Z_{\text{in,conv}}(f)| = \frac{\eta V_{\text{in,min}}^2}{P_{\text{out}}}$ (add $R_d\text{–}C_d$ damping branch when $Q_{\text{EMI}} > 2$).
