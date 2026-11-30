---
name: semiconductor-soa-gatedrive
description: Si, SiC, and GaN MOSFET/diode switching loss, Coss(er)/Coss(tr), Qrr reverse recovery, Kelvin-source gate drive, Miller dv/dt immunity, Rds(on)(Tj) thermal-electrical iteration, SOA derating, and current-sense/OCP sizing.
sources:
  - Infineon Application Note (Isolated Gate Driving Solutions - EiceDRIVER & CoolSiC)
  - Infineon CoolSiC MOSFET 650V & OptiMOS3 200V Thermal/Switching Datasheet Models
  - Vishay AN833 (Synchronous Rectifier Switching & Body Diode Qrr)
---

# Semiconductor Loss, SOA & Gate-Drive Engineering Skill

Target modules: `src/engine/dcdcEngine.ts`, `src/engine/acdcEngine.ts`, `src/engine/spiceModelLibrary.ts`, `src/components/GateDriveAnalysisPanel.tsx`, `src/components/SemiconductorThermalDeratingPanel.tsx`, `src/components/ProtectionCurrentSensePanel.tsx`.

## 1. Technology-Specific Gate Drive & Parasitics
| Technology | Recommended $V_{\text{gs,on}} / V_{\text{gs,off}}$ | Key Risk | Design Rule |
| --- | --- | --- | --- |
| **Si Trench / SJ MOSFET** | `+10..12 V / 0 V` | Body diode $Q_{\text{rr}}$ during hard-commutation; high $C_{\text{oss}}$ nonlinearity | Use `Coss_er` for $E_{\text{oss}}$ and `Coss_tr` for ZVS $t_{\text{dead}}$ |
| **SiC MOSFET (CoolSiC)** | `+15..18 V / 0..-3 V` | High $R_{\text{ds(on)}}$ sensitivity if under-driven (`< 15 V`); low $V_{\text{th}}$ (~`4 V`) $dv/dt$ turn-on | Prefer 4-pin Kelvin source (`sk`) to decouple $L_s \frac{di}{dt}$; keep $R_{g,\text{ext}} \ge 2.2\text{–}4.7\ \Omega$ |
| **GaN HEMT** | `+5..6 V / 0..-2 V` | Strict gate breakdown (`~7 V` max) & 3rd-quadrant $V_{\text{SD}} \approx 1.8\text{–}2.5\text{ V}$ dead-time loss | Tight $t_{\text{dead}}$ (`20–60 ns`) + active Miller clamp / zero-inductance driver loop |

- **Gate Drive Power**: $P_{\text{drv}} = N_{\text{sw}} \cdot Q_g(V_{\text{gs}}) \cdot V_{\text{gs}} \cdot f_{\text{sw}}$; peak gate current $I_{g,\text{pk}} \approx \frac{V_{\text{gs}} - V_{\text{plt}}}{R_{g,\text{drv}} + R_{g,\text{ext}} + R_{g,\text{int}}/N_{\parallel}}$.
- **Miller $dv/dt$ Immunity**: Check induced gate bump $\Delta V_g = C_{\text{rss}} \cdot \frac{dV_{\text{ds}}}{dt} \cdot (R_{g,\text{off}} + R_{g,\text{int}}) < V_{\text{th}}(T_{j,\max}) - V_{\text{gs,off}}$.

## 2. Electro-Thermal Iteration ($R_{\text{ds(on)}}(T_j)$)
Never evaluate conduction loss using only $25^\circ\text{C}$ $R_{\text{ds(on)}}$!
1. Iterate $T_j$ until convergence ($|\Delta T_j| < 0.2^\circ\text{C}$):
   $$R_{\text{ds(on)}}(T_j) = R_{\text{ds(on)},25^\circ\text{C}} \cdot \left(1 + \alpha_T\right)^{(T_j - 25)/100} \quad (\text{or } (T_j + 273)/298)^{\gamma}$$
   (Si MOSFETs typically increase $1.7\text{–}2.1\times$ at $125^\circ\text{C}$; SiC MOSFETs increase $1.25\text{–}1.45\times$).
2. Divide conduction current across $N_{\parallel}$ parallel devices with current-sharing derating ($k_{\text{share}} \approx 1.05\text{–}1.15$):
   $$P_{\text{cond,each}} = \left(\frac{I_{\text{rms}}}{N_{\parallel}}\right)^2 k_{\text{share}}\, R_{\text{ds(on)}}(T_j)$$
3. Switching loss:
   - Under verified ZVS turn-on, $E_{\text{on}} \approx 0$ (retain hysteresis $E_{\text{oss,hyst}}$ only); include $E_{\text{off}}(I_{\text{turnoff}}, V_{\text{bus}}, R_g)$ and dead-time body-diode conduction $V_{\text{SD}} I_{\text{pk}} t_{\text{dead}} f_{\text{sw}}$.
   - Under hard turn-on (lost ZVS or CCM boost PFC), include full $E_{\text{on}} + E_{\text{oss}} + Q_{\text{rr}} V_{\text{bus}}$.
4. **Junction Temperature**:
   $$T_j = T_{\text{amb}} + P_{\text{tot,each}}\left(R_{\theta\text{JC}} + R_{\theta\text{CS}}\right) + \left(N_{\text{heatsink}} P_{\text{tot,each}}\right) R_{\theta\text{SA}}$$

## 3. Voltage Derating & Current-Sense / OCP Design
- **Voltage Safety Margin**: Enforce $V_{\text{ds,pk}} \le 0.80\,V_{\text{BR,min}}$ (accounting for secondary ringing / primary leakage clamp overshoot). Alert `danger` if $> 90\%$, `warning` if $> 80\%$.
- **Thermal Margin**: Enforce $T_j \le 0.85\,T_{j,\max}$ (e.g., $\le 127^\circ\text{C}$ for $150^\circ\text{C}$ Si; $\le 148^\circ\text{C}$ for $175^\circ\text{C}$ SiC).
- **Current Sense (`Rsense_mOhm`) & Blanking**:
  - Normalize `Rsense_mOhm` to `[0.5, 200] mΩ` (`normalizeImportedDcDcState`).
  - Size CT burden or shunt so $V_{\text{sense,ocp}} = (1.2\text{–}1.35)\,I_{\text{pri,pk}} R_{\text{sense}}$ stays within controller comparator common-mode range (`0.5–1.5 V` for PCMC, $< 0.5\text{ W}$ shunt dissipation) with RC leading-edge blanking $\tau_{\text{leb}} \approx 50\text{–}150\text{ ns} < t_{\text{on,min}}$.
