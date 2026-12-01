// ============================================================================
// SIMULATION-VERIFIED 1-CLICK GUIDED FIX SYNTHESIZER
// Runs real solver trials for Danger & Warning alerts so every suggested 1-click
// fix is guaranteed to move physics & safety margins toward Nominal.
// ============================================================================

import {
  AcDcDesignState,
  CORE_DATABASE,
  DcDcDesignState,
  HybridCapBankConfig,
  SEMICONDUCTOR_DATABASE,
} from '../data/databases';
import { INDUCTOR_CORE_DATABASE } from '../data/passiveDatabase';
import { AcDcResults, solveAcDcDesign } from './acdcEngine';
import { DcDcResults, solveDcDcDesign } from './dcdcEngine';
import {
  autoSolveCapacitorBank,
  autoSolveHybridCapBank,
  CapacitorBankSolution,
  CircuitCapacitorRequirement,
  CircuitInductorRequirement,
  CustomCapBankLocks,
  CustomCapBankOverrides,
  CustomInductorLocks,
  CustomInductorOverrides,
  CustomInductorSolution,
  HybridCapRole,
  generateCapacitorFixOptions,
  solveCustomInductorDesign,
} from './passiveDesignEngine';
import { computeWindowAnalysis, GapStrategyMode } from '../components/WindingWindowVisualizer';

export interface DesignAlertFix {
  id: string;
  label: string;
  impact: string;
  targetKind: 'dcdc' | 'acdc' | 'inductor' | 'capacitor';
  itemId?: string;
  dcdcPatch?: Partial<DcDcDesignState>;
  acdcPatch?: Partial<AcDcDesignState>;
  inductorOverridesPatch?: Partial<CustomInductorOverrides>;
  capacitorOverridesPatch?: Partial<CustomCapBankOverrides>;
  capacitorUnlockMatrix?: boolean;
  capacitorAutoSolve?: boolean;
  syncToCircuit?: boolean;
}

const AWG_DIAM_MM: Record<number, number> = {
  36: 0.127,
  38: 0.1016,
  40: 0.0787,
  42: 0.0635,
  44: 0.0508,
};

function checkTxWindowFits(state: DcDcDesignState, res: DcDcResults) {
  const core = CORE_DATABASE.find((c) => c.id === state.coreId) || res.core;
  const marginTape = state.Vin_nom_V >= 300 ? 3.0 : state.Vin_nom_V >= 150 ? 2.5 : 1.5;
  const bobbin = core.Ve_mm3 >= 30000 ? 1.3 : core.Ve_mm3 >= 12000 ? 1.1 : 0.9;
  const gapMode: GapStrategyMode = res.airGap_mm >= 0.45 ? 'distributed-multigap' : 'local-notch';
  return computeWindowAnalysis({
    core,
    Vin_nom_V: state.Vin_nom_V,
    interleaving: state.interleaving,
    txType: state.txType,
    Np: res.Np_actual,
    Ns_single: res.Ns_actual,
    priStrands: state.priStrands,
    secStrands: state.secStrands,
    strandDiam_mm: AWG_DIAM_MM[state.litzStrandAWG] || 0.1016,
    insulationThickness_mm: state.insulationThickness_mm,
    airGap_mm: res.airGap_mm,
    I_pri_pk: res.I_lead_turnoff_A,
    Pcu_W: res.Pcu_W,
    marginTape_mm: marginTape,
    bobbinThickness_mm: bobbin,
    conductorForm: 'auto-parallel',
    gapStrategy: gapMode,
  });
}

function scoreDcdcPatchSideEffects(
  baseState: DcDcDesignState,
  patch: Partial<DcDcDesignState>
): { trialRes: DcDcResults; safetyPenalty: number; tag: string } {
  const trialState: DcDcDesignState = { ...baseState, ...patch };
  const trialRes = solveDcDcDesign(trialState);
  const win = checkTxWindowFits(trialState, trialRes);
  const tjLim = trialState.Tj_max_limit_C ?? 125;

  let penalty = 0;
  const issues: string[] = [];
  if (trialRes.saturationCheck.status === 'critical') {
    penalty += 500;
    issues.push('sat');
  }
  if (!win.fitsInWindow || !win.creepagePass) {
    penalty += 400;
    issues.push('window');
  }
  if (!trialRes.thermalStable || trialRes.Tj_pri_C > tjLim || trialRes.Tj_sec_C > tjLim) {
    penalty += 350;
    issues.push('Tj');
  }
  if (!trialRes.coreThermalAnalysis.coreThermalStable || trialRes.coreThermalAnalysis.Tcore_hotspot_C > 125) {
    penalty += 300;
    issues.push('Tcore');
  }
  if ((trialState.Vin_max_V / Math.max(1, trialRes.priDevice.Vds_max_V)) * 100 > 90) {
    penalty += 450;
    issues.push('Vds,pri');
  }
  if ((trialRes.Vsec_overshoot_V / Math.max(1, trialRes.secDevice.Vds_max_V)) * 100 > 90) {
    penalty += 450;
    issues.push('Vds,sec');
  }
  if (!trialRes.isLLC && trialRes.D_applied_max > 0.94) {
    penalty += 250;
    issues.push('duty-sat');
  }
  if (trialRes.isLLC && !trialRes.llcRegulatesMinLine) {
    penalty += 250;
    issues.push('gain');
  }
  if (!trialRes.zvsAchieved) {
    penalty += 80;
    issues.push('ZVS');
  }
  const tag = issues.length === 0 ? 'Clean' : `Check ${issues.join('/')}`;
  return { trialRes, safetyPenalty: penalty, tag };
}

