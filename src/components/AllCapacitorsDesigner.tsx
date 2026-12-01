import React, { useEffect, useMemo, useState } from 'react';
import {
  AcDcDesignState,
  CapBranchSpec,
  CapTechnology,
  DcDcDesignState,
  HybridCapBankConfig,
} from '../data/databases';
import { AcDcResults } from '../engine/acdcEngine';
import { DcDcResults } from '../engine/dcdcEngine';
import { READY_COTS_CAPACITORS, ReadyCotsCapacitorSpec } from '../data/passiveDatabase';
import {
  CapacitorBankFixOption,
  CapacitorBankSolution,
  CircuitCapacitorRequirement,
  CustomCapBankLocks,
  CustomCapBankOverrides,
  HybridCapBankSolution,
  HybridCapPresetId,
  HybridCapRole,
  PerCapConfig,
  autoSolveCapacitorBank,
  autoSolveHybridCapBank,
  buildCapacitorBomCsv,
  buildHybridCapPreset,
  computeCapacitorEngineeringAnalysis,
  estimateBranchPhysicals,
  extractCircuitCapacitors,
  generateCapacitorFixOptions,
  getDefaultHybridCapBank,
  parseCapDimensionsMm,
  rankReadyCotsCapacitors,
  solveCapacitorBank,
  solveHybridCapBank,
} from '../engine/passiveDesignEngine';
import { InteractiveChart } from './InteractiveChart';
import { LockToggleButton } from './AutoSolverControls';
import { useDesignSolver } from './DesignSolverContext';
import {
  Activity,
  AlertTriangle,
  ArrowRightLeft,
  BatteryCharging,
  Check,
  CheckCircle2,
  Download,
  Flame,
  Layers,
  Package,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Sliders,
  Sparkles,
  Trash2,
  Unlock,
  Wrench,
  Zap,
} from 'lucide-react';

interface AllCapacitorsDesignerProps {
  mode: 'dcdc' | 'acdc';
  dcdcState?: DcDcDesignState;
  dcdcRes?: DcDcResults;
  acdcState?: AcDcDesignState;
  acdcRes?: AcDcResults;
  requestedItemId?: string | null;
  jumpNonce?: number;
}

type WorkbenchTab = 'design' | 'impedance' | 'thermal' | 'catalog';
type RoleFilter = 'all' | 'bus' | 'tank' | 'emi';
type DielectricFilter = 'all' | 'recommended' | 'elec' | 'polymer' | 'mlcc' | 'film';

const DEFAULT_CAP_LOCKS: CustomCapBankLocks = {
  targetC_uF: false,
  partId: false,
  seriesCount: false,
  parallelCount: false,
};

function formatCapValue(c_uF: number): string {
  if (c_uF < 0.05) return `${(c_uF * 1000).toFixed(1)} nF`;
  if (c_uF < 1.0) return `${(c_uF * 1000).toFixed(0)} nF`;
  return `${c_uF >= 100 ? c_uF.toFixed(0) : c_uF.toFixed(1)} µF`;
}

function mapReqToHybridRole(reqId: string): HybridCapRole | null {
  if (reqId === 'dcdc-out-cap' || reqId === 'dcdc-cout') return 'dcdc-cout';
  if (reqId === 'dcdc-in-cap' || reqId === 'dcdc-cin') return 'dcdc-cin';
  if (reqId === 'acdc-dc-link' || reqId === 'acdc-cdc') return 'acdc-cdc';
  return null;
}

function mapHybridRoleToReqId(role: HybridCapRole): string {
  if (role === 'dcdc-cin') return 'dcdc-in-cap';
  if (role === 'dcdc-cout') return 'dcdc-out-cap';
  return 'acdc-dc-link';
}

function mapRoleCategory(role: CircuitCapacitorRequirement['role']): Exclude<RoleFilter, 'all'> {
  if (role === 'dc-link-bulk' || role === 'output-filter' || role === 'hf-decoupling') return 'bus';
  if (role === 'x2-emi' || role === 'y-safety') return 'emi';
  return 'tank';
}

function mapCotsToTechnology(part: ReadyCotsCapacitorSpec): CapTechnology {
  if (part.dielectric === 'mlcc-x7r' || part.dielectric === 'mlcc-c0g') return 'mlcc';
  if (part.dielectric === 'polymer-hybrid') return 'polymer';
  if (
    part.dielectric === 'mkp-dc-link' ||
    part.dielectric === 'mkp-resonant' ||
    part.dielectric === 'x2-film'
  ) {
    return 'film';
  }
  return 'electrolytic';
}