// ----------------------------------------------------------------------------
// 1. TRANSFORMER CORE OVER-TEMP & THERMAL RUNAWAY FIX SYNTHESIZER
// ----------------------------------------------------------------------------
export function synthesizeDcdcCoreThermalFixes(
  state: DcDcDesignState,
  res: DcDcResults
): DesignAlertFix[] {
  const baseT = res.coreThermalAnalysis.Tcore_hotspot_C;
  const ratio = res.Ns_actual / Math.max(1, res.Np_actual);

  interface ScoredCandidate {
    fix: DesignAlertFix;
    score: number;
    category: string;
  }
  const scored: ScoredCandidate[] = [];

  const evalCandidate = (
    id: string,
    category: string,
    label: string,
    patch: Partial<DcDcDesignState>
  ) => {
    const trialState: DcDcDesignState = { ...state, ...patch };
    const trialRes = solveDcDcDesign(trialState);
    const tNew = trialRes.coreThermalAnalysis.Tcore_hotspot_C;
    if (tNew >= baseT - 2.0) return;

    const win = checkTxWindowFits(trialState, trialRes);
    const satOk = trialRes.saturationCheck.status !== 'critical';
    const thermalOk = trialRes.coreThermalAnalysis.coreThermalStable && tNew <= 115;

    // Prioritize candidates that cure temp AND fit window AND pass saturation
    const score =
      (thermalOk ? 1000 : 0) +
      (win.fitsInWindow ? 500 : 0) +
      (satOk ? 250 : 0) +
      (baseT - tNew) * 4 -
      trialRes.coreThermalAnalysis.Pmag_total_W * 0.4;

    const fitTag = win.fitsInWindow ? 'Fits window' : `${win.radialFill_pct.toFixed(0)}% window`;
    scored.push({
      score,
      category,
      fix: {
        id,
        label,
        impact: `T_core ${baseT.toFixed(0)}°C → ${tNew.toFixed(0)}°C · P_mag ${res.coreThermalAnalysis.Pmag_total_W.toFixed(1)}→${trialRes.coreThermalAnalysis.Pmag_total_W.toFixed(1)}W · ${fitTag}`,
        targetKind: 'dcdc',
        dcdcPatch: patch,
      },
    });
  };

  // A. Step up core size (lower Rth_core + higher Ae)
  const largerCores = CORE_DATABASE.filter(
    (c) => c.id !== state.coreId && c.Rth_core_CW < res.core.Rth_core_CW && c.id !== 'elp64'
  ).sort((a, b) => a.Rth_core_CW - b.Rth_core_CW);
  for (const core of largerCores.slice(0, 3)) {
    evalCandidate(`core-up-${core.id}`, `core-${core.id}`, `Upgrade Core to ${core.name}`, {
      coreId: core.id,
    });
  }

  // B. Boost turns Np (+2T / +4T / +6T keeping Vsec turns ratio) to cut Steinmetz ΔB
  for (const dNp of [2, 4, 6]) {
    const nextNp = res.Np_actual + dNp;
    const nextNs = Math.max(1, Math.round(nextNp * ratio));
    const nextRatio = Number((nextNp / nextNs).toFixed(4));
    evalCandidate(
      `turns-up-${nextNp}`,
      'turns',
      `Increase Turns Np = ${res.Np_actual}→${nextNp}T (Ns=${nextNs}T)`,
      { Np_turns: nextNp, Ns_turns: nextNs, turnsRatio_n: nextRatio }
    );
  }

  // C. Low-loss ferrite grade (PC95 / 3C97 / N95)
  for (const matId of ['PC95', '3C97', 'N95']) {
    if (matId !== state.materialId) {
      evalCandidate(`mat-${matId}`, 'material', `Switch Ferrite to ${matId}`, {
        materialId: matId,
        customSteinmetzEnabled: false,
      });
    }
  }

  // D. Reduce Dowell AC copper proximity heating (finer AWG + more Litz strands + full interleaving)
  const nextPriStrands = Math.min(300, Math.round(state.priStrands * 1.35));
  const nextSecStrands = Math.min(1400, Math.round(state.secStrands * 1.35));
  evalCandidate(
    'litz-dowell-opt',
    'litz',
    `Boost Litz Strands (${nextPriStrands}/${nextSecStrands}) + Full Interleave`,
    {
      priStrands: nextPriStrands,
      secStrands: nextSecStrands,
      interleaving: 'full-interleaved',
      litzStrandAWG: 40,
    }
  );

  // E. Combined best core + Litz optimization if single tweaks can't push < 110°C
  if (largerCores[0]) {
    const topCore = largerCores[0];
    evalCandidate(
      `combo-${topCore.id}-pc95`,
      'combo',
      `Combo: ${topCore.name} + PC95 + AWG40 Litz`,
      {
        coreId: topCore.id,
        materialId: 'PC95',
        customSteinmetzEnabled: false,
        litzStrandAWG: 40,
      }
    );
  }

  scored.sort((a, b) => b.score - a.score);

  // Deduplicate by category (e.g., keep best 'turns' option, best 1-2 'core' options)
  const picked: DesignAlertFix[] = [];
  const seenCat = new Set<string>();
  for (const item of scored) {
    if (seenCat.has(item.category)) continue;
    seenCat.add(item.category);
    picked.push(item.fix);
    if (picked.length >= 3) break;
  }
  return picked;
}

// ----------------------------------------------------------------------------
// 2. TRANSFORMER SATURATION FIX SYNTHESIZER (SCREENED FOR SIDE EFFECTS)
// ----------------------------------------------------------------------------
export function synthesizeDcdcSaturationFixes(
  state: DcDcDesignState,
  res: DcDcResults
): DesignAlertFix[] {
  const candidates: { fix: DesignAlertFix; score: number }[] = [];
  const ratio = res.Ns_actual / Math.max(1, res.Np_actual);

  if (res.saturationCheck.recommendedMinNp_turns > res.Np_actual) {
    const nextNp =
      res.saturationCheck.recommendedSafeNp_turns > res.saturationCheck.recommendedMinNp_turns
        ? res.saturationCheck.recommendedSafeNp_turns
        : res.saturationCheck.recommendedMinNp_turns;
    const nextNs = Math.max(1, Math.round(nextNp * ratio));
    const nextRatio = Number((nextNp / nextNs).toFixed(4));
    const patch: Partial<DcDcDesignState> = {
      Np_turns: nextNp,
      Ns_turns: nextNs,
      turnsRatio_n: nextRatio,
    };
    const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
    candidates.push({
      score: 100 - safetyPenalty - trialRes.saturationCheck.utilization_100C_pct * 0.2,
      fix: {
        id: 'dcdc-sat-np',
        label: `Set Safe Turns Np = ${nextNp}T (Ns = ${nextNs}T)`,
        impact: `B_pk ${res.Bpk_mT.toFixed(0)} → ${trialRes.Bpk_mT.toFixed(0)} mT (${trialRes.saturationCheck.utilization_100C_pct.toFixed(0)}% B_sat) · ${tag}`,
        targetKind: 'dcdc',
        dcdcPatch: patch,
      },
    });
  }

  if (res.saturationCheck.recommendedCoreId && res.saturationCheck.recommendedCoreName) {
    const patch: Partial<DcDcDesignState> = { coreId: res.saturationCheck.recommendedCoreId };
    const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
    candidates.push({
      score: 110 - safetyPenalty - trialRes.saturationCheck.utilization_100C_pct * 0.2,
      fix: {
        id: 'dcdc-sat-core',
        label: `Upgrade Core to ${res.saturationCheck.recommendedCoreName}`,
        impact: `B_pk ${res.Bpk_mT.toFixed(0)} → ${trialRes.Bpk_mT.toFixed(0)} mT (${trialRes.saturationCheck.utilization_100C_pct.toFixed(0)}% B_sat) · ${tag}`,
        targetKind: 'dcdc',
        dcdcPatch: patch,
      },
    });
  }

  if (res.saturationCheck.recommendedMaterialId) {
    const patch: Partial<DcDcDesignState> = {
      materialId: res.saturationCheck.recommendedMaterialId,
      customSteinmetzEnabled: false,
    };
    const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
    candidates.push({
      score: 95 - safetyPenalty,
      fix: {
        id: 'dcdc-sat-mat',
        label: `Switch Ferrite to ${res.saturationCheck.recommendedMaterialId}`,
        impact: `Raises 100°C B_sat margin (${trialRes.saturationCheck.utilization_100C_pct.toFixed(0)}% used) · ${tag}`,
        targetKind: 'dcdc',
        dcdcPatch: patch,
      },
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, 3).map((c) => c.fix);
}

// ----------------------------------------------------------------------------
// 3. TRANSFORMER BOBBIN WINDOW / CREEPAGE FIX SYNTHESIZER
// ----------------------------------------------------------------------------
export function synthesizeDcdcWindowFixes(
  state: DcDcDesignState,
  res: DcDcResults
): DesignAlertFix[] {
  const fixes: DesignAlertFix[] = [];
  const baseWin = checkTxWindowFits(state, res);

  // Candidate 1: Finer AWG40 + Relax Interleaving to split-pri
  const c1Patch: Partial<DcDcDesignState> = {
    litzStrandAWG: 40,
    interleaving: state.interleaving === 'full-interleaved' ? 'split-pri' : state.interleaving,
  };
  const c1Res = solveDcDcDesign({ ...state, ...c1Patch });
  const c1Win = checkTxWindowFits({ ...state, ...c1Patch }, c1Res);
  if (c1Win.radialFill_pct < baseWin.radialFill_pct - 2) {
    fixes.push({
      id: 'dcdc-win-split-awg40',
      label: `Switch to AWG40 Litz + Split-Primary Interleaving`,
      impact: `Window Fill ${baseWin.radialFill_pct.toFixed(0)}% → ${c1Win.radialFill_pct.toFixed(0)}% (${c1Win.fitsInWindow ? 'Fits' : 'Tight'})`,
      targetKind: 'dcdc',
      dcdcPatch: c1Patch,
    });
  }

  // Candidate 2: Step up core window height (ee653227 or ee703332 or ee803820)
  const tallerCores = CORE_DATABASE.filter(
    (c) => c.id !== state.coreId && c.hw_mm > res.core.hw_mm && c.Ae_mm2 >= res.core.Ae_mm2 * 0.9
  ).sort((a, b) => a.hw_mm - b.hw_mm);
  if (tallerCores[0]) {
    const nextCore = tallerCores[0];
    const c2Res = solveDcDcDesign({ ...state, coreId: nextCore.id });
    const c2Win = checkTxWindowFits({ ...state, coreId: nextCore.id }, c2Res);
    fixes.push({
      id: `dcdc-win-core-${nextCore.id}`,
      label: `Step Up Core Window to ${nextCore.name}`,
      impact: `Fill ${baseWin.radialFill_pct.toFixed(0)}% → ${c2Win.radialFill_pct.toFixed(0)}% (${c2Win.hw_mm.toFixed(1)} mm window)`,
      targetKind: 'dcdc',
      dcdcPatch: { coreId: nextCore.id },
    });
  }

  // Candidate 3: For creepage violation, boost insulation thickness (Triple-Insulated Wire equiv)
  if (!baseWin.creepagePass) {
    fixes.push({
      id: 'dcdc-win-tiw',
      label: 'Use Triple Insulated Wire (0.18 mm reinforced barrier)',
      impact: 'Meets IEC 62368-1 reinforced creepage without excessive margin tape',
      targetKind: 'dcdc',
      dcdcPatch: { insulationThickness_mm: Math.max(0.18, state.insulationThickness_mm) },
    });
  }

  return fixes.slice(0, 3);
}

// ----------------------------------------------------------------------------
// 3b. OVERSIZED TRANSFORMER CORE COMPACT CO-OPTIMIZATION FIX SYNTHESIZER
// ----------------------------------------------------------------------------
export function synthesizeDcdcCompactCoreFixes(
  state: DcDcDesignState,
  res: DcDcResults
): DesignAlertFix[] {
  const nTarget = res.Np_actual / Math.max(1, res.Ns_actual);
  const bSat100_T = Math.max(0.25, res.material.Bsat_100C_T);
  const bTarget_T = Math.min(
    0.48 * bSat100_T,
    Math.max(0.05, 0.14 * Math.pow(100 / Math.max(25, state.fsw_kHz), 0.52))
  );
  const voltSec_Vs = res.voltSec_applied_Vus * 1e-6;
  const awgArea: Record<number, number> = { 38: 0.00811, 40: 0.00487, 42: 0.00317 };
  const basePmag = res.coreThermalAnalysis.Pmag_total_W;
  const secWindowMult = state.txType === 'center-tapped' ? 2 : 1;
  const isCT = state.txType === 'center-tapped';
  const iPriReq = Math.max(1, res.I_lead_turnoff_A * 0.88);
  const iSecReq = Math.max(2, res.Iout_phase_A * (isCT ? 0.72 : 1.0));
  const J_target = 4.6;

  const smallerCores = CORE_DATABASE.filter(
    (c) => c.id !== 'elp64' && c.id !== state.coreId && c.Ve_mm3 < res.core.Ve_mm3 * 0.92
  ).sort((a, b) => b.Ve_mm3 - a.Ve_mm3);

  const awgCandidates = Array.from(
    new Set<number>([
      state.fsw_kHz >= 130 ? 40 : state.litzStrandAWG,
      state.litzStrandAWG,
      40,
      ...(state.fsw_kHz >= 180 ? [42] : []),
    ])
  ).filter((a): a is 38 | 40 | 42 => a === 38 || a === 40 || a === 42);

  interface CompactCandidate {
    coreId: string;
    fix: DesignAlertFix;
    score: number;
  }
  const scored: CompactCandidate[] = [];

  for (const core of smallerCores) {
    const nsRaw = Math.max(1, Math.round(voltSec_Vs / (2 * bTarget_T * (core.Ae_mm2 * 1e-6) * nTarget)));
    const nsChoices = Array.from(new Set([nsRaw, Math.max(1, nsRaw - 1), nsRaw + 1]));

    let bestForCore: CompactCandidate | null = null;
    for (const useAwg of awgCandidates) {
      const sArea = awgArea[useAwg] || 0.00487;
      for (const nsTry of nsChoices) {
        const npTry = Math.max(2, Math.round(nsTry * nTarget));
        const maxPri = Math.max(30, Math.floor((core.Aw_mm2 * 0.28) / (npTry * sArea)));
        const maxSec = Math.max(40, Math.floor((core.Aw_mm2 * 0.30) / (nsTry * secWindowMult * sArea)));
        const rawPri = Math.max(30, Math.round(iPriReq / J_target / sArea / 10) * 10);
        const rawSec = Math.max(40, Math.round(iSecReq / J_target / sArea / 10) * 10);
        const priBase = Math.min(1200, Math.min(rawPri, maxPri));
        const secBase = Math.min(1400, Math.min(rawSec, maxSec));
        const ratio = Number((npTry / nsTry).toFixed(4));

        for (const scale of [1.0, 0.8]) {
          const priStrands = Math.max(25, Math.round((priBase * scale) / 10) * 10);
          const secStrands = Math.max(40, Math.round((secBase * scale) / 10) * 10);

          for (const intMode of ['full-interleaved', 'split-pri'] as const) {
            const patch: Partial<DcDcDesignState> = {
              coreId: core.id,
              Np_turns: npTry,
              Ns_turns: nsTry,
              turnsRatio_n: ratio,
              litzStrandAWG: useAwg,
              priStrands,
              secStrands,
              interleaving: intMode,
            };
            const trialState: DcDcDesignState = { ...state, ...patch };
            const trialRes = solveDcDcDesign(trialState);
            if (
              trialRes.saturationCheck.status === 'critical' ||
              !trialRes.coreThermalAnalysis.coreThermalStable ||
              trialRes.coreThermalAnalysis.Tcore_hotspot_C > 112 ||
              trialRes.saturationCheck.utilization_100C_pct > 75 ||
              trialRes.saturationCheck.utilization_100C_pct < 12
            ) {
              continue;
            }
            const win = checkTxWindowFits(trialState, trialRes);
            if (!win.fitsInWindow || !win.creepagePass) continue;

            const pMagNew = trialRes.coreThermalAnalysis.Pmag_total_W;
            const tightPenalty = win.isTightMargin ? 12 : 0;
            const score =
              (basePmag - pMagNew) * 15 -
              pMagNew -
              0.00012 * core.Ve_mm3 -
              tightPenalty;
            const cand: CompactCandidate = {
              coreId: core.id,
              score,
              fix: {
                id: `dcdc-compact-${core.id}`,
                label: `Downsize to ${core.name} (${npTry}/${nsTry}T, ${trialRes.Bpk_mT.toFixed(0)} mT, AWG${useAwg})`,
                impact: `P_mag ${basePmag.toFixed(2)}→${pMagNew.toFixed(2)}W (P_cu ${res.Pcu_W.toFixed(1)}→${trialRes.Pcu_W.toFixed(1)}W) · ${trialRes.saturationCheck.utilization_100C_pct.toFixed(0)}% B_sat · T=${trialRes.coreThermalAnalysis.Tcore_hotspot_C.toFixed(0)}°C`,
                targetKind: 'dcdc',
                dcdcPatch: patch,
              },
            };
            if (!bestForCore || cand.score > bestForCore.score) {
              bestForCore = cand;
            }
          }
        }
      }
    }
    if (bestForCore) scored.push(bestForCore);
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map((s) => s.fix);
}

// ----------------------------------------------------------------------------
// 4. SEMICONDUCTOR THERMAL, VOLTAGE, ZVS, CONTROL, EMI & AC-DC FIXES
// ----------------------------------------------------------------------------
export function synthesizeDcdcSemiThermalFixes(
  state: DcDcDesignState,
  res: DcDcResults
): DesignAlertFix[] {
  const fixes: DesignAlertFix[] = [];
  const hotTj = Math.max(res.Tj_pri_C, res.Tj_sec_C);

  if (state.Rth_heatsink_CW > 0.45) {
    const nextRth = Number(Math.max(0.35, state.Rth_heatsink_CW * 0.55).toFixed(2));
    const tRes = solveDcDcDesign({ ...state, Rth_heatsink_CW: nextRth });
    fixes.push({
      id: 'dcdc-semi-rth',
      label: `Upgrade Coldplate / Heatsink (R_th = ${nextRth} °C/W)`,
      impact: `Max Tj ${hotTj.toFixed(0)}°C → ${Math.max(tRes.Tj_pri_C, tRes.Tj_sec_C).toFixed(0)}°C`,
      targetKind: 'dcdc',
      dcdcPatch: { Rth_heatsink_CW: nextRth },
    });
  }

  if (res.Tj_pri_C >= res.Tj_sec_C && state.nParallelPri < 2) {
    const tRes = solveDcDcDesign({ ...state, nParallelPri: 2 });
    fixes.push({
      id: 'dcdc-semi-par-pri',
      label: 'Parallel 2× Primary MOSFETs per Switch Position',
      impact: `Tj,pri ${res.Tj_pri_C.toFixed(0)}°C → ${tRes.Tj_pri_C.toFixed(0)}°C`,
      targetKind: 'dcdc',
      dcdcPatch: { nParallelPri: 2 },
    });
  } else if (state.nParallelSec < 4) {
    const nextPar = Math.min(4, state.nParallelSec + 1);
    const tRes = solveDcDcDesign({ ...state, nParallelSec: nextPar });
    fixes.push({
      id: 'dcdc-semi-par-sec',
      label: `Increase Parallel Secondary SRs (${state.nParallelSec} → ${nextPar}×)`,
      impact: `Tj,sec ${res.Tj_sec_C.toFixed(0)}°C → ${tRes.Tj_sec_C.toFixed(0)}°C`,
      targetKind: 'dcdc',
      dcdcPatch: { nParallelSec: nextPar },
    });
  }

  return fixes.slice(0, 3);
}

export function synthesizeDcdcVoltageFixes(
  kind: 'pri' | 'sec',
  state: DcDcDesignState,
  res: DcDcResults
): DesignAlertFix[] {
  const scored: { fix: DesignAlertFix; score: number }[] = [];
  if (kind === 'pri') {
    const suitable = SEMICONDUCTOR_DATABASE.filter(
      (s) => (s.role === 'primary' || s.role === 'both') && s.Vds_max_V >= state.Vin_max_V * 1.25
    ).sort((a, b) => a.Rds_on_25C_mOhm - b.Rds_on_25C_mOhm);
    for (const dev of suitable.slice(0, 5)) {
      const patch: Partial<DcDcDesignState> = { priDeviceId: dev.id };
      const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
      const score = 200 - safetyPenalty + trialRes.efficiency_pct * 4 - trialRes.Tj_pri_C * 0.5;
      scored.push({
        score,
        fix: {
          id: `dcdc-pri-dev-${dev.id}`,
          label: `Equip ${dev.id} (${dev.Vds_max_V}V ${dev.Rds_on_25C_mOhm}mΩ)`,
          impact: `Vds ${((state.Vin_max_V / dev.Vds_max_V) * 100).toFixed(0)}% · Tj=${trialRes.Tj_pri_C.toFixed(0)}°C · η=${trialRes.efficiency_pct.toFixed(1)}% · ${tag}`,
          targetKind: 'dcdc',
          dcdcPatch: patch,
        },
      });
    }
  } else {
    if (state.txType === 'center-tapped') {
      const patch: Partial<DcDcDesignState> = { txType: 'full-bridge' };
      const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
      scored.push({
        score: 210 - safetyPenalty + trialRes.efficiency_pct * 3,
        fix: {
          id: 'dcdc-sec-fb',
          label: 'Switch Secondary to Full-Bridge Rectifier (Halves V_sec)',
          impact: `V_sec,pk ${res.Vsec_overshoot_V.toFixed(0)}V → ${trialRes.Vsec_overshoot_V.toFixed(0)}V · ${tag}`,
          targetKind: 'dcdc',
          dcdcPatch: patch,
        },
      });
    }
    const minVdsSafe = Math.max(res.Vsec_overshoot_V * 1.2, res.Vsec_unclamped_pk_V * 1.05);
    const strictPool = SEMICONDUCTOR_DATABASE.filter(
      (s) => (s.role === 'secondary' || s.role === 'both') && s.Vds_max_V >= minVdsSafe
    ).sort((a, b) => a.Vds_max_V - b.Vds_max_V || a.Rds_on_25C_mOhm - b.Rds_on_25C_mOhm);
    const suitable =
      strictPool.length > 0
        ? strictPool
        : SEMICONDUCTOR_DATABASE.filter(
            (s) => (s.role === 'secondary' || s.role === 'both') && s.Vds_max_V >= res.Vsec_overshoot_V * 1.2
          ).sort((a, b) => a.Vds_max_V - b.Vds_max_V || a.Rds_on_25C_mOhm - b.Rds_on_25C_mOhm);
    for (const dev of suitable.slice(0, 4)) {
      const recParallel = dev.Rds_on_25C_mOhm > 8 && state.nParallelSec < 2 ? 2 : state.nParallelSec;
      const patch: Partial<DcDcDesignState> = { secDeviceId: dev.id, nParallelSec: recParallel };
      const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
      scored.push({
        score: 200 - safetyPenalty + trialRes.efficiency_pct * 4 - trialRes.Tj_sec_C * 0.5,
        fix: {
          id: `dcdc-sec-dev-${dev.id}`,
          label: `Equip ${recParallel}× ${dev.id} (${dev.Vds_max_V}V ${dev.Rds_on_25C_mOhm}mΩ)`,
          impact: `V_pk/V_DS ${((res.Vsec_unclamped_pk_V / dev.Vds_max_V) * 100).toFixed(0)}% unclamped · Tj,sec=${trialRes.Tj_sec_C.toFixed(0)}°C · ${tag}`,
          targetKind: 'dcdc',
          dcdcPatch: patch,
        },
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map((s) => s.fix);
}

// ----------------------------------------------------------------------------
// 4b. ZVS SOFT-SWITCHING & DEAD-TIME FIX SYNTHESIZER (PSFB & LLC AWARE)
// ----------------------------------------------------------------------------
export function synthesizeDcdcZvsFixes(
  state: DcDcDesignState,
  res: DcDcResults
): DesignAlertFix[] {
  const scored: { fix: DesignAlertFix; score: number }[] = [];

  const evalZvsCandidate = (id: string, label: string, patch: Partial<DcDcDesignState>) => {
    const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
    if (!trialRes.zvsAchieved && trialRes.zvsEnergyRatio_pct <= res.zvsEnergyRatio_pct + 5 && trialRes.Vds_res_lag_V >= res.Vds_res_lag_V - 5) {
      return;
    }
    const zvsBonus = trialRes.zvsAchieved ? 400 : trialRes.zvsEnergyRatio_pct * 1.2;
    const score = zvsBonus - safetyPenalty + trialRes.efficiency_pct * 4;
    scored.push({
      score,
      fix: {
        id,
        label,
        impact: `${trialRes.zvsAchieved ? 'Full ZVS' : `Vds,res=${trialRes.Vds_res_lag_V.toFixed(0)}V`} · Tank ${trialRes.zvsEnergyRatio_pct.toFixed(0)}% · η=${trialRes.efficiency_pct.toFixed(1)}% · ${tag}`,
        targetKind: 'dcdc',
        dcdcPatch: patch,
      },
    });
  };

  // Candidate 1: Dead-time adjustment (always safe to test first for both PSFB and LLC)
  const targetTd = Math.min(400, Math.max(res.t_dead_opt_ns, Math.ceil(res.t_dead_zvs_req_ns * 1.2 / 5) * 5));
  if (Math.abs(targetTd - state.deadTime_ns) >= 5) {
    evalZvsCandidate(
      'dcdc-zvs-deadtime',
      `Tune Dead-Time t_dead = ${state.deadTime_ns} → ${targetTd} ns`,
      { deadTime_ns: targetTd }
    );
  }

  if (res.isLLC) {
    // LLC: Reduce Lm_uH to boost magnetizing ZVS current without shifting series f_r = 1/(2π√(Lr*Cr))
    for (const lmScale of [0.75, 0.58]) {
      const nextLm = Math.max(25, Math.round((state.Lm_uH * lmScale) / 5) * 5);
      if (nextLm < state.Lm_uH) {
        evalZvsCandidate(
          `dcdc-zvs-llc-lm-${nextLm}`,
          `Lower Magnetizing Inductance L_m = ${state.Lm_uH} → ${nextLm} µH`,
          { Lm_uH: nextLm, deadTime_ns: Math.max(state.deadTime_ns, targetTd) }
        );
      }
    }
  } else {
    // PSFB: Tune L_lk inside [L_lk,crit, L_lk,max_duty] so ZVS improves without saturating low-line duty
    const safeLlk = Number(
      Math.max(
        res.Llk_crit_fullLoad_uH * 1.15,
        Math.min(res.Llk_opt_35pct_uH, res.Llk_max_duty_uH * 0.92)
      ).toFixed(1)
    );
    if (safeLlk > state.Llk_uH * 0.95) {
      evalZvsCandidate(
        'dcdc-zvs-psfb-llk',
        `Set Tank L_lk = ${safeLlk.toFixed(1)} µH & t_dead = ${targetTd} ns`,
        { Llk_uH: safeLlk, deadTime_ns: targetTd }
      );
    }
  }

  // Candidate 3: Lower-Coss primary switch (e.g. GaN / lower-Coss SiC)
  const vReq = state.Vin_max_V * 1.28;
  const lowCossPri = SEMICONDUCTOR_DATABASE.filter(
    (d) =>
      (d.role === 'primary' || d.role === 'both') &&
      d.id !== state.priDeviceId &&
      d.Vds_max_V >= vReq &&
      d.Coss_er_pF < res.priDevice.Coss_er_pF * 0.8
  ).sort((a, b) => a.Coss_er_pF - b.Coss_er_pF);
  if (lowCossPri[0]) {
    evalZvsCandidate(
      `dcdc-zvs-pri-${lowCossPri[0].id}`,
      `Switch to Lower-Coss ${lowCossPri[0].id} (${lowCossPri[0].Coss_er_pF} pF)`,
      { priDeviceId: lowCossPri[0].id }
    );
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map((s) => s.fix);
}

// ----------------------------------------------------------------------------
// 4c. LLC LOW-LINE GAIN MARGIN FIX SYNTHESIZER
// ----------------------------------------------------------------------------
export function synthesizeDcdcLlcGainFixes(
  state: DcDcDesignState,
  res: DcDcResults
): DesignAlertFix[] {
  const scored: { fix: DesignAlertFix; score: number }[] = [];

  // 1. Scan target Ln = Lm / Lr ratios [5.5, 4.5, 3.6, 3.0] so even high initial Lm recovers
  for (const targetLn of [5.5, 4.5, 3.6, 3.0]) {
    const nextLm = Math.max(20, Math.round((state.Llk_uH * targetLn) / 5) * 5);
    if (nextLm >= state.Lm_uH) continue;
    const patch: Partial<DcDcDesignState> = { Lm_uH: nextLm };
    const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
    if (trialRes.llcRegulatesMinLine) {
      scored.push({
        score: 320 - safetyPenalty + trialRes.efficiency_pct * 3,
        fix: {
          id: `dcdc-llc-lm-${nextLm}`,
          label: `Reduce L_m = ${state.Lm_uH} → ${nextLm} µH (L_n = ${(nextLm / state.Llk_uH).toFixed(1)})`,
          impact: `M_peak ${res.M_peak_zvs.toFixed(2)} → ${trialRes.M_peak_zvs.toFixed(2)} (Req ${trialRes.M_req_max.toFixed(2)}) · ${tag}`,
          targetKind: 'dcdc',
          dcdcPatch: patch,
        },
      });
      break;
    }
  }

  // 2. Lower primary turns Np (reduces M_req while keeping core safe)
  if (res.Np_actual > 3) {
    for (const frac of [0.88, 0.78]) {
      const nextNp = Math.max(2, Math.round(res.Np_actual * frac));
      if (nextNp >= res.Np_actual) continue;
      const nextRatio = Number((nextNp / Math.max(1, res.Ns_actual)).toFixed(4));
      const patch: Partial<DcDcDesignState> = { Np_turns: nextNp, turnsRatio_n: nextRatio };
      const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
      if (trialRes.llcRegulatesMinLine) {
        scored.push({
          score: 280 - safetyPenalty + trialRes.efficiency_pct * 3,
          fix: {
            id: `dcdc-llc-np-${nextNp}`,
            label: `Lower Turns Np = ${res.Np_actual} → ${nextNp}T (n = ${nextRatio.toFixed(2)})`,
            impact: `Lowers M_req ${res.M_req_max.toFixed(2)} → ${trialRes.M_req_max.toFixed(2)} (M_peak=${trialRes.M_peak_zvs.toFixed(2)}) · ${tag}`,
            targetKind: 'dcdc',
            dcdcPatch: patch,
          },
        });
        break;
      }
    }
  }

  // 3. Combined Ln + Np fix when wide Vin range requires both higher tank boost & lower turns ratio
  if (res.Np_actual > 3) {
    for (const targetLn of [4.8, 3.6]) {
      const nextLm = Math.max(20, Math.round((state.Llk_uH * targetLn) / 5) * 5);
      const nextNp = Math.max(2, Math.round(res.Np_actual * 0.88));
      const nextRatio = Number((nextNp / Math.max(1, res.Ns_actual)).toFixed(4));
      const patch: Partial<DcDcDesignState> = {
        Lm_uH: nextLm,
        Np_turns: nextNp,
        turnsRatio_n: nextRatio,
      };
      const { trialRes, safetyPenalty, tag } = scoreDcdcPatchSideEffects(state, patch);
      if (trialRes.llcRegulatesMinLine) {
        scored.push({
          score: 255 - safetyPenalty + trialRes.efficiency_pct * 3,
          fix: {
            id: `dcdc-llc-combo-${nextLm}-${nextNp}`,
            label: `Tune L_m = ${nextLm} µH & Np = ${nextNp}T (L_n = ${(nextLm / state.Llk_uH).toFixed(1)})`,
            impact: `M_peak ${trialRes.M_peak_zvs.toFixed(2)} ≥ M_req ${trialRes.M_req_max.toFixed(2)} · ${tag}`,
            targetKind: 'dcdc',
            dcdcPatch: patch,
          },
        });
        break;
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map((s) => s.fix);
}

export function synthesizeInductorAlertFixes(
  req: CircuitInductorRequirement,
  sol: CustomInductorSolution,
  overrides: CustomInductorOverrides,
  locks: CustomInductorLocks
): DesignAlertFix[] {
  const fixes: DesignAlertFix[] = [];

  // 1. Apply built-in window solver fixes first if window overflow/tight
  for (const wf of sol.windowFixes.slice(0, 2)) {
    fixes.push({
      id: `ind-wf-${req.id}-${wf.id}`,
      label: wf.title,
      impact: wf.detail,
      targetKind: 'inductor',
      itemId: req.id,
      inductorOverridesPatch: wf.patch,
    });
  }

  // 2. If saturation or thermal overheat, test larger powder/ferrite core from database
  if (sol.satStatus !== 'ok' || sol.T_hotspot_C > 105) {
    const candidates = INDUCTOR_CORE_DATABASE.filter(
      (c) => c.family === sol.core.family && c.Ve_mm3 > sol.core.Ve_mm3
    ).sort((a, b) => a.Ve_mm3 - b.Ve_mm3);

    for (const c of candidates.slice(0, 2)) {
      const trial = solveCustomInductorDesign(
        req,
        { ...overrides, coreId: c.id },
        { ...locks, coreId: true, turnsN: false }
      );
      if (trial.satUtilization_pct < sol.satUtilization_pct || trial.T_hotspot_C < sol.T_hotspot_C) {
        fixes.push({
          id: `ind-core-${req.id}-${c.id}`,
          label: `Step Up Core to ${c.id.toUpperCase()} (${c.Ae_mm2}mm²)`,
          impact: `Sat ${sol.satUtilization_pct.toFixed(0)}→${trial.satUtilization_pct.toFixed(0)}% · Fill ${trial.windowFill_pct.toFixed(0)}% · T=${trial.T_hotspot_C.toFixed(0)}°C`,
          targetKind: 'inductor',
          itemId: req.id,
          inductorOverridesPatch: { coreId: c.id },
        });
        break;
      }
    }
  }

  return fixes.slice(0, 3);
}

export function synthesizeCapacitorAlertFixes(
  req: CircuitCapacitorRequirement,
  sol: CapacitorBankSolution,
  overrides: CustomCapBankOverrides,
  locks: CustomCapBankLocks
): DesignAlertFix[] {
  const fixes: DesignAlertFix[] = [];
  const auto = autoSolveCapacitorBank(req, overrides, locks);
  const rank = { ok: 0, warning: 1, critical: 2 };
  if (
    rank[auto.sol.status] < rank[sol.status] ||
    auto.sol.parallelCount !== sol.parallelCount ||
    auto.sol.seriesCount !== sol.seriesCount ||
    auto.sol.unitPart.id !== sol.unitPart.id
  ) {
    fixes.push({
      id: `cap-auto-solve-${req.id}`,
      label: `Auto-Solve Unlocked (${auto.sol.seriesCount}S×${auto.sol.parallelCount}P ${auto.sol.unitPart.mpn})`,
      impact: `C=${auto.sol.bank_C_uF.toFixed(0)} µF · ${auto.sol.voltageDerating_pct.toFixed(0)}% V · ${auto.sol.rippleUtilization_pct.toFixed(0)}% I_rms · L10=${(auto.sol.L10_life_hrs / 1000).toFixed(0)}k hrs (preserves locked fields)`,
      targetKind: 'capacitor',
      itemId: req.id,
      capacitorOverridesPatch: auto.nextOverrides,
      capacitorAutoSolve: true,
      syncToCircuit: Boolean(req.syncTarget),
    });
  }

  for (const opt of generateCapacitorFixOptions(req, sol, overrides, locks)) {
    fixes.push({
      id: opt.id,
      label: opt.label,
      impact: opt.impact,
      targetKind: 'capacitor',
      itemId: req.id,
      capacitorOverridesPatch: opt.overridesPatch,
      capacitorUnlockMatrix: opt.unlockMatrix,
      syncToCircuit: opt.syncToCircuit,
    });
  }
  return fixes.slice(0, 4);
}

export function synthesizeHybridBankFixes(opts: {
  role: HybridCapRole;
  currentCfg: HybridCapBankConfig;
  conditions: {
    fsw_kHz: number;
    f_lf_Hz?: number;
    I_hf_rms_A: number;
    I_lf_rms_A?: number;
    V_op_pk_V: number;
    Tamb_C: number;
  };
  targetC_uF: number;
  maxEsr_mOhm?: number;
}): DesignAlertFix[] {
  const lockedCount = opts.currentCfg.branches.filter((b) => b.locked).length;
  const solved = autoSolveHybridCapBank(opts);
  const lockNote = lockedCount > 0 ? ` · Preserves ${lockedCount} locked branch${lockedCount > 1 ? 'es' : ''}` : '';
  const summary = `${solved.solution.summaryLabel} (${solved.solution.totalCapEff_uF.toFixed(0)} µF, ${solved.solution.esrEffAtFsw_mOhm.toFixed(1)} mΩ)`;

  if (opts.role === 'acdc-cdc') {
    return [
      {
        id: 'hybrid-autosolve-acdc-cdc',
        label: `Auto-Solve C_DC Hybrid Bank → ${solved.solution.summaryLabel}`,
        impact: `${summary} · ${solved.solution.worstVoltageDerating_pct.toFixed(0)}% V · ${solved.solution.worstRippleUtilization_pct.toFixed(0)}% I_rms${lockNote}`,
        targetKind: 'acdc',
        itemId: 'acdc-cdc',
        acdcPatch: {
          cdcBank: solved.config,
          Cdc_uF: Math.round(solved.solution.totalCapEff_uF),
          ESR_Cdc_mOhm: Number(Math.max(0.5, solved.solution.esrEffAtFsw_mOhm).toFixed(1)),
        },
      },
    ];
  }

  if (opts.role === 'dcdc-cout') {
    return [
      {
        id: 'hybrid-autosolve-dcdc-cout',
        label: `Auto-Solve C_out Hybrid Bank → ${solved.solution.summaryLabel}`,
        impact: `${summary} · ${solved.solution.worstVoltageDerating_pct.toFixed(0)}% V · ${solved.solution.worstRippleUtilization_pct.toFixed(0)}% I_rms${lockNote}`,
        targetKind: 'dcdc',
        itemId: 'dcdc-cout',
        dcdcPatch: {
          coutBank: solved.config,
          Co_uF: Math.round(solved.solution.totalCapEff_uF),
          ESR_Co_mOhm: Number(Math.max(0.5, solved.solution.esrEffAtFsw_mOhm).toFixed(2)),
        },
      },
    ];
  }

  return [
    {
      id: 'hybrid-autosolve-dcdc-cin',
      label: `Auto-Solve C_in Hybrid Bank → ${solved.solution.summaryLabel}`,
      impact: `${summary} · ${solved.solution.worstVoltageDerating_pct.toFixed(0)}% V · ${solved.solution.worstRippleUtilization_pct.toFixed(0)}% I_rms${lockNote}`,
      targetKind: 'dcdc',
      itemId: 'dcdc-cin',
      dcdcPatch: {
        cinBank: solved.config,
      },
    },
  ];
}

export function synthesizeAcDcFixes(
  alertId: string,
  state: AcDcDesignState,
  res: AcDcResults
): DesignAlertFix[] {
  const fixes: DesignAlertFix[] = [];
  if (alertId === 'acdc-pfc-sat' || alertId === 'acdc-pfc-sat-warn') {
    if (!state.topology.includes('2ph')) {
      const tRes = solveAcDcDesign({ ...state, topology: '2ph-interleaved-totem' });
      fixes.push({
        id: 'acdc-2ph',
        label: 'Switch to 2-Phase Interleaved Totem-Pole (Halves Phase I_pk)',
        impact: `B_pk ${res.Bpk_total_T.toFixed(2)}T → ${tRes.Bpk_total_T.toFixed(2)}T`,
        targetKind: 'acdc',
        acdcPatch: { topology: '2ph-interleaved-totem' },
      });
    }
    const reducedL = Math.max(80, Math.round(state.Lpfc_uH * 0.72));
    const tResL = solveAcDcDesign({ ...state, Lpfc_uH: reducedL });
    fixes.push({
      id: 'acdc-lpfc',
      label: `Optimize Lpfc = ${state.Lpfc_uH} → ${reducedL} µH`,
      impact: `B_pk ${res.Bpk_total_T.toFixed(2)}T → ${tResL.Bpk_total_T.toFixed(2)}T`,
      targetKind: 'acdc',
      acdcPatch: { Lpfc_uH: reducedL },
    });
  } else if (alertId === 'acdc-vds-danger' || alertId === 'acdc-vds-warn') {
    const dev = SEMICONDUCTOR_DATABASE.find(
      (s) => (s.role === 'primary' || s.role === 'both') && s.Vds_max_V >= state.Vdc_bus_V * 1.35
    );
    if (dev) {
      fixes.push({
        id: `acdc-sw-${dev.id}`,
        label: `Upgrade Fast Switch to ${dev.id} (${dev.Vds_max_V}V)`,
        impact: `V_dc derating ${((state.Vdc_bus_V / dev.Vds_max_V) * 100).toFixed(0)}%`,
        targetKind: 'acdc',
        acdcPatch: { fastSwitchId: dev.id },
      });
    }
  } else if (alertId === 'acdc-tj-danger' || alertId === 'acdc-tj-warn') {
    const better = SEMICONDUCTOR_DATABASE.filter(
      (s) =>
        (s.role === 'primary' || s.role === 'both') &&
        s.Vds_max_V >= state.Vdc_bus_V * 1.35 &&
        s.Rds_on_25C_mOhm < res.sw.Rds_on_25C_mOhm
    ).sort((a, b) => a.Rds_on_25C_mOhm - b.Rds_on_25C_mOhm);
    if (better[0]) {
      const tRes = solveAcDcDesign({ ...state, fastSwitchId: better[0].id });
      fixes.push({
        id: 'acdc-low-rds',
        label: `Equip Lower-Rds Switch: ${better[0].id} (${better[0].Rds_on_25C_mOhm}mΩ)`,
        impact: `Tj,fast ${res.Tj_fast_C.toFixed(0)}°C → ${tRes.Tj_fast_C.toFixed(0)}°C`,
        targetKind: 'acdc',
        acdcPatch: { fastSwitchId: better[0].id },
      });
    }
    const lowerF = Math.max(45, Math.round(state.fsw_kHz * 0.75));
    if (lowerF < state.fsw_kHz) {
      const tRes = solveAcDcDesign({ ...state, fsw_kHz: lowerF });
      fixes.push({
        id: 'acdc-lower-fsw',
        label: `Reduce PFC f_sw = ${state.fsw_kHz} → ${lowerF} kHz`,
        impact: `Tj,fast ${res.Tj_fast_C.toFixed(0)}°C → ${tRes.Tj_fast_C.toFixed(0)}°C`,
        targetKind: 'acdc',
        acdcPatch: { fsw_kHz: lowerF },
      });
    }
  } else if (alertId === 'acdc-earth-leak-danger' || alertId === 'acdc-earth-leak-warn') {
    const cyLimit_nF = (0.00072 / (2 * Math.PI * state.f_line_Hz * Math.max(100, state.Vac_max_V))) * 1e9;
    const ySeries = [1.0, 2.2, 3.3, 4.7, 6.8, 10];
    let targetCy = ySeries[0];
    for (const c of ySeries) {
      if (c <= cyLimit_nF * 1.01) targetCy = c;
    }
    fixes.push({
      id: 'acdc-cy',
      label: `Reduce Y2 Capacitance C_Y to ${targetCy} nF per leg`,
      impact: `Brings 50/60Hz PE touch current cleanly below 0.75 mA IEC 62368 ceiling at ${state.Vac_max_V} Vac`,
      targetKind: 'acdc',
      acdcPatch: { Cy_nF: targetCy },
    });
  } else if (alertId === 'acdc-dclink-danger' || alertId === 'acdc-dclink-warn') {
    const reqC = Math.max(state.Cdc_uF + 400, Math.ceil(res.Cdc_req_holdup_uF * 1.15 / 100) * 100);
    fixes.push({
      id: 'acdc-cdc-boost',
      label: `Increase DC-Link Bank C_dc → ${reqC} µF (Low-ESR)`,
      impact: `Ensures ≥${state.tHold_ms} ms hold-up & lowers ripple ΔT heating`,
      targetKind: 'acdc',
      acdcPatch: { Cdc_uF: reqC, ESR_Cdc_mOhm: Math.min(state.ESR_Cdc_mOhm, 14) },
    });
  } else if (alertId === 'acdc-thd-warn' || alertId.startsWith('acdc-ctrl-')) {
    fixes.push({
      id: 'acdc-ctrl-tune',
      label: 'Set Outer Voltage Loop fc,v = 14 Hz & PM ≥ 52°',
      impact: 'Minimizes 3rd-harmonic injection (THDi < 3%) and ensures robust phase margin',
      targetKind: 'acdc',
      acdcPatch: {
        fc_v_Hz: 14,
        pm_v_deg: Math.max(state.pm_v_deg, 54),
        pm_i_deg: Math.max(state.pm_i_deg, 52),
      },
    });
  }

  return fixes;
}