export const AllCapacitorsDesigner: React.FC<AllCapacitorsDesignerProps> = ({
  mode,
  dcdcState,
  dcdcRes,
  acdcState,
  acdcRes,
  requestedItemId,
  jumpNonce,
}) => {
  const {
    applyDcdcPatch,
    applyAcdcPatch,
    capacitorConfigs: configs,
    updateCapacitorConfig,
  } = useDesignSolver();

  const baseDesignTamb_C =
    mode === 'acdc' ? acdcState?.capAmbient_C ?? 45 : dcdcState?.Tamb_C ?? 45;
  const [tambOverride_C, setTambOverride_C] = useState<number | null>(null);
  const effectiveTamb_C = tambOverride_C ?? baseDesignTamb_C;
  const [prechargeR_Ohm, setPrechargeR_Ohm] = useState<number>(() =>
    mode === 'acdc' ? acdcState?.prechargeR_Ohm ?? 22 : 10
  );

  useEffect(() => {
    if (mode === 'acdc' && acdcState?.prechargeR_Ohm) {
      setPrechargeR_Ohm(acdcState.prechargeR_Ohm);
    }
  }, [mode, acdcState?.prechargeR_Ohm]);

  const requirements = useMemo(() => {
    const raw = extractCircuitCapacitors(mode, dcdcState!, dcdcRes!, acdcState!, acdcRes!);
    if (tambOverride_C === null) return raw;
    return raw.map((r) => ({ ...r, Tamb_C: tambOverride_C }));
  }, [mode, dcdcState, dcdcRes, acdcState, acdcRes, tambOverride_C]);

  const [selectedId, setSelectedId] = useState<string>(() => requirements[0]?.id || 'dcdc-out-cap');
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('design');
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [dielectricFilter, setDielectricFilter] = useState<DielectricFilter>('all');
  const [onlyVoltageFit, setOnlyVoltageFit] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [syncedNotice, setSyncedNotice] = useState<string | null>(null);

  const [hybridRole, setHybridRole] = useState<HybridCapRole>(() =>
    mode === 'acdc' ? 'acdc-cdc' : 'dcdc-cout'
  );

  useEffect(() => {
    if (mode === 'acdc') {
      setHybridRole('acdc-cdc');
    } else if (hybridRole === 'acdc-cdc') {
      setHybridRole('dcdc-cout');
    }
  }, [mode, hybridRole]);

  useEffect(() => {
    if (!requestedItemId) return;
    if (requestedItemId === 'dcdc-cin' || requestedItemId === 'dcdc-cout') {
      if (mode === 'dcdc') {
        setHybridRole(requestedItemId);
        setSelectedId(mapHybridRoleToReqId(requestedItemId));
      }
      return;
    }
    if (requestedItemId === 'acdc-cdc' && mode === 'acdc') {
      setHybridRole('acdc-cdc');
      setSelectedId('acdc-dc-link');
      return;
    }
    if (requirements.some((r) => r.id === requestedItemId)) {
      setSelectedId(requestedItemId);
      const hr = mapReqToHybridRole(requestedItemId);
      if (hr) setHybridRole(hr);
    }
  }, [requestedItemId, jumpNonce, requirements, mode]);

  const activeReq = useMemo(
    () => requirements.find((r) => r.id === selectedId) || requirements[0],
    [requirements, selectedId]
  );

  const selectRequirement = (reqId: string) => {
    setSelectedId(reqId);
    const hr = mapReqToHybridRole(reqId);
    if (hr) setHybridRole(hr);
  };

  const selectHybridRoleSynced = (role: HybridCapRole) => {
    setHybridRole(role);
    const mappedId = mapHybridRoleToReqId(role);
    if (requirements.some((r) => r.id === mappedId)) {
      setSelectedId(mappedId);
    }
  };

  const getHybridConditions = (role: HybridCapRole) => {
    if (role === 'acdc-cdc' && acdcState && acdcRes) {
      return {
        fsw_kHz: acdcRes.f_emi_fundamental_kHz,
        f_lf_Hz: acdcState.f_line_Hz * 2,
        I_hf_rms_A: acdcRes.ICdc_hf_rms_A,
        I_lf_rms_A: acdcRes.ICdc_lf_rms_A,
        V_op_pk_V: acdcState.Vdc_bus_V * 1.04,
        Tamb_C: effectiveTamb_C,
      };
    }
    if (role === 'dcdc-cin' && dcdcState && dcdcRes) {
      const iInRip = (dcdcState.Pout_W / Math.max(100, dcdcState.Vin_min_V)) * 0.55;
      return {
        fsw_kHz: dcdcState.fsw_kHz * 2,
        f_lf_Hz: 0,
        I_hf_rms_A: iInRip,
        I_lf_rms_A: 0,
        V_op_pk_V: dcdcState.Vin_max_V,
        Tamb_C: effectiveTamb_C,
      };
    }
    return {
      fsw_kHz: dcdcRes?.fRipple_out_kHz ?? (dcdcState?.fsw_kHz ?? 100) * 2,
      f_lf_Hz: 0,
      I_hf_rms_A: dcdcRes?.ICo_rms_A ?? 12,
      I_lf_rms_A: 0,
      V_op_pk_V:
        (dcdcState?.isBatteryCharger
          ? Math.max(dcdcState.Vout_V, dcdcState.Vout_max_V ?? dcdcState.Vout_V)
          : dcdcState?.Vout_V ?? 48) * 1.05,
      Tamb_C: effectiveTamb_C,
    };
  };

  const hybridConditions = useMemo(
    () => getHybridConditions(hybridRole),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hybridRole, dcdcState, dcdcRes, acdcState, acdcRes, effectiveTamb_C]
  );

  const activeHybridConfig: HybridCapBankConfig = useMemo(
    () => getDefaultHybridCapBank(hybridRole, dcdcState, acdcState),
    [hybridRole, dcdcState, acdcState]
  );

  const hybridSol = useMemo(
    () => solveHybridCapBank(activeHybridConfig, hybridConditions),
    [activeHybridConfig, hybridConditions]
  );

  const allSolved = useMemo(() => {
    return requirements.map((req) => {
      const cfg = configs[req.id] || {
        viewMode: 'builder' as const,
        overrides: {},
        locks: { ...DEFAULT_CAP_LOCKS },
      };
      const sol = solveCapacitorBank(req, cfg.overrides, cfg.locks);
      const catalogRanked = rankReadyCotsCapacitors(req);
      const roleForHyb = mapReqToHybridRole(req.id);
      let hyb: HybridCapBankSolution | undefined;
      if (roleForHyb) {
        const hybCfg = getDefaultHybridCapBank(roleForHyb, dcdcState, acdcState);
        hyb = solveHybridCapBank(hybCfg, getHybridConditions(roleForHyb));
      }

      // Compute physical footprint & cost across hybrid or single-tech bank
      let footprint_mm2 = 0;
      let maxHeight_mm = 0;
      let cost_USD = sol.totalCost_USD;
      if (hyb) {
        hyb.branches.forEach((br) => {
          const phys = estimateBranchPhysicals(br.branch);
          const units = br.branch.qty * (br.branch.seriesCount ?? 1);
          footprint_mm2 += phys.footprintEach_mm2 * units;
          maxHeight_mm = Math.max(maxHeight_mm, phys.height_mm);
        });
        cost_USD = hyb.branches.reduce((s, br) => {
          const phys = estimateBranchPhysicals(br.branch);
          const units = br.branch.qty * (br.branch.seriesCount ?? 1);
          return s + phys.unitCost_USD * units;
        }, 0);
      } else {
        const dims = parseCapDimensionsMm(sol.unitPart.dimensions_mm);
        footprint_mm2 = dims.footprint_mm2 * sol.totalUnits;
        maxHeight_mm = dims.height_mm;
      }

      return {
        req,
        cfg,
        sol,
        hyb,
        catalogRanked,
        footprint_mm2,
        maxHeight_mm,
        cost_USD,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requirements, configs, dcdcState, dcdcRes, acdcState, acdcRes, effectiveTamb_C]);

  const activeEntry = allSolved.find((e) => e.req.id === activeReq?.id) || allSolved[0];
  const activeCfg = activeEntry.cfg;
  const sol = activeEntry.sol;
  const selectedHybridRole = mapReqToHybridRole(activeReq.id);
  const isSelectedHybridCap = selectedHybridRole !== null;

  const stageTotals = useMemo(() => {
    let totalLoss_W = 0;
    let totalCost_USD = 0;
    let totalUnits = 0;
    let totalFootprint_mm2 = 0;
    let maxHeight_mm = 0;
    let nominalCount = 0;
    let warningCount = 0;
    let criticalCount = 0;
    let minL10_hrs = Infinity;
    let worstDerating_pct = 0;

    for (const entry of allSolved) {
      const effectiveStatus = entry.hyb ? entry.hyb.status : entry.sol.status;
      if (effectiveStatus === 'critical') criticalCount++;
      else if (effectiveStatus === 'warning') warningCount++;
      else nominalCount++;

      totalLoss_W += entry.hyb ? entry.hyb.P_loss_total_W : entry.sol.P_loss_total_W;
      totalCost_USD += entry.cost_USD;
      totalUnits += entry.hyb ? entry.hyb.totalUnits : entry.sol.totalUnits;
      totalFootprint_mm2 += entry.footprint_mm2;
      maxHeight_mm = Math.max(maxHeight_mm, entry.maxHeight_mm);
      minL10_hrs = Math.min(
        minL10_hrs,
        entry.hyb ? entry.hyb.minL10Life_hrs : entry.sol.L10_life_hrs
      );
      worstDerating_pct = Math.max(
        worstDerating_pct,
        entry.hyb ? entry.hyb.worstVoltageDerating_pct : entry.sol.voltageDerating_pct
      );
    }

    return {
      totalLoss_W,
      totalCost_USD,
      totalUnits,
      totalFootprint_cm2: totalFootprint_mm2 / 100,
      maxHeight_mm,
      nominalCount,
      warningCount,
      criticalCount,
      minL10_kHrs: Number.isFinite(minL10_hrs) ? minL10_hrs / 1000 : 100,
      worstDerating_pct,
    };
  }, [allSolved]);

  const filteredOverviewEntries = useMemo(() => {
    if (roleFilter === 'all') return allSolved;
    return allSolved.filter((e) => mapRoleCategory(e.req.role) === roleFilter);
  }, [allSolved, roleFilter]);

  const guidedFixes = useMemo(
    () =>
      sol.status !== 'ok'
        ? generateCapacitorFixOptions(activeReq, sol, activeCfg.overrides, activeCfg.locks)
        : [],
    [activeReq, sol, activeCfg]
  );

  const filteredCatalog = useMemo(() => {
    return activeEntry.catalogRanked.filter((c) => {
      if (onlyVoltageFit && c.voltageDerating_pct > 85) return false;
      if (dielectricFilter === 'recommended') {
        if (!activeReq.recommendedDielectrics.includes(c.unitPart.dielectric)) return false;
      } else if (dielectricFilter === 'elec') {
        if (c.unitPart.dielectric !== 'hv-elec' && c.unitPart.dielectric !== 'low-z-elec') return false;
      } else if (dielectricFilter === 'polymer') {
        if (c.unitPart.dielectric !== 'polymer-hybrid') return false;
      } else if (dielectricFilter === 'mlcc') {
        if (c.unitPart.dielectric !== 'mlcc-x7r' && c.unitPart.dielectric !== 'mlcc-c0g') return false;
      } else if (dielectricFilter === 'film') {
        if (
          c.unitPart.dielectric !== 'mkp-dc-link' &&
          c.unitPart.dielectric !== 'mkp-resonant' &&
          c.unitPart.dielectric !== 'x2-film' &&
          c.unitPart.dielectric !== 'y-safety'
        ) {
          return false;
        }
      }
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      return (
        c.unitPart.mpn.toLowerCase().includes(q) ||
        c.unitPart.manufacturer.toLowerCase().includes(q) ||
        c.unitPart.dielectricLabel.toLowerCase().includes(q) ||
        (c.unitPart.lcscPartNumber || '').toLowerCase().includes(q)
      );
    });
  }, [activeEntry.catalogRanked, activeReq.recommendedDielectrics, dielectricFilter, onlyVoltageFit, searchQuery]);

  // Detailed Engineering Extras (Ripple breakdown, Hold-up, Balancing/Bleeder, Precharge, Temp Sweep)
  const engineeringAnalysis = useMemo(() => {
    const useHybrid = Boolean(activeEntry.hyb);
    const hyb = activeEntry.hyb;
    const targetRipplePct =
      activeReq.id === 'dcdc-out-cap'
        ? dcdcState?.Vout_ripple_max_pct ?? 1.0
        : activeReq.id === 'acdc-dc-link'
        ? 5.0
        : null;

    let P_loss_per_cap = sol.P_loss_per_cap_W;
    let Rth = sol.unitPart.Rth_ca_CW;
    let Tmax = sol.unitPart.Tmax_C;
    let L0 = sol.unitPart.L0_hrs;
    let isPoly = sol.unitPart.dielectric === 'polymer-hybrid';
    let maxS = sol.seriesCount;
    let maxP = sol.parallelCount;

    if (useHybrid && hyb && hyb.branches.length > 0) {
      const worstBr = hyb.branches.reduce((a, b) => (b.T_hotspot_C > a.T_hotspot_C ? b : a));
      P_loss_per_cap = worstBr.P_loss_per_cap_W;
      const cotsMatch = worstBr.branch.mpn
        ? READY_COTS_CAPACITORS.find((c) => c.mpn === worstBr.branch.mpn)
        : undefined;
      Rth = worstBr.branch.rthCa_CW ?? cotsMatch?.Rth_ca_CW ?? 14;
      Tmax = worstBr.branch.tMax_C ?? cotsMatch?.Tmax_C ?? 105;
      L0 = worstBr.branch.l0_hrs ?? cotsMatch?.L0_hrs ?? 4000;
      isPoly = worstBr.branch.technology === 'polymer';
      maxS = Math.max(...hyb.branches.map((b) => b.branch.seriesCount ?? 1));
      maxP = Math.max(...hyb.branches.map((b) => b.branch.qty));
    }

    return computeCapacitorEngineeringAnalysis({
      role: activeReq.role,
      C_eff_uF: useHybrid && hyb ? hyb.totalCapEff_uF : sol.bank_C_uF,
      ESR_eff_mOhm: useHybrid && hyb ? hyb.esrEffAtFsw_mOhm : sol.bank_ESR_mOhm,
      ESL_eff_nH: useHybrid && hyb ? hyb.eslEff_nH : sol.bank_ESL_nH,
      V_op_pk_V: activeReq.V_op_pk_V,
      I_hf_rms_A: activeReq.I_hf_rms_A,
      I_lf_rms_A: activeReq.I_lf_rms_A,
      f_sw_kHz: activeReq.f_sw_kHz,
      f_lf_Hz: mode === 'acdc' ? (acdcState?.f_line_Hz ?? 50) * 2 : 120,
      seriesCount: maxS,
      parallelQty: maxP,
      P_loss_per_cap_W: P_loss_per_cap,
      Rth_ca_CW: Rth,
      Tmax_C: Tmax,
      L0_hrs: L0,
      isPolymerLaw: isPoly,
      totalFootprint_mm2: activeEntry.footprint_mm2,
      maxHeight_mm: activeEntry.maxHeight_mm,
      Pout_W:
        activeReq.id === 'acdc-dc-link'
          ? acdcState?.Pout_W
          : activeReq.id === 'dcdc-in-cap' || activeReq.id === 'dcdc-out-cap'
          ? dcdcState?.Pout_W
          : undefined,
      V_min_op_V:
        activeReq.id === 'acdc-dc-link'
          ? acdcState?.Vdc_min_hold_V ?? (acdcState?.Vdc_bus_V ?? 400) * 0.78
          : activeReq.id === 'dcdc-in-cap'
          ? dcdcState?.Vin_min_V
          : activeReq.id === 'dcdc-out-cap'
          ? (dcdcState?.Vout_V ?? 48) * 0.92
          : undefined,
      targetHoldup_ms:
        activeReq.id === 'acdc-dc-link' ? acdcState?.tHold_ms ?? 20 : null,
      targetRipple_pct: targetRipplePct,
      prechargeR_Ohm,
    });
  }, [activeEntry, activeReq, sol, mode, dcdcState, acdcState, prechargeR_Ohm]);

  const showNotice = (msg: string) => {
    setSyncedNotice(msg);
    setTimeout(() => setSyncedNotice(null), 2800);
  };

  const updateActiveCfg = (updater: (prev: PerCapConfig) => PerCapConfig) => {
    if (!activeReq) return;
    updateCapacitorConfig(activeReq.id, updater);
  };

  const toggleLock = (k: keyof CustomCapBankLocks) => {
    updateActiveCfg((prev) => ({
      ...prev,
      locks: { ...prev.locks, [k]: !prev.locks[k] },
      overrides: {
        ...prev.overrides,
        ...(k === 'targetC_uF' && !prev.locks.targetC_uF ? { targetC_uF: activeReq.targetC_uF } : {}),
        ...(k === 'partId' && !prev.locks.partId ? { partId: sol.unitPart.id } : {}),
        ...(k === 'seriesCount' && !prev.locks.seriesCount ? { seriesCount: sol.seriesCount } : {}),
        ...(k === 'parallelCount' && !prev.locks.parallelCount ? { parallelCount: sol.parallelCount } : {}),
      },
    }));
  };

  const setOverride = <K extends keyof CustomCapBankOverrides>(
    k: K,
    val: CustomCapBankOverrides[K],
    lockKey?: keyof CustomCapBankLocks
  ) => {
    updateActiveCfg((prev) => ({
      ...prev,
      overrides: { ...prev.overrides, [k]: val },
      locks: lockKey ? { ...prev.locks, [lockKey]: true } : prev.locks,
    }));
  };

  const applyBankToCircuit = (bankSol: CapacitorBankSolution) => {
    const sync = activeReq.syncTarget;
    if (!sync) return;
    const cVal = Number((bankSol.bank_C_uF * (sync.scaleFactorToState ?? 1)).toFixed(1));
    const esrVal = Number(bankSol.bank_ESR_mOhm.toFixed(1));
    if (sync.domain === 'dcdc') {
      const patch: Partial<DcDcDesignState> = { [sync.cKey]: cVal };
      if (sync.esrKey) (patch as Record<string, number>)[sync.esrKey] = esrVal;
      applyDcdcPatch(patch, sync.cKey as keyof DcDcDesignState);
    } else {
      const patch: Partial<AcDcDesignState> = { [sync.cKey]: cVal };
      if (sync.esrKey) (patch as Record<string, number>)[sync.esrKey] = esrVal;
      applyAcdcPatch(patch, sync.cKey as keyof AcDcDesignState);
    }
    showNotice(
      `Applied ${formatCapValue(bankSol.bank_C_uF)} (ESR ${esrVal} mΩ) to ${activeReq.designator}`
    );
  };

  const equipCatalogBank = (cand: CapacitorBankSolution) => {
    updateActiveCfg((prev) => ({
      ...prev,
      viewMode: 'builder',
      overrides: {
        ...prev.overrides,
        partId: cand.unitPart.id,
        seriesCount: cand.seriesCount,
        parallelCount: cand.parallelCount,
      },
      locks: {
        ...prev.locks,
        partId: true,
        seriesCount: false,
        parallelCount: false,
      },
    }));
    setActiveTab('design');
    if (activeReq.syncTarget) {
      applyBankToCircuit(cand);
    } else {
      showNotice(`Equipped ${cand.unitPart.mpn} for ${activeReq.designator}`);
    }
  };

  const applyGuidedCapFix = (fix: CapacitorBankFixOption) => {
    const nextOverrides: CustomCapBankOverrides = {
      ...activeCfg.overrides,
      ...(fix.overridesPatch || {}),
    };
    const nextLocks: CustomCapBankLocks = fix.unlockMatrix
      ? {
          ...activeCfg.locks,
          partId: Boolean(fix.overridesPatch?.partId),
          seriesCount: false,
          parallelCount: false,
        }
      : {
          ...activeCfg.locks,
          ...(fix.overridesPatch?.partId ? { partId: true } : {}),
          ...(fix.overridesPatch?.seriesCount !== undefined ? { seriesCount: true } : {}),
          ...(fix.overridesPatch?.parallelCount !== undefined ? { parallelCount: true } : {}),
        };
    updateActiveCfg((prev) => ({
      ...prev,
      viewMode: 'builder',
      overrides: nextOverrides,
      locks: nextLocks,
    }));
    if (fix.syncToCircuit && activeReq.syncTarget) {
      const nextSol = solveCapacitorBank(activeReq, nextOverrides, nextLocks);
      applyBankToCircuit(nextSol);
    } else {
      showNotice(`Applied fix: ${fix.label}`);
    }
  };

  const commitHybridConfigForRole = (
    role: HybridCapRole,
    nextCfg: HybridCapBankConfig,
    noticeText?: string
  ) => {
    const cond = getHybridConditions(role);
    const solved = solveHybridCapBank(nextCfg, cond);
    const cEff = Number(Math.max(1, solved.totalCapEff_uF).toFixed(1));
    const esrEff = Number(Math.max(0.5, solved.esrEffAtFsw_mOhm).toFixed(2));
    if (role === 'dcdc-cin') {
      applyDcdcPatch({ cinBank: nextCfg }, 'cinBank');
    } else if (role === 'dcdc-cout') {
      applyDcdcPatch({ coutBank: nextCfg, Co_uF: cEff, ESR_Co_mOhm: esrEff }, 'coutBank');
    } else {
      applyAcdcPatch({ cdcBank: nextCfg, Cdc_uF: cEff, ESR_Cdc_mOhm: esrEff }, 'cdcBank');
    }
    if (noticeText) showNotice(noticeText);
  };

  const commitHybridConfig = (nextCfg: HybridCapBankConfig, noticeText?: string) =>
    commitHybridConfigForRole(hybridRole, nextCfg, noticeText);

  const applyHybridPreset = (presetId: HybridCapPresetId) => {
    const cfg = buildHybridCapPreset(hybridRole, presetId, hybridConditions.V_op_pk_V);
    const solved = solveHybridCapBank(cfg, hybridConditions);
    commitHybridConfig(cfg, `Loaded hybrid bank: ${solved.summaryLabel}`);
  };

  const updateBranchField = <K extends keyof CapBranchSpec>(
    branchIdx: number,
    key: K,
    value: CapBranchSpec[K]
  ) => {
    const nextBranches = activeHybridConfig.branches.map((b, i) =>
      i === branchIdx ? { ...b, [key]: value } : b
    );
    commitHybridConfig({ branches: nextBranches });
  };

  const assignCotsPartToBranch = (branchIdx: number, partId: string) => {
    const part = READY_COTS_CAPACITORS.find((p) => p.id === partId);
    if (!part) return;
    const tech = mapCotsToTechnology(part);
    const nextBranches = activeHybridConfig.branches.map((b, i) =>
      i === branchIdx
        ? {
            ...b,
            label: part.mpn,
            technology: tech,
            capEach_uF: part.C_uF,
            esrEach_mOhm: part.ESR_mOhm,
            eslEach_nH: part.ESL_nH,
            vRated_V: part.V_dc_rated_V ?? part.V_rated_V,
            iRmsEach_A: part.I_rms_A,
            rthCa_CW: part.Rth_ca_CW,
            tMax_C: part.Tmax_C,
            l0_hrs: part.L0_hrs,
            mpn: part.mpn,
          }
        : b
    );
    commitHybridConfig({ branches: nextBranches }, `Assigned ${part.mpn} to branch ${branchIdx + 1}`);
  };

  const addCotsPartAsHybridBranch = (cand: CapacitorBankSolution) => {
    if (activeHybridConfig.branches.length >= 4) {
      showNotice('Max 4 parallel branches reached — remove a branch first');
      return;
    }
    const p = cand.unitPart;
    const newBranch: CapBranchSpec = {
      id: `branch-${Date.now()}`,
      label: p.mpn,
      technology: mapCotsToTechnology(p),
      qty: Math.max(1, Math.min(8, cand.parallelCount)),
      seriesCount: Math.max(1, Math.min(4, cand.seriesCount)),
      capEach_uF: p.C_uF,
      esrEach_mOhm: p.ESR_mOhm,
      eslEach_nH: p.ESL_nH,
      vRated_V: p.V_dc_rated_V ?? p.V_rated_V,
      iRmsEach_A: p.I_rms_A,
      rthCa_CW: p.Rth_ca_CW,
      tMax_C: p.Tmax_C,
      l0_hrs: p.L0_hrs,
      mpn: p.mpn,
    };
    commitHybridConfig(
      { branches: [...activeHybridConfig.branches, newBranch] },
      `Added ${p.mpn} as branch ${activeHybridConfig.branches.length + 1}`
    );
    setActiveTab('design');
  };

  const addHybridBranch = () => {
    if (activeHybridConfig.branches.length >= 4) return;
    const vOp = hybridConditions.V_op_pk_V;
    const isHV = vOp > 160;
    const newBranch: CapBranchSpec = isHV
      ? {
          id: `branch-${Date.now()}`,
          label: 'HF MLCC Decoupling',
          technology: 'mlcc',
          qty: 2,
          capEach_uF: 0.47,
          esrEach_mOhm: 2.5,
          eslEach_nH: 1.0,
          vRated_V: Math.max(630, Math.ceil(vOp * 1.4)),
          iRmsEach_A: 5.0,
        }
      : {
          id: `branch-${Date.now()}`,
          label: 'X7S MLCC 2220',
          technology: 'mlcc',
          qty: 2,
          capEach_uF: 10,
          esrEach_mOhm: 2.2,
          eslEach_nH: 0.9,
          vRated_V: Math.max(100, Math.ceil(vOp * 1.5)),
          iRmsEach_A: 6.0,
          mpn: 'C5750X7S2A106M230KB',
        };
    commitHybridConfig({ branches: [...activeHybridConfig.branches, newBranch] });
  };

  const removeHybridBranch = (branchIdx: number) => {
    if (activeHybridConfig.branches.length <= 1) return;
    commitHybridConfig({
      branches: activeHybridConfig.branches.filter((_, i) => i !== branchIdx),
    });
  };

  const solveTargetForHybridRole = (role: HybridCapRole) => {
    if (role === 'acdc-cdc') {
      return {
        targetC_uF: Math.max(acdcState?.Cdc_uF ?? 1200, acdcRes?.Cdc_req_holdup_uF ?? 0),
        maxEsr_mOhm: undefined as number | undefined,
      };
    }
    if (role === 'dcdc-cout') {
      return {
        targetC_uF: Math.max(dcdcState?.Co_uF ?? 440, dcdcRes?.Co_min_for_ripple_uF ?? 0),
        maxEsr_mOhm: dcdcRes?.ESR_max_for_ripple_mOhm,
      };
    }
    return {
      targetC_uF: dcdcState?.Vin_max_V && dcdcState.Vin_max_V > 500 ? 60 : 100,
      maxEsr_mOhm: undefined as number | undefined,
    };
  };

  const handleAutoSolveHybridBank = () => {
    const { targetC_uF, maxEsr_mOhm } = solveTargetForHybridRole(hybridRole);
    const solved = autoSolveHybridCapBank({
      role: hybridRole,
      currentCfg: activeHybridConfig,
      conditions: hybridConditions,
      targetC_uF,
      maxEsr_mOhm,
    });
    const lockedCount = activeHybridConfig.branches.filter((b) => b.locked).length;
    commitHybridConfig(
      solved.config,
      `Auto-solved ${solved.solution.summaryLabel} (${formatCapValue(solved.solution.totalCapEff_uF)})${
        lockedCount > 0 ? ` · Preserved ${lockedCount} locked` : ''
      }`
    );
  };

  const handleAutoSolveAllStageBanks = () => {
    for (const entry of allSolved) {
      const solved = autoSolveCapacitorBank(entry.req, entry.cfg.overrides, entry.cfg.locks);
      updateCapacitorConfig(entry.req.id, (prev) => ({
        ...prev,
        overrides: solved.nextOverrides,
      }));
    }
    const rolesToSolve: HybridCapRole[] =
      mode === 'acdc' ? ['acdc-cdc'] : ['dcdc-cin', 'dcdc-cout'];
    for (const role of rolesToSolve) {
      const cfg = getDefaultHybridCapBank(role, dcdcState, acdcState);
      const { targetC_uF, maxEsr_mOhm } = solveTargetForHybridRole(role);
      const solved = autoSolveHybridCapBank({
        role,
        currentCfg: cfg,
        conditions: getHybridConditions(role),
        targetC_uF,
        maxEsr_mOhm,
      });
      commitHybridConfigForRole(role, solved.config);
    }
    showNotice(`Auto-solved all unlocked ${mode === 'dcdc' ? 'DC-DC' : 'AC-DC'} capacitor banks`);
  };

  const handleExportBomCsv = () => {
    const csv = buildCapacitorBomCsv(
      allSolved.map((e) => ({ req: e.req, sol: e.sol, hybridSol: e.hyb }))
    );
    try {
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `voltcraft_${mode}_capacitors_bom.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      // Clipboard fallback when download DOM is unavailable
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(csv).catch(() => {});
    }
    showNotice(`Exported ${allSolved.length}-bank Capacitor BOM CSV`);
  };

  const unlockAllHybridBranches = () => {
    commitHybridConfig(
      { branches: activeHybridConfig.branches.map((b) => ({ ...b, locked: false })) },
      'Unlocked all hybrid capacitor branches'
    );
  };

  const hybridImpedanceChartData = useMemo(() => {
    return hybridSol.impedanceCurve.map((pt) => {
      const row: Record<string, number> = {
        freq_kHz: pt.freq_kHz,
        Z_total_mOhm: pt.Z_total_mOhm,
      };
      pt.branchZ_mOhm.forEach((bz, idx) => {
        row[`b${idx}`] = bz;
      });
      return row;
    });
  }, [hybridSol]);

  const hybridReqCompliance = useMemo(() => {
    const reqC = activeReq.minRequiredC_uF ?? activeReq.targetC_uF;
    const capOk = hybridSol.totalCapEff_uF >= reqC * 0.98;
    const esrOk =
      activeReq.maxEsr_mOhm === undefined ||
      hybridSol.esrEffAtFsw_mOhm <= activeReq.maxEsr_mOhm * 1.02;
    return { reqC, capOk, esrOk };
  }, [activeReq, hybridSol]);

  return (
    <div className="space-y-4">
      {/* ==================================================================== */}
      {/* 0. STAGE CAPACITOR EXECUTIVE BAR + GLOBAL CONTROLS                   */}
      {/* ==================================================================== */}
      <div className="bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Layers className="w-4 h-4 text-blue-500 shrink-0" />
            <div>
              <h3 className="text-[13px] font-semibold text-slate-900 dark:text-[#eef0f5]">
                All Circuit Capacitors Suite — {mode === 'dcdc' ? 'DC-DC Stage' : 'AC-DC PFC Stage'}
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Unified hybrid multi-tech matrices, S×P COTS sizing, ripple budget, balancing/bleeder resistors, L10 thermal sweep &amp; BOM export
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Ambient Temperature What-If Stress Control */}
            <div className="flex items-center gap-2 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 text-xs font-mono">
              <Flame className="w-3.5 h-3.5 text-amber-500 shrink-0" />
              <span className="text-[11px] text-slate-500">T_amb:</span>
              <input
                type="range"
                min={25}
                max={85}
                step={5}
                aria-label="Capacitor Ambient Temperature Stress Test"
                value={effectiveTamb_C}
                onChange={(e) => setTambOverride_C(Number(e.target.value))}
                className="w-20 accent-blue-600 cursor-pointer"
              />
              <span className={`font-semibold tabular-nums ${tambOverride_C !== null ? 'text-amber-600 dark:text-amber-400' : 'text-slate-800 dark:text-slate-200'}`}>
                {effectiveTamb_C}°C
              </span>
              {tambOverride_C !== null && (
                <button
                  type="button"
                  onClick={() => setTambOverride_C(null)}
                  className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                  title={`Reset to design ambient (${baseDesignTamb_C}°C)`}
                  aria-label="Reset ambient temperature"
                >
                  <RotateCcw className="w-3 h-3" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={handleAutoSolveAllStageBanks}
              className="px-2.5 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" /> Auto-Solve All Unlocked
            </button>

            <button
              type="button"
              onClick={handleExportBomCsv}
              className="px-2.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-blue-500 text-slate-700 dark:text-slate-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> Export BOM CSV
            </button>
          </div>
        </div>

        {/* Stage KPIs */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs font-mono">
          <div className="p-2.5 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
            <div className="text-[10px] text-slate-500 uppercase">Stage Health</div>
            <div className="font-semibold text-slate-900 dark:text-white tabular-nums">
              {stageTotals.nominalCount}/{allSolved.length} Nominal
            </div>
            <div className="text-[10px] text-slate-500">
              {stageTotals.warningCount} Tight · {stageTotals.criticalCount} Critical
            </div>
          </div>
          <div className="p-2.5 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
            <div className="text-[10px] text-slate-500 uppercase">Total Cap Loss</div>
            <div className="font-semibold text-slate-900 dark:text-white tabular-nums">
              {stageTotals.totalLoss_W.toFixed(2)} W
            </div>
            <div className="text-[10px] text-slate-500">All {allSolved.length} banks @ {effectiveTamb_C}°C</div>
          </div>
          <div className="p-2.5 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
            <div className="text-[10px] text-slate-500 uppercase">Capacitor BOM</div>
            <div className="font-semibold text-blue-600 dark:text-blue-400 tabular-nums">
              ${stageTotals.totalCost_USD.toFixed(2)}
            </div>
            <div className="text-[10px] text-slate-500">{stageTotals.totalUnits} total parts</div>
          </div>
          <div className="p-2.5 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
            <div className="text-[10px] text-slate-500 uppercase">PCB Footprint</div>
            <div className="font-semibold text-slate-900 dark:text-white tabular-nums">
              {stageTotals.totalFootprint_cm2.toFixed(1)} cm²
            </div>
            <div className="text-[10px] text-slate-500">Max height {stageTotals.maxHeight_mm.toFixed(1)} mm</div>
          </div>
          <div className="p-2.5 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
            <div className="text-[10px] text-slate-500 uppercase">Worst Stress / Min L10</div>
            <div className="font-semibold text-emerald-600 dark:text-emerald-400 tabular-nums">
              {stageTotals.worstDerating_pct.toFixed(0)}% V · {stageTotals.minL10_kHrs.toFixed(0)}k hrs
            </div>
            <div className="text-[10px] text-slate-500">Arrhenius thermal life</div>
          </div>
        </div>

        {syncedNotice && (
          <div className="inline-flex items-center gap-1.5 text-xs font-mono font-medium text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>{syncedNotice}</span>
          </div>
        )}
      </div>

      {/* ==================================================================== */}
      {/* 1. ALL CIRCUIT CAPACITORS OVERVIEW MATRIX                            */}
      {/* ==================================================================== */}
      <div className="bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 flex flex-wrap items-center justify-between gap-2">
          <div className="text-[12px] font-medium text-slate-900 dark:text-[#eef0f5]">
            Circuit Capacitor Inventory — Click any row to inspect &amp; edit
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: 'all', label: `All (${allSolved.length})` },
                { id: 'bus', label: 'Power Bus' },
                { id: 'tank', label: 'Tank / Clamp' },
                { id: 'emi', label: 'EMI / Safety' },
              ] as { id: RoleFilter; label: string }[]
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setRoleFilter(f.id)}
                className={`px-2 py-0.5 rounded text-[11px] font-mono border cursor-pointer ${
                  roleFilter === f.id
                    ? 'bg-blue-600 border-blue-600 text-white font-semibold'
                    : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs font-mono">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 bg-slate-50/40 dark:bg-slate-900/30">
                <th className="py-2 px-3">Designator &amp; Role</th>
                <th className="py-2 px-3">Target C / V_pk</th>
                <th className="py-2 px-3">I_rms Total</th>
                <th className="py-2 px-3">Active Architecture</th>
                <th className="py-2 px-3">Effective C / ESR</th>
                <th className="py-2 px-3">V-Derate / I-Util</th>
                <th className="py-2 px-3">L10 / Loss</th>
                <th className="py-2 px-3">Area / Cost</th>
                <th className="py-2 px-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70">
              {filteredOverviewEntries.map(({ req, sol: bank, hyb, footprint_mm2, cost_USD }) => {
                const isSelected = req.id === activeReq.id;
                const effCap = hyb ? hyb.totalCapEff_uF : bank.bank_C_uF;
                const effEsr = hyb ? hyb.esrEffAtFsw_mOhm : bank.bank_ESR_mOhm;
                const effVder = hyb ? hyb.worstVoltageDerating_pct : bank.voltageDerating_pct;
                const effIutil = hyb ? hyb.worstRippleUtilization_pct : bank.rippleUtilization_pct;
                const effL10 = hyb ? hyb.minL10Life_hrs : bank.L10_life_hrs;
                const effLoss = hyb ? hyb.P_loss_total_W : bank.P_loss_total_W;
                const effStatus = hyb ? hyb.status : bank.status;

                return (
                  <tr
                    key={req.id}
                    onClick={() => selectRequirement(req.id)}
                    className={`cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-blue-50/80 dark:bg-blue-950/30'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-900/40'
                    }`}
                  >
                    <td className="py-2 px-3">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {req.designator}
                        </span>
                        {hyb && (
                          <span className="px-1.5 py-0.2 rounded bg-blue-500/15 text-blue-700 dark:text-blue-300 text-[9px] font-semibold">
                            HYBRID
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] font-sans text-slate-500 truncate max-w-[200px]">
                        {req.name}
                      </div>
                    </td>
                    <td className="py-2 px-3 tabular-nums">
                      <div className="text-blue-600 dark:text-blue-400 font-semibold">
                        {formatCapValue(req.minRequiredC_uF ?? req.targetC_uF)}
                      </div>
                      <div className="text-[10px] text-slate-500">{req.V_op_pk_V.toFixed(0)} Vpk</div>
                    </td>
                    <td className="py-2 px-3 tabular-nums text-slate-800 dark:text-slate-200">
                      {req.I_total_rms_A.toFixed(1)} A
                    </td>
                    <td className="py-2 px-3">
                      {hyb ? (
                        <>
                          <div className="font-semibold text-slate-800 dark:text-slate-200 truncate max-w-[210px]" title={hyb.summaryLabel}>
                            {hyb.summaryLabel}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            {hyb.branches.length} branches · {hyb.totalUnits} units
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="font-semibold text-slate-800 dark:text-slate-200">
                            {bank.unitPart.mpn}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            {bank.seriesCount}S × {bank.parallelCount}P ({bank.totalUnits}×)
                          </div>
                        </>
                      )}
                    </td>
                    <td className="py-2 px-3 tabular-nums">
                      <div>{formatCapValue(effCap)}</div>
                      <div className="text-[10px] text-slate-500">{effEsr.toFixed(1)} mΩ</div>
                    </td>
                    <td className="py-2 px-3 tabular-nums">
                      <div className={effVder > 85 ? 'text-amber-600 dark:text-amber-400 font-semibold' : ''}>
                        {effVder.toFixed(0)}% V
                      </div>
                      <div className="text-[10px] text-slate-500">{effIutil.toFixed(0)}% I_rms</div>
                    </td>
                    <td className="py-2 px-3 tabular-nums">
                      <div>{(effL10 / 1000).toFixed(0)}k hrs</div>
                      <div className="text-[10px] text-slate-500">{effLoss.toFixed(2)} W</div>
                    </td>
                    <td className="py-2 px-3 tabular-nums">
                      <div>{(footprint_mm2 / 100).toFixed(1)} cm²</div>
                      <div className="text-[10px] text-slate-500">${cost_USD.toFixed(2)}</div>
                    </td>
                    <td className="py-2 px-3 font-sans font-medium">
                      {effStatus === 'critical' ? (
                        <span className="inline-flex items-center gap-1.5 text-rose-600 dark:text-rose-400">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                          Critical
                        </span>
                      ) : effStatus === 'warning' ? (
                        <span className="inline-flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                          Tight
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          Nominal
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* ==================================================================== */}
      {/* 2. UNIFIED SELECTED CAPACITOR WORKBENCH + SUB-TABS                   */}
      {/* ==================================================================== */}
      <div className="bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <BatteryCharging className="w-4 h-4 text-blue-500 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {activeReq.designator} — {activeReq.name}
              </h3>
              <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-mono text-slate-600 dark:text-slate-300">
                f_rip = {activeReq.f_sw_kHz.toFixed(1)} kHz · V_min_rated ≥ {activeReq.V_min_rated_V} V
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{activeReq.description}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex flex-wrap rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden">
              {(
                [
                  { id: 'design', label: 'Design & Matrix', icon: Sliders },
                  { id: 'impedance', label: 'Ripple & |Z(f)|', icon: Activity },
                  { id: 'thermal', label: 'Thermal, L10 & Balancing', icon: Zap },
                  { id: 'catalog', label: `COTS Catalog (${activeEntry.catalogRanked.length})`, icon: Package },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                      activeTab === tab.id
                        ? 'bg-blue-600 text-white'
                        : 'bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {activeReq.syncTarget && (
              <button
                type="button"
                onClick={() => applyBankToCircuit(sol)}
                className="px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <ArrowRightLeft className="w-3.5 h-3.5" />
                Apply {formatCapValue(sol.bank_C_uF)} &amp; ESR to Circuit
              </button>
            )}
          </div>
        </div>

        {/* GUIDED 1-CLICK BANK STRESS & DERATING FIX ASSISTANT (only when non-nominal) */}
        {sol.status !== 'ok' && guidedFixes.length > 0 && !isSelectedHybridCap && (
          <div
            role="alert"
            className={`rounded-md border p-3 space-y-2.5 ${
              sol.status === 'critical'
                ? 'border-rose-500/70 bg-rose-50 dark:bg-rose-950/25'
                : 'border-amber-500/70 bg-amber-50 dark:bg-amber-950/25'
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                {sol.status === 'critical' ? (
                  <ShieldAlert className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                )}
                <div>
                  <div
                    className={`text-xs font-semibold ${
                      sol.status === 'critical'
                        ? 'text-rose-800 dark:text-rose-200'
                        : 'text-amber-800 dark:text-amber-200'
                    }`}
                  >
                    {sol.status === 'critical' ? 'Critical Stress Detected' : 'Tight Margin Warning'} on {activeReq.designator} ({sol.unitPart.mpn})
                  </div>
                  <div className="text-[11px] text-slate-700 dark:text-slate-300 mt-0.5">
                    {sol.statusReason}
                  </div>
                </div>
              </div>
              <div className="text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300">
                {sol.voltageDerating_pct.toFixed(0)}% V · {sol.rippleUtilization_pct.toFixed(0)}% I_rms · T={sol.T_hotspot_C.toFixed(0)}°C
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200/70 dark:border-slate-800">
              <span className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-600 dark:text-slate-400">
                <Wrench className="w-3 h-3" /> Ranked 1-Click Fixes:
              </span>
              {guidedFixes.map((fix, idx) => (
                <button
                  key={fix.id}
                  type="button"
                  onClick={() => applyGuidedCapFix(fix)}
                  className={`px-2.5 py-1 rounded text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    idx === 0
                      ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                      : 'bg-white dark:bg-[#1c202b] border border-slate-300 dark:border-slate-700 hover:border-blue-500 text-slate-800 dark:text-slate-200'
                  }`}
                  title={fix.impact}
                >
                  <Check className="w-3 h-3 shrink-0" />
                  <span>{fix.label}</span>
                  <span className={`text-[10px] font-mono ${idx === 0 ? 'text-emerald-100' : 'text-slate-500 dark:text-slate-400'}`}>
                    ({fix.impact.split('·')[0].trim()})
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ==================================================================== */}
      {/* TAB 1: DESIGN & MATRIX (HYBRID COMPOSER + S×P MATRIX BUILDER)        */}
      {/* ==================================================================== */}
      {activeTab === 'design' && (
        <div className="space-y-4">
          {/* Hybrid Multi-Branch Composer (for C_in, C_out, C_DC — always accessible via role pills) */}
          <div className="bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-blue-500 shrink-0" />
                <div>
                  <div className="text-[13px] font-medium text-slate-900 dark:text-[#eef0f5]">
                    Hybrid Parallel Capacitor Matrix ({hybridRole === 'dcdc-cin' ? 'C_in Primary Bus' : hybridRole === 'dcdc-cout' ? 'C_out Output Bank' : 'C_DC HV DC-Link'})
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Synced directly to Schematic, LTspice (.asc), QSPICE (.qsch), SPICE (.cir) &amp; PLECS (.plecs)
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {mode === 'dcdc' ? (
                  <>
                    <button
                      type="button"
                      onClick={() => selectHybridRoleSynced('dcdc-cin')}
                      className={`px-2.5 py-1 rounded text-xs font-mono border cursor-pointer ${
                        hybridRole === 'dcdc-cin'
                          ? 'bg-blue-600 border-blue-600 text-white font-semibold'
                          : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      C_in (Primary DC Bus)
                    </button>
                    <button
                      type="button"
                      onClick={() => selectHybridRoleSynced('dcdc-cout')}
                      className={`px-2.5 py-1 rounded text-xs font-mono border cursor-pointer ${
                        hybridRole === 'dcdc-cout'
                          ? 'bg-blue-600 border-blue-600 text-white font-semibold'
                          : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      C_out (Secondary Output)
                    </button>
                  </>
                ) : (
                  <span className="px-2.5 py-1 rounded text-xs font-mono bg-blue-600 text-white font-semibold">
                    C_DC (HV DC-Link Bank)
                  </span>
                )}
              </div>
            </div>

            <div className="p-4 space-y-3.5">
              {/* Quick Presets + Hybrid Actions */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-mono text-slate-500 mr-1">Presets:</span>
                  {(
                    [
                      { id: '3elec-2mlcc', label: '3× Electrolytic + 2× MLCC' },
                      { id: '4poly-4mlcc', label: '4× Polymer + 4× MLCC' },
                      { id: '2film-4mlcc', label: '2× MKP Film + 4× MLCC' },
                      { id: '4elec-2film', label: '4× Electrolytic + 2× Film' },
                    ] as { id: HybridCapPresetId; label: string }[]
                  ).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => applyHybridPreset(p.id)}
                      className="px-2 py-1 rounded text-[11px] font-mono bg-slate-100 hover:bg-blue-50 dark:bg-slate-900 dark:hover:bg-blue-950/40 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 hover:border-blue-500 cursor-pointer"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {activeHybridConfig.branches.some((b) => b.locked) && (
                    <button
                      type="button"
                      onClick={unlockAllHybridBranches}
                      className="px-2.5 py-1 rounded text-xs font-mono border border-amber-500/60 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300 inline-flex items-center gap-1 cursor-pointer"
                      title="Unlock all branches so Auto-Solve can resize every branch"
                    >
                      <Unlock className="w-3.5 h-3.5" /> Unlock All
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleAutoSolveHybridBank}
                    className="px-2.5 py-1 rounded text-xs font-mono bg-blue-600 hover:bg-blue-500 text-white inline-flex items-center gap-1 cursor-pointer font-semibold"
                    title="Auto-solve suitable capacitance, series count (S), and parallel Qty for all unlocked branches"
                  >
                    <Sparkles className="w-3.5 h-3.5" /> Auto-Solve Unlocked C &amp; Qty
                  </button>
                  {activeHybridConfig.branches.length < 4 && (
                    <button
                      type="button"
                      onClick={addHybridBranch}
                      className="px-2.5 py-1 rounded text-xs font-mono bg-emerald-600 hover:bg-emerald-500 text-white inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Parallel Branch
                    </button>
                  )}
                </div>
              </div>

              {hybridSol.status !== 'ok' && (
                <div
                  role="alert"
                  className={`rounded-md border p-3 flex flex-wrap items-center justify-between gap-2 ${
                    hybridSol.status === 'critical'
                      ? 'border-rose-500/70 bg-rose-50 dark:bg-rose-950/25 text-rose-900 dark:text-rose-200'
                      : 'border-amber-500/70 bg-amber-50 dark:bg-amber-950/25 text-amber-900 dark:text-amber-200'
                  }`}
                >
                  <div className="flex items-start gap-2 text-xs">
                    {hybridSol.status === 'critical' ? (
                      <ShieldAlert className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    )}
                    <div>
                      <div className="font-semibold">
                        {hybridSol.status === 'critical'
                          ? 'Hybrid Bank Stress Violation'
                          : 'Hybrid Bank Margin / Anti-Resonance Warning'}
                      </div>
                      <div className="text-[11px] opacity-90">{hybridSol.statusReason}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleAutoSolveHybridBank}
                    className="px-2.5 py-1 rounded text-[11px] font-medium bg-emerald-600 hover:bg-emerald-500 text-white inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <Sparkles className="w-3 h-3" /> Auto-Fix Unlocked Branches
                  </button>
                </div>
              )}

              {/* Spec Compliance + Hybrid KPI Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs font-mono">
                <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
                  <div className="text-[10px] text-slate-500">Effective C (vs Req)</div>
                  <div className={`font-semibold tabular-nums ${hybridReqCompliance.capOk ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                    {formatCapValue(hybridSol.totalCapEff_uF)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    Req ≥ {formatCapValue(hybridReqCompliance.reqC)} · Nom {formatCapValue(hybridSol.totalCapNominal_uF)}
                  </div>
                </div>
                <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
                  <div className="text-[10px] text-slate-500">ESR / |Z| @ {hybridConditions.fsw_kHz.toFixed(0)} kHz</div>
                  <div className={`font-semibold tabular-nums ${hybridReqCompliance.esrOk ? 'text-slate-900 dark:text-white' : 'text-amber-600 dark:text-amber-400'}`}>
                    {hybridSol.esrEffAtFsw_mOhm.toFixed(2)} mΩ / {hybridSol.Z_at_fsw_mOhm.toFixed(2)} mΩ
                  </div>
                  <div className="text-[10px] text-slate-500">
                    ESL_eff: {hybridSol.eslEff_nH.toFixed(2)} nH
                    {activeReq.maxEsr_mOhm !== undefined ? ` · Max ${activeReq.maxEsr_mOhm.toFixed(1)} mΩ` : ''}
                  </div>
                </div>
                <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
                  <div className="text-[10px] text-slate-500">Est. Ripple ΔV_pp</div>
                  <div className={`font-semibold tabular-nums ${engineeringAnalysis.meetsRippleSpec ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                    {engineeringAnalysis.dV_total_pp_V.toFixed(2)} V ({engineeringAnalysis.dV_total_pct.toFixed(2)}%)
                  </div>
                  <div className="text-[10px] text-slate-500">
                    C: {engineeringAnalysis.dV_C_pp_V.toFixed(2)}V · ESR: {engineeringAnalysis.dV_ESR_pp_V.toFixed(2)}V
                  </div>
                </div>
                <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
                  <div className="text-[10px] text-slate-500">Anti-Resonance Peak</div>
                  <div className={`font-semibold tabular-nums ${
                    hybridSol.antiResonanceRisk === 'high'
                      ? 'text-rose-600 dark:text-rose-400'
                      : hybridSol.antiResonanceRisk === 'moderate'
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }`}>
                    {hybridSol.f_antiresonance_kHz
                      ? `${hybridSol.f_antiresonance_kHz.toFixed(0)} kHz (${hybridSol.Z_antiresonance_mOhm?.toFixed(1)} mΩ)`
                      : 'Damped (None)'}
                  </div>
                  <div className="text-[10px] text-slate-500">Risk: {hybridSol.antiResonanceRisk}</div>
                </div>
                <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
                  <div className="text-[10px] text-slate-500">Stress / Loss</div>
                  <div className="font-semibold text-slate-900 dark:text-white tabular-nums">
                    {hybridSol.worstVoltageDerating_pct.toFixed(0)}% V · {hybridSol.worstRippleUtilization_pct.toFixed(0)}% I_rms
                  </div>
                  <div className="text-[10px] text-slate-500">Loss: {hybridSol.P_loss_total_W.toFixed(2)} W</div>
                </div>
                <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50">
                  <div className="text-[10px] text-slate-500">Min L10 / Hotspot</div>
                  <div className={`font-semibold tabular-nums ${
                    hybridSol.status === 'critical'
                      ? 'text-rose-600 dark:text-rose-400'
                      : hybridSol.status === 'warning'
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }`}>
                    {(hybridSol.minL10Life_hrs / 1000).toFixed(0)}k hrs · {hybridSol.worstHotspot_C.toFixed(1)}°C
                  </div>
                  <div className="text-[10px] text-slate-500">
                    {engineeringAnalysis.holdupTime_ms !== null
                      ? `Hold-up: ${engineeringAnalysis.holdupTime_ms.toFixed(1)} ms`
                      : `${hybridSol.totalUnits} total parts`}
                  </div>
                </div>
              </div>

              {/* Branch-by-Branch Editable Table */}
              <div className="overflow-x-auto border border-slate-200 dark:border-white/[0.08] rounded-lg">
                <table className="w-full text-left border-collapse text-xs font-mono">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-white/[0.08] text-[11px] font-semibold text-slate-600 dark:text-[#a1a8b8] bg-slate-50 dark:bg-[#0e1015]">
                      <th className="py-2 px-2.5 whitespace-nowrap">Lock</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">Branch / Technology</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">COTS Part Preset</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">S × P (Qty)</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">C_each (µF)</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">ESR (mΩ)</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">ESL (nH)</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">V_rated (V)</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">I_rms/ea (A)</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">Shared Ripple</th>
                      <th className="py-2 px-2.5 whitespace-nowrap">T_hot / L10</th>
                      <th className="py-2 px-2.5 text-right whitespace-nowrap">Del</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-white/[0.06] bg-white dark:bg-[#14171f]">
                    {hybridSol.branches.map((br, idx) => (
                      <tr
                        key={br.branch.id}
                        className={`hover:bg-slate-50 dark:hover:bg-white/[0.02] ${
                          br.branch.locked ? 'bg-amber-50/40 dark:bg-amber-950/15' : ''
                        }`}
                      >
                        <td className="py-2 px-2.5">
                          <LockToggleButton
                            compact
                            locked={Boolean(br.branch.locked)}
                            recentlyAutoUpdated={!br.branch.locked}
                            onToggle={() => updateBranchField(idx, 'locked', !br.branch.locked)}
                            label={`Branch ${idx + 1} (${br.branch.label})`}
                          />
                        </td>
                        <td className="py-2 px-2.5 space-y-1">
                          <select
                            value={br.branch.technology}
                            onChange={(e) =>
                              updateBranchField(idx, 'technology', e.target.value as CapTechnology)
                            }
                            className="w-36 px-2 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-[11px] text-slate-900 dark:text-[#eef0f6]"
                          >
                            <option value="electrolytic">Electrolytic</option>
                            <option value="polymer">Polymer Solid</option>
                            <option value="mlcc">MLCC Ceramic</option>
                            <option value="film">MKP Film</option>
                          </select>
                          <input
                            type="text"
                            value={br.branch.label}
                            onChange={(e) => updateBranchField(idx, 'label', e.target.value)}
                            className="w-36 block px-2 py-0.5 rounded bg-slate-50 dark:bg-[#090a0d] border border-slate-200 dark:border-white/[0.08] text-[10px] text-slate-700 dark:text-[#a1a8b8]"
                          />
                        </td>
                        <td className="py-2 px-2.5">
                          <select
                            value={READY_COTS_CAPACITORS.find((p) => p.mpn === br.branch.mpn)?.id || ''}
                            onChange={(e) => assignCotsPartToBranch(idx, e.target.value)}
                            className="w-48 px-2 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-[11px] text-slate-900 dark:text-[#eef0f6]"
                          >
                            <option value="">Custom / Manual</option>
                            {READY_COTS_CAPACITORS.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.mpn} ({p.C_uF}µF/{p.V_dc_rated_V ?? p.V_rated_V}V)
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="py-2 px-2.5">
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min={1}
                              max={4}
                              title="Series units (S)"
                              aria-label="Series count"
                              value={br.branch.seriesCount ?? 1}
                              onChange={(e) =>
                                updateBranchField(
                                  idx,
                                  'seriesCount',
                                  Math.max(1, Math.min(4, Number(e.target.value) || 1))
                                )
                              }
                              className="w-10 px-1 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-slate-900 dark:text-[#eef0f6] tabular-nums"
                            />
                            <span className="text-[10px] text-slate-400">S×</span>
                            <input
                              type="number"
                              min={1}
                              max={24}
                              title="Parallel units (P)"
                              aria-label="Parallel count"
                              value={br.branch.qty}
                              onChange={(e) =>
                                updateBranchField(idx, 'qty', Math.max(1, Number(e.target.value) || 1))
                              }
                              className="w-11 px-1 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-slate-900 dark:text-[#eef0f6] tabular-nums font-bold"
                            />
                            <span className="text-[10px] text-slate-400">P</span>
                          </div>
                        </td>
                        <td className="py-2 px-2.5">
                          <input
                            type="number"
                            step="any"
                            min={0.01}
                            value={br.branch.capEach_uF}
                            onChange={(e) =>
                              updateBranchField(
                                idx,
                                'capEach_uF',
                                Math.max(0.001, Number(e.target.value) || 0.1)
                              )
                            }
                            className="w-16 px-1.5 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-slate-900 dark:text-[#eef0f6] tabular-nums"
                          />
                          {br.mlccBiasDerate_pct > 1 && (
                            <div className="text-[10px] text-amber-700 dark:text-amber-400 font-medium mt-0.5">
                              -{br.mlccBiasDerate_pct}% DC bias
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-2.5">
                          <input
                            type="number"
                            step="0.1"
                            min={0.1}
                            value={br.branch.esrEach_mOhm}
                            onChange={(e) =>
                              updateBranchField(
                                idx,
                                'esrEach_mOhm',
                                Math.max(0.1, Number(e.target.value) || 1)
                              )
                            }
                            className="w-14 px-1.5 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-slate-900 dark:text-[#eef0f6] tabular-nums"
                          />
                        </td>
                        <td className="py-2 px-2.5">
                          <input
                            type="number"
                            step="0.1"
                            min={0.2}
                            value={br.branch.eslEach_nH}
                            onChange={(e) =>
                              updateBranchField(
                                idx,
                                'eslEach_nH',
                                Math.max(0.2, Number(e.target.value) || 1)
                              )
                            }
                            className="w-14 px-1.5 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-slate-900 dark:text-[#eef0f6] tabular-nums"
                          />
                        </td>
                        <td className="py-2 px-2.5">
                          <input
                            type="number"
                            min={10}
                            value={br.branch.vRated_V}
                            onChange={(e) =>
                              updateBranchField(
                                idx,
                                'vRated_V',
                                Math.max(10, Number(e.target.value) || 50)
                              )
                            }
                            className="w-14 px-1.5 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-slate-900 dark:text-[#eef0f6] tabular-nums"
                          />
                          <div
                            className={`text-[10px] mt-0.5 ${
                              br.voltageDerating_pct > 85
                                ? 'text-amber-700 dark:text-amber-400 font-bold'
                                : 'text-slate-600 dark:text-[#727b8e]'
                            }`}
                          >
                            {br.voltageDerating_pct.toFixed(0)}% V
                          </div>
                        </td>
                        <td className="py-2 px-2.5">
                          <input
                            type="number"
                            step="0.1"
                            min={0.1}
                            value={br.branch.iRmsEach_A}
                            onChange={(e) =>
                              updateBranchField(
                                idx,
                                'iRmsEach_A',
                                Math.max(0.1, Number(e.target.value) || 1)
                              )
                            }
                            className="w-14 px-1.5 py-1 rounded bg-white dark:bg-[#0e1015] border border-slate-300 dark:border-white/[0.12] text-slate-900 dark:text-[#eef0f6] tabular-nums"
                          />
                        </td>
                        <td className="py-2 px-2.5 tabular-nums whitespace-nowrap">
                          <div className="font-semibold text-blue-700 dark:text-blue-400">
                            {br.I_total_branch_A.toFixed(2)} A ({br.rippleShare_pct.toFixed(0)}%)
                          </div>
                          <div
                            className={`text-[10px] ${
                              br.rippleUtilization_pct > 100
                                ? 'text-rose-700 dark:text-rose-400 font-bold'
                                : br.rippleUtilization_pct > 85
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-slate-600 dark:text-[#727b8e]'
                            }`}
                          >
                            {br.I_per_cap_A.toFixed(2)} A/ea ({br.rippleUtilization_pct.toFixed(0)}%)
                          </div>
                        </td>
                        <td className="py-2 px-2.5 tabular-nums whitespace-nowrap">
                          <div className="text-slate-900 dark:text-[#eef0f6]">
                            {br.T_hotspot_C.toFixed(1)}°C
                          </div>
                          <div className="text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                            {(br.L10_life_hrs / 1000).toFixed(0)}k hrs
                          </div>
                        </td>
                        <td className="py-2 px-2.5 text-right">
                          <button
                            type="button"
                            disabled={activeHybridConfig.branches.length <= 1}
                            onClick={() => removeHybridBranch(idx)}
                            className="p-1 rounded text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 disabled:opacity-30 cursor-pointer"
                            title="Remove branch"
                            aria-label="Remove capacitor branch"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Single-Part S×P Bank Matrix Builder (for Tank, Clamp, Snubber, X2, Y2, or Reference Single-Tech Sizing) */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
            <div className="xl:col-span-5 bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-2">
                <div className="text-xs font-mono font-bold text-blue-600 dark:text-blue-400">
                  {activeReq.designator} Single-Part S×P Matrix Builder (Lock / Auto)
                </div>
                <div className="flex items-center gap-2">
                  {(activeCfg.locks.targetC_uF ||
                    activeCfg.locks.partId ||
                    activeCfg.locks.seriesCount ||
                    activeCfg.locks.parallelCount) && (
                    <button
                      type="button"
                      onClick={() =>
                        updateActiveCfg((p) => ({
                          ...p,
                          locks: { ...DEFAULT_CAP_LOCKS },
                          overrides: {},
                        }))
                      }
                      className="text-[11px] font-medium text-amber-600 dark:text-amber-400 hover:underline cursor-pointer"
                    >
                      Unlock All
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const solved = autoSolveCapacitorBank(
                        activeReq,
                        activeCfg.overrides,
                        activeCfg.locks
                      );
                      updateActiveCfg((p) => ({
                        ...p,
                        overrides: solved.nextOverrides,
                      }));
                      showNotice(
                        `Auto-solved unlocked matrix: ${solved.sol.seriesCount}S×${solved.sol.parallelCount}P ${solved.sol.unitPart.mpn}`
                      );
                    }}
                    className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer inline-flex items-center gap-1"
                  >
                    <Sparkles className="w-3 h-3" /> Auto-Solve Unlocked Matrix
                  </button>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between gap-1 mb-0.5">
                  <span className="text-[11px] font-mono text-slate-500">
                    Unit Capacitor Part (Dielectric &amp; Dimensions)
                  </span>
                  <LockToggleButton
                    compact
                    locked={activeCfg.locks.partId}
                    recentlyAutoUpdated={!activeCfg.locks.partId}
                    onToggle={() => toggleLock('partId')}
                    label="Unit Capacitor"
                  />
                </div>
                <select
                  value={sol.unitPart.id}
                  onChange={(e) => setOverride('partId', e.target.value, 'partId')}
                  className={`w-full px-2 py-1.5 text-xs font-mono bg-slate-50 dark:bg-slate-900 border rounded ${
                    activeCfg.locks.partId
                      ? 'border-amber-500/60'
                      : 'border-slate-300 dark:border-slate-700'
                  }`}
                >
                  {READY_COTS_CAPACITORS.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.mpn} · {formatCapValue(c.C_uF)} / {c.V_rated_V}V ({c.dielectricLabel})
                    </option>
                  ))}
                </select>
                <div className="mt-1 text-[10px] font-mono text-slate-500 tabular-nums">
                  Unit: {sol.unitPart.dimensions_mm} · LCSC {sol.unitPart.lcscPartNumber || '—'} · I_rms={sol.unitPart.I_rms_A}A · ESR={sol.unitPart.ESR_mOhm}mΩ
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <div className="flex items-center justify-between gap-1 mb-0.5">
                    <span className="text-[11px] font-mono text-slate-500">Target C (µF)</span>
                    <LockToggleButton
                      compact
                      locked={activeCfg.locks.targetC_uF}
                      recentlyAutoUpdated={!activeCfg.locks.targetC_uF}
                      onToggle={() => toggleLock('targetC_uF')}
                      label="Target C"
                    />
                  </div>
                  <input
                    type="number"
                    step={activeReq.targetC_uF < 1 ? 0.01 : 10}
                    min={0.001}
                    value={
                      activeCfg.locks.targetC_uF
                        ? activeCfg.overrides.targetC_uF ?? activeReq.targetC_uF
                        : activeReq.targetC_uF
                    }
                    onChange={(e) =>
                      setOverride('targetC_uF', Math.max(0.001, Number(e.target.value)), 'targetC_uF')
                    }
                    className={`w-full px-2 py-1 text-xs font-mono tabular-nums bg-slate-50 dark:bg-slate-900 border rounded ${
                      activeCfg.locks.targetC_uF
                        ? 'border-amber-500/60'
                        : 'border-slate-300 dark:border-slate-700'
                    }`}
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between gap-1 mb-0.5">
                    <span className="text-[11px] font-mono text-slate-500">Series (S)</span>
                    <LockToggleButton
                      compact
                      locked={activeCfg.locks.seriesCount}
                      recentlyAutoUpdated={!activeCfg.locks.seriesCount}
                      onToggle={() => toggleLock('seriesCount')}
                      label="Series Count"
                    />
                  </div>
                  <input
                    type="number"
                    min={1}
                    max={4}
                    value={sol.seriesCount}
                    onChange={(e) =>
                      setOverride(
                        'seriesCount',
                        Math.max(1, Math.min(4, Math.round(Number(e.target.value)))),
                        'seriesCount'
                      )
                    }
                    className={`w-full px-2 py-1 text-xs font-mono tabular-nums bg-slate-50 dark:bg-slate-900 border rounded ${
                      activeCfg.locks.seriesCount ? 'border-amber-500/60' : 'border-emerald-500/60'
                    }`}
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between gap-1 mb-0.5">
                    <span className="text-[11px] font-mono text-slate-500">Parallel (P)</span>
                    <LockToggleButton
                      compact
                      locked={activeCfg.locks.parallelCount}
                      recentlyAutoUpdated={!activeCfg.locks.parallelCount}
                      onToggle={() => toggleLock('parallelCount')}
                      label="Parallel Count"
                    />
                  </div>
                  <input
                    type="number"
                    min={1}
                    max={32}
                    value={sol.parallelCount}
                    onChange={(e) =>
                      setOverride(
                        'parallelCount',
                        Math.max(1, Math.min(32, Math.round(Number(e.target.value)))),
                        'parallelCount'
                      )
                    }
                    className={`w-full px-2 py-1 text-xs font-mono tabular-nums bg-slate-50 dark:bg-slate-900 border rounded ${
                      activeCfg.locks.parallelCount
                        ? 'border-amber-500/60'
                        : 'border-emerald-500/60'
                    }`}
                  />
                </div>
              </div>

              <div
                className={`p-2.5 rounded border text-xs ${
                  sol.status === 'critical'
                    ? 'bg-rose-50 dark:bg-rose-950/30 border-rose-500/60 text-rose-800 dark:text-rose-200'
                    : sol.status === 'warning'
                    ? 'bg-amber-50 dark:bg-amber-950/25 border-amber-500/60 text-amber-800 dark:text-amber-200'
                    : 'bg-emerald-50/70 dark:bg-emerald-950/20 border-emerald-500/40 text-emerald-800 dark:text-emerald-200'
                }`}
              >
                <div className="font-semibold flex items-center gap-1.5">
                  {sol.status === 'ok' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>
                    {sol.seriesCount}S × {sol.parallelCount}P = {sol.totalUnits}× Units (${sol.totalCost_USD.toFixed(2)})
                  </span>
                </div>
                <div className="text-[11px] mt-0.5">{sol.statusReason}</div>
                <div className="text-[10px] font-mono opacity-85 mt-1">
                  Sizing: P_cap={sol.P_cap ?? sol.parallelCount} · P_rms={sol.P_rms ?? sol.parallelCount} · P_esr={sol.P_esr ?? 1} · P_therm={sol.P_therm ?? 1} (Gov: {sol.governingConstraint ?? 'capacitance'})
                </div>
                {activeReq.cSizingNote && (
                  <div className="text-[10px] font-mono opacity-80 mt-0.5">{activeReq.cSizingNote}</div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs font-mono border-t border-slate-200 dark:border-slate-800 pt-2.5">
                <div className="flex justify-between">
                  <span className="text-slate-500">Bank C_total:</span>
                  <span className="font-semibold text-blue-600 dark:text-blue-400 tabular-nums">
                    {formatCapValue(sol.bank_C_uF)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Bank V_rated:</span>
                  <span className="font-semibold tabular-nums">
                    {sol.bank_V_rated_V} V ({sol.voltageDerating_pct.toFixed(0)}%)
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Bank ESR / ESL:</span>
                  <span className="tabular-nums">
                    {sol.bank_ESR_mOhm.toFixed(1)}mΩ / {sol.bank_ESL_nH.toFixed(1)}nH
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Self-Resonant f_SRF:</span>
                  <span className="tabular-nums">{sol.f_SRF_kHz.toFixed(0)} kHz</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Ripple Loss / Thot:</span>
                  <span className="tabular-nums">
                    {sol.P_loss_total_W.toFixed(2)}W · {sol.T_hotspot_C.toFixed(1)}°C
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Arrhenius L10 Life:</span>
                  <span className="font-semibold text-emerald-600 dark:text-emerald-400 tabular-nums">
                    {(sol.L10_life_hrs / 1000).toFixed(1)}k hrs ({sol.L10_life_years.toFixed(1)}y)
                  </span>
                </div>
              </div>
            </div>

            {/* Live |Z(f)| Chart right beside the Builder */}
            <div className="xl:col-span-7 bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4">
              {isSelectedHybridCap ? (
                <InteractiveChart
                  title={`Hybrid Parallel Bank Impedance |Z(f)| & Anti-Resonance (${hybridRole === 'dcdc-cin' ? 'C_in' : hybridRole === 'dcdc-cout' ? 'C_out' : 'C_DC'})`}
                  subtitle={`Combined Bank |Z| vs Individual Branches · Ripple Marker @ ${hybridConditions.fsw_kHz.toFixed(0)} kHz`}
                  data={hybridImpedanceChartData}
                  xKey="freq_kHz"
                  xLabel="Frequency"
                  xUnit="kHz"
                  logX
                  currentX={hybridConditions.fsw_kHz}
                  currentXLabel={`f_rip=${hybridConditions.fsw_kHz.toFixed(0)}kHz`}
                  series={[
                    { key: 'Z_total_mOhm', name: 'Combined Bank |Z|', unit: 'mΩ', color: '#06b6d4', axis: 'left' },
                    ...hybridSol.branches.map((br, i) => ({
                      key: `b${i}`,
                      name: `${br.branch.qty}× ${br.branch.label}`,
                      unit: 'mΩ',
                      color: ['#f59e0b', '#10b981', '#a855f7', '#ec4899'][i % 4],
                      axis: 'left' as const,
                      dashed: true,
                    })),
                  ]}
                />
              ) : (
                <InteractiveChart
                  title={`Capacitor Bank Impedance |Z(f)| & Self-Resonant Notch (${activeReq.designator})`}
                  subtitle={`Total ESL=${sol.bank_ESL_nH.toFixed(1)}nH, ESR=${sol.bank_ESR_mOhm.toFixed(1)}mΩ · f_SRF=${sol.f_SRF_kHz.toFixed(0)}kHz · f_rip=${activeReq.f_sw_kHz.toFixed(0)}kHz`}
                  data={sol.impedanceCurve}
                  xKey="freq_kHz"
                  xLabel="Frequency"
                  xUnit="kHz"
                  logX
                  currentX={activeReq.f_sw_kHz}
                  currentXLabel={`f_rip=${activeReq.f_sw_kHz.toFixed(0)}kHz`}
                  series={[
                    { key: 'Z_mOhm', name: 'Bank |Z(f)|', unit: 'mΩ', color: '#06b6d4', axis: 'left' },
                    { key: 'Xc_mOhm', name: 'Capacitive Xc', unit: 'mΩ', color: '#10b981', axis: 'left', dashed: true },
                  ]}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 2: RIPPLE VOLTAGE DECOMPOSITION & |Z(f)| IMPEDANCE               */}
      {/* ==================================================================== */}
      {activeTab === 'impedance' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <div className="xl:col-span-5 bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-3 text-xs font-mono">
            <div className="font-bold text-blue-600 dark:text-blue-400 border-b border-slate-200 dark:border-slate-800 pb-2">
              Ripple Voltage &amp; Spec Compliance Budget ({activeReq.designator})
            </div>

            <div className="space-y-2">
              <div className="flex justify-between">
                <span className="text-slate-500">Capacitive Ripple (ΔV_C):</span>
                <span className="font-semibold tabular-nums">{engineeringAnalysis.dV_C_pp_V.toFixed(3)} Vpp</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">ESR Step Ripple (ΔV_ESR):</span>
                <span className="font-semibold tabular-nums">{engineeringAnalysis.dV_ESR_pp_V.toFixed(3)} Vpp</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">ESL Commutation Spike (est.):</span>
                <span className="tabular-nums text-amber-600 dark:text-amber-400">
                  {engineeringAnalysis.dV_ESL_spike_V.toFixed(3)} Vpk
                </span>
              </div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-2">
                <span className="font-semibold text-slate-800 dark:text-slate-200">Total ΔV_pp (C + ESR):</span>
                <span className={`font-bold tabular-nums ${engineeringAnalysis.meetsRippleSpec ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                  {engineeringAnalysis.dV_total_pp_V.toFixed(3)} V ({engineeringAnalysis.dV_total_pct.toFixed(2)}%)
                </span>
              </div>
              {engineeringAnalysis.targetRipple_pp_V !== null && (
                <div className="flex justify-between">
                  <span className="text-slate-500">Target Spec Limit:</span>
                  <span className="tabular-nums">
                    ≤ {engineeringAnalysis.targetRipple_pp_V.toFixed(2)} V ({engineeringAnalysis.targetRipple_pct?.toFixed(2)}%)
                  </span>
                </div>
              )}
              {engineeringAnalysis.holdupTime_ms !== null && (
                <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-2">
                  <span className="text-slate-500">Hold-Up Time Achieved:</span>
                  <span className={`font-semibold tabular-nums ${
                    engineeringAnalysis.targetHoldup_ms && engineeringAnalysis.holdupTime_ms < engineeringAnalysis.targetHoldup_ms
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }`}>
                    {engineeringAnalysis.holdupTime_ms.toFixed(2)} ms
                    {engineeringAnalysis.targetHoldup_ms ? ` (Req ≥ ${engineeringAnalysis.targetHoldup_ms} ms)` : ''}
                  </span>
                </div>
              )}
            </div>

            {isSelectedHybridCap && (
              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0e1015] space-y-1.5 text-[11px]">
                <div className="font-semibold text-slate-800 dark:text-[#eef0f6]">
                  Anti-Resonance &amp; High-Frequency Damping
                </div>
                <div className="font-sans text-slate-600 dark:text-[#a1a8b8] leading-relaxed">
                  {hybridSol.f_antiresonance_kHz
                    ? `Peak |Z| = ${hybridSol.Z_antiresonance_mOhm?.toFixed(1)} mΩ occurs at ${hybridSol.f_antiresonance_kHz.toFixed(0)} kHz (${hybridSol.antiResonanceRisk} risk vs f_rip=${hybridConditions.fsw_kHz.toFixed(0)} kHz). Bulk ESR damps the LC loop between bulk ESL and MLCC capacitance.`
                    : 'No parallel anti-resonance peak detected — bulk ESR cleanly damps the MLCC shunt branch across 5 kHz – 5 MHz.'}
                </div>
              </div>
            )}
          </div>

          <div className="xl:col-span-7 bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4">
            {isSelectedHybridCap ? (
              <InteractiveChart
                title={`Hybrid Parallel Bank Impedance |Z(f)| (${activeReq.designator})`}
                subtitle={`Combined Bank |Z| vs Individual Branches · Ripple Marker @ ${hybridConditions.fsw_kHz.toFixed(0)} kHz`}
                data={hybridImpedanceChartData}
                xKey="freq_kHz"
                xLabel="Frequency"
                xUnit="kHz"
                logX
                currentX={hybridConditions.fsw_kHz}
                currentXLabel={`f_rip=${hybridConditions.fsw_kHz.toFixed(0)}kHz`}
                series={[
                  { key: 'Z_total_mOhm', name: 'Combined Bank |Z|', unit: 'mΩ', color: '#06b6d4', axis: 'left' },
                  ...hybridSol.branches.map((br, i) => ({
                    key: `b${i}`,
                    name: `${br.branch.qty}× ${br.branch.label}`,
                    unit: 'mΩ',
                    color: ['#f59e0b', '#10b981', '#a855f7', '#ec4899'][i % 4],
                    axis: 'left' as const,
                    dashed: true,
                  })),
                ]}
              />
            ) : (
              <InteractiveChart
                title={`Capacitor Bank Impedance |Z(f)| & Self-Resonant Notch (${activeReq.designator})`}
                subtitle={`Total ESL=${sol.bank_ESL_nH.toFixed(1)}nH, ESR=${sol.bank_ESR_mOhm.toFixed(1)}mΩ · f_SRF=${sol.f_SRF_kHz.toFixed(0)}kHz`}
                data={sol.impedanceCurve}
                xKey="freq_kHz"
                xLabel="Frequency"
                xUnit="kHz"
                logX
                currentX={activeReq.f_sw_kHz}
                currentXLabel={`f_rip=${activeReq.f_sw_kHz.toFixed(0)}kHz`}
                series={[
                  { key: 'Z_mOhm', name: 'Bank |Z(f)|', unit: 'mΩ', color: '#06b6d4', axis: 'left' },
                  { key: 'Xc_mOhm', name: 'Capacitive Xc', unit: 'mΩ', color: '#10b981', axis: 'left', dashed: true },
                ]}
              />
            )}
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 3: THERMAL L10 SWEEP, BALANCING / BLEEDER & PRECHARGE / INRUSH   */}
      {/* ==================================================================== */}
      {activeTab === 'thermal' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <div className="xl:col-span-5 space-y-4">
            {/* Series Balancing & Safety Bleeder Resistor Card */}
            <div className="bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2.5 text-xs font-mono">
              <div className="font-bold text-blue-600 dark:text-blue-400 border-b border-slate-200 dark:border-slate-800 pb-2">
                Series Balancing &amp; HV Safety Bleeder ({activeReq.designator})
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Balancing Required (S &gt; 1):</span>
                <span className={`font-semibold ${engineeringAnalysis.needsBalancing ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                  {engineeringAnalysis.needsBalancing ? 'YES (Voltage-Sharing R_bal)' : 'Not Required (S = 1)'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">IEC 62368 HV Bleeder (≥ 60 V):</span>
                <span className="font-semibold">
                  {engineeringAnalysis.needsBleeder ? 'Required (< 60 V in ≤ 5 s)' : 'SELV (< 60 V)'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Recommended E24 R_bal / string unit:</span>
                <span className="font-bold text-blue-600 dark:text-blue-400 tabular-nums">
                  {engineeringAnalysis.R_bal_kOhm} kΩ ({engineeringAnalysis.recommendedResistorWatt_W} W rating)
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Bleeder Dissipation / Total:</span>
                <span className="tabular-nums">
                  {engineeringAnalysis.P_Rbal_each_W.toFixed(2)} W/res · {engineeringAnalysis.totalBleederLoss_W.toFixed(2)} W total
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Discharge Time to 60 V:</span>
                <span className={`font-semibold tabular-nums ${engineeringAnalysis.bleederDischarge60V_s > 5 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                  {engineeringAnalysis.bleederDischarge60V_s.toFixed(2)} s
                </span>
              </div>
            </div>

            {/* Inrush, Precharge & Physical Footprint Card */}
            <div className="bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2.5 text-xs font-mono">
              <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
                <span className="font-bold text-blue-600 dark:text-blue-400">
                  Stored Energy, Precharge &amp; Footprint
                </span>
                <div className="flex items-center gap-1">
                  <span className="text-[10px] text-slate-500">R_pre (Ω):</span>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    aria-label="Precharge Resistor Ohms"
                    value={prechargeR_Ohm}
                    onChange={(e) => setPrechargeR_Ohm(Math.max(1, Number(e.target.value) || 10))}
                    className="w-14 px-1.5 py-0.5 rounded bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 tabular-nums"
                  />
                </div>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Stored Energy (½·C·V²) / Charge:</span>
                <span className="font-semibold tabular-nums">
                  {engineeringAnalysis.energy_J.toFixed(2)} J · {engineeringAnalysis.charge_mC.toFixed(1)} mC
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Peak Inrush (V_pk / R_pre):</span>
                <span className="font-semibold tabular-nums">{engineeringAnalysis.prechargePeak_A.toFixed(1)} A</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Precharge 3τ Settling Time:</span>
                <span className="tabular-nums">{engineeringAnalysis.prechargeTime3Tau_ms.toFixed(1)} ms</span>
              </div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-2">
                <span className="text-slate-500">Bank PCB Area / Max Height:</span>
                <span className="font-semibold text-slate-900 dark:text-white tabular-nums">
                  {engineeringAnalysis.totalFootprint_cm2.toFixed(2)} cm² · {engineeringAnalysis.maxHeight_mm.toFixed(1)} mm
                </span>
              </div>
            </div>
          </div>

          <div className="xl:col-span-7 bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg p-4">
            <InteractiveChart
              title={`L10 Lifetime & Hotspot vs Ambient Temperature (${activeReq.designator})`}
              subtitle={`Arrhenius derating sweep 25°C – 85°C · Current operating ambient = ${effectiveTamb_C}°C`}
              data={engineeringAnalysis.tempSweep}
              xKey="Tamb_C"
              xLabel="Ambient Temperature"
              xUnit="°C"
              currentX={effectiveTamb_C}
              currentXLabel={`T_amb=${effectiveTamb_C}°C`}
              series={[
                { key: 'L10_kHrs', name: 'L10 Expected Life', unit: 'k hrs', color: '#10b981', axis: 'left' },
                { key: 'T_hotspot_C', name: 'Core Hotspot T_hot', unit: '°C', color: '#f59e0b', axis: 'right' },
              ]}
            />
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 4: READY COTS CAPACITOR CATALOG MATCHER                          */}
      {/* ==================================================================== */}
      {activeTab === 'catalog' && (
        <div className="bg-white dark:bg-[#14171f] border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-mono font-bold text-blue-600 dark:text-blue-400">
                  Off-The-Shelf Capacitor Selector ({activeReq.designator})
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Auto-sizes S × P arrays for each COTS capacitor to meet {formatCapValue(activeReq.targetC_uF)}, ≥{activeReq.V_min_rated_V}V, &amp; {activeReq.I_total_rms_A.toFixed(1)} Arms
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 text-[11px] font-mono text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={onlyVoltageFit}
                    onChange={(e) => setOnlyVoltageFit(e.target.checked)}
                    className="accent-blue-600"
                  />
                  Safe V-Derating (≤85%)
                </label>
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="Search MPN / Dielectric / LCSC..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="pl-8 pr-2.5 py-1 text-xs font-mono bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded"
                  />
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  { id: 'all', label: 'All Dielectrics' },
                  { id: 'recommended', label: 'Recommended for Role' },
                  { id: 'elec', label: 'Electrolytic' },
                  { id: 'polymer', label: 'Polymer' },
                  { id: 'mlcc', label: 'MLCC' },
                  { id: 'film', label: 'Film / X2 / Y' },
                ] as { id: DielectricFilter; label: string }[]
              ).map((df) => (
                <button
                  key={df.id}
                  type="button"
                  onClick={() => setDielectricFilter(df.id)}
                  className={`px-2 py-0.5 rounded text-[11px] font-mono border cursor-pointer ${
                    dielectricFilter === df.id
                      ? 'bg-blue-600 border-blue-600 text-white font-semibold'
                      : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {df.label}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs font-mono">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 bg-slate-50/40 dark:bg-slate-900/30">
                  <th className="py-2 px-3">MPN / Mfr / LCSC</th>
                  <th className="py-2 px-3">Dielectric</th>
                  <th className="py-2 px-3">Array (S×P)</th>
                  <th className="py-2 px-3">Bank C / V_rated</th>
                  <th className="py-2 px-3">ESR / f_SRF</th>
                  <th className="py-2 px-3">Ripple Util</th>
                  <th className="py-2 px-3">L10 Life / Cost</th>
                  <th className="py-2 px-3">Dimensions</th>
                  <th className="py-2 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70">
                {filteredCatalog.map((cand) => {
                  const isActive = cand.unitPart.id === sol.unitPart.id;
                  return (
                    <tr
                      key={cand.unitPart.id}
                      className={
                        isActive
                          ? 'bg-emerald-50/70 dark:bg-emerald-950/25'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-900/40'
                      }
                    >
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          {cand.unitPart.mpn}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {cand.unitPart.manufacturer} · LCSC {cand.unitPart.lcscPartNumber || '—'}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-sans text-[11px] text-slate-600 dark:text-slate-300">
                        {cand.unitPart.dielectricLabel}
                      </td>
                      <td className="py-2.5 px-3 font-semibold tabular-nums">
                        {cand.seriesCount}S × {cand.parallelCount}P ({cand.totalUnits}×)
                      </td>
                      <td className="py-2.5 px-3 tabular-nums">
                        <div className="text-blue-600 dark:text-blue-400 font-semibold">
                          {formatCapValue(cand.bank_C_uF)}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {cand.bank_V_rated_V}V ({cand.voltageDerating_pct.toFixed(0)}%)
                        </div>
                      </td>
                      <td className="py-2.5 px-3 tabular-nums">
                        <div>{cand.bank_ESR_mOhm.toFixed(1)} mΩ</div>
                        <div className="text-[10px] text-slate-500">
                          SRF {cand.f_SRF_kHz.toFixed(0)} kHz
                        </div>
                      </td>
                      <td className="py-2.5 px-3 tabular-nums">
                        <div>{cand.rippleUtilization_pct.toFixed(0)}% I_rms</div>
                        <div className="text-[10px] text-slate-500">
                          {cand.P_loss_total_W.toFixed(2)}W
                        </div>
                      </td>
                      <td className="py-2.5 px-3 tabular-nums">
                        <div className="text-emerald-600 dark:text-emerald-400">
                          {(cand.L10_life_hrs / 1000).toFixed(0)}k hrs
                        </div>
                        <div className="text-[10px] text-slate-500">
                          ${cand.totalCost_USD.toFixed(2)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-[11px] text-slate-500">
                        {cand.unitPart.dimensions_mm}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          {isSelectedHybridCap && (
                            <button
                              type="button"
                              onClick={() => addCotsPartAsHybridBranch(cand)}
                              className="px-2 py-1 rounded text-[11px] font-medium border border-blue-500/60 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30 cursor-pointer whitespace-nowrap"
                              title="Add this part as a new parallel branch in the Hybrid Matrix"
                            >
                              + Hybrid Branch
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => equipCatalogBank(cand)}
                            className={`px-2.5 py-1 rounded text-xs font-medium inline-flex items-center gap-1 cursor-pointer whitespace-nowrap ${
                              isActive
                                ? 'bg-emerald-600 text-white'
                                : 'bg-blue-600 hover:bg-blue-500 text-white'
                            }`}
                          >
                            {isActive ? (
                              <>
                                <Check className="w-3 h-3" /> Active
                              </>
                            ) : (
                              'Equip Bank'
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
