import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACDC_PRESETS,
  AcDcDesignState,
  DCDC_PRESETS,
  DcDcDesignState,
  SEMICONDUCTOR_DATABASE,
} from '../data/databases';
import {
  dedupeSpiceSubcktBlocks,
  generateManufacturerMosfetSubckt,
  generateManufacturerRectifierSubckt,
  generatePfcBoostDiodeSubckt,
} from './spiceModelLibrary';
import { solveAcDcDesign } from './acdcEngine';
import { solveDcDcDesign, syncDcdcTurnsRatioState } from './dcdcEngine';
import {
  ACDC_DEFAULT_LOCKS,
  DCDC_DEFAULT_LOCKS,
  DcDcLockableKey,
  optimizeAcDcUnlocked,
  optimizeDcDcUnlocked,
  selectOptimalSecDeviceId,
} from './autoOptimizer';
import { evaluateDesignAlerts } from './designAlerts';
import {
  autoSolveCapacitorBank,
  autoSolveHybridCapBank,
  buildCapacitorBomCsv,
  buildHybridCapPreset,
  computeCapacitorEngineeringAnalysis,
  expandHybridCapBankForSpice,
  extractCircuitCapacitors,
  extractCircuitInductors,
  getDefaultHybridCapBank,
  parseCapDimensionsMm,
  rankInductorCoreMaterials,
  rankTransformerCoresForDcDc,
  solveCapacitorBank,
  solveCustomInductorDesign,
  solveHybridCapBank,
} from './passiveDesignEngine';
import { createAiToolSession } from './aiToolRegistry';
import katex from 'katex';
import { buildDesignReportModel } from '../utils/designReportModel';
import { calcStringToTexLines } from '../utils/mathTexHelper';
import { buildAiDesignSnapshot } from './aiAgentEngine';
import { computeCoupledStagePatches, solveSystemCascade } from './systemCascadeEngine';
import {
  buildProjectFile,
  createHistory,
  normalizeImportedDcDcState,
  parseImportedProjectJson,
  pushHistoryState,
  redoHistory,
  undoHistory,
} from './projectStorage';
import { runTransientLoadStep } from './transientOdeSolver';
import { runMonteCarloAnalysis } from './monteCarloEngine';
import {
  findPlecsBlockOverlaps,
  generateAcDcLtspiceAsc,
  generateAcDcPlecsBundle,
  generateAcDcQspiceBundle,
  generateAcDcSpiceNetlist,
  generateCombinedSystemLtspiceAsc,
  generateCombinedSystemPlecsBundle,
  generateCombinedSystemQspiceBundle,
  generateCombinedSystemSpiceNetlist,
  generateControlFirmwareHeader,
  generateDcDcLtspiceAsc,
  generateDcDcPlecsBundle,
  generateDcDcQspiceBundle,
  generateDcDcSpiceNetlist,
} from './spiceNetlistExporter';
import {
  extractQspiceComponents,
  findQspiceComponentOverlaps,
  findQspiceOffGridSnapItems,
  findQspiceUnnamedWireNets,
  findQspiceWirePinCollisions,
} from './qspiceExporter';
import {
  clearAiProviderConfig,
  getDefaultAiProviderConfig,
  isGeminiThinkingLevelSupported,
  isOpenAiReasoningModel,
  normalizeAiProviderConfig,
  sanitizeApiKey,
  toServerAiConfig,
  validateAiProviderConfig,
} from './aiProviderConfig';

function makeUnlockedDcdcLocks(): Record<DcDcLockableKey, boolean> {
  const unlocked = { ...DCDC_DEFAULT_LOCKS };
  for (const k of Object.keys(unlocked) as DcDcLockableKey[]) {
    unlocked[k] = false;
  }
  // Keep user specs fixed as in real design session
  unlocked.Vin_nom_V = true;
  unlocked.Vin_min_V = true;
  unlocked.Vin_max_V = true;
  unlocked.Vout_V = true;
  unlocked.Pout_W = true;
  unlocked.fsw_kHz = true;
  unlocked.Tamb_C = true;
  unlocked.Tj_max_limit_C = true;
  return unlocked;
}

const UNLOCKED_INDUCTOR_LOCKS = {
  targetL_uH: false,
  coreId: false,
  materialId: false,
  turnsN: false,
  airGap_mm: false,
  wireAwg: false,
  parallelStrands: false,
  conductorForm: false,
};

const UNLOCKED_CAP_BANK_LOCKS = {
  targetC_uF: false,
  partId: false,
  seriesCount: false,
  parallelCount: false,
};

function solvePassiveRows(
  dcdcState: DcDcDesignState,
  dcdcRes: ReturnType<typeof solveDcDcDesign>,
  acdcState = ACDC_PRESETS[0].state,
  acdcRes = solveAcDcDesign(ACDC_PRESETS[0].state)
) {
  const dcdcIndReqs = extractCircuitInductors('dcdc', dcdcState, dcdcRes, acdcState, acdcRes);
  const dcdcInductorRows = dcdcIndReqs.map((req) => ({
    req,
    sol: solveCustomInductorDesign(req, {}, UNLOCKED_INDUCTOR_LOCKS),
  }));
  const dcdcCapReqs = extractCircuitCapacitors('dcdc', dcdcState, dcdcRes, acdcState, acdcRes);
  const dcdcCapRows = dcdcCapReqs.map((req) => ({
    req,
    sol: solveCapacitorBank(req, {}, UNLOCKED_CAP_BANK_LOCKS),
  }));
  const acdcIndReqs = extractCircuitInductors('acdc', dcdcState, dcdcRes, acdcState, acdcRes);
  const acdcInductorRows = acdcIndReqs.map((req) => ({
    req,
    sol: solveCustomInductorDesign(req, {}, UNLOCKED_INDUCTOR_LOCKS),
  }));
  const acdcCapReqs = extractCircuitCapacitors('acdc', dcdcState, dcdcRes, acdcState, acdcRes);
  const acdcCapRows = acdcCapReqs.map((req) => ({
    req,
    sol: solveCapacitorBank(req, {}, UNLOCKED_CAP_BANK_LOCKS),
  }));
  return { dcdcInductorRows, dcdcCapRows, acdcInductorRows, acdcCapRows };
}

test('Steinmetz iGSE: TDK PC95 PQ 50/50 at 100 kHz and Bpk = 73.2 mT yields Pv ~ 126 kW/m^3 and Pcore ~ 4.68 W', () => {
  const base: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    coreId: 'pq5050',
    materialId: 'PC95',
    fsw_kHz: 100,
    Np_turns: 30,
    Ns_turns: 5,
    turnsRatio_n: 6.0,
  };
  const res = solveDcDcDesign(base);
  assert.ok(
    res.Bpk_mT >= 68 && res.Bpk_mT <= 78,
    `Expected Bpk_mT near 73.2 mT, got ${res.Bpk_mT}`
  );
  // Verify exact Steinmetz scaling at 100 kHz / 73.2 mT for PC95 (k_si=2.78, alpha=1.54, beta=2.68)
  const pv_at_73_2mT_kW_m3 =
    (res.material.k_si * Math.pow(100_000, res.material.alpha) * Math.pow(0.0732, res.material.beta)) /
    1000;
  const pcore_at_73_2mT_W = pv_at_73_2mT_kW_m3 * 1000 * (res.core.Ve_mm3 * 1e-9);
  assert.ok(
    pv_at_73_2mT_kW_m3 >= 115 && pv_at_73_2mT_kW_m3 <= 140,
    `Expected PC95 Pv_se ~126 kW/m^3, got ${pv_at_73_2mT_kW_m3.toFixed(2)}`
  );
  assert.ok(
    pcore_at_73_2mT_W >= 4.2 && pcore_at_73_2mT_W <= 5.2,
    `Expected PC95 Pcore ~4.68 W on PQ50/50, got ${pcore_at_73_2mT_W.toFixed(2)}`
  );
  assert.ok(
    res.Pcore_se_W >= 3.5 && res.Pcore_se_W <= 7.0,
    `Expected solved Pcore_se_W on PQ50/50 ~4.68 W range, got ${res.Pcore_se_W.toFixed(2)}`
  );
});

test('Turns Ratio Sync: integer Np/Ns and turnsRatio_n stay 100% synchronized across edits & solver', () => {
  const fbBase: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    txType: 'full-bridge',
    Np_turns: 46,
    Ns_turns: 8,
  };
  const syncedFb = syncDcdcTurnsRatioState({ Np_turns: 46, Ns_turns: 8 }, fbBase, 'Np_turns');
  assert.equal(syncedFb.Np_turns, 46);
  assert.equal(syncedFb.Ns_turns, 8);
  assert.equal(syncedFb.turnsRatio_n, 5.75);

  const resFb = solveDcDcDesign(syncedFb);
  // Deff = 5.75 * 48 / 400 = 0.69
  assert.ok(Math.abs(resFb.Deff_nom - 0.69) < 0.005, `Expected Deff ~ 0.69, got ${resFb.Deff_nom}`);
  // Full-bridge Vsec_ideal_max = 430 / 5.75 = 74.78 V
  assert.ok(
    Math.abs(resFb.Vsec_ideal_max_V - 74.78) < 0.25,
    `Expected Full-Bridge Vsec_ideal_max ~ 74.78V, got ${resFb.Vsec_ideal_max_V}`
  );

  // Center-tapped Vsec_ideal_max = 2 * 430 / 5.75 = 149.57 V
  const resCt = solveDcDcDesign({ ...syncedFb, txType: 'center-tapped' });
  assert.ok(
    Math.abs(resCt.Vsec_ideal_max_V - 149.57) < 0.3,
    `Expected Center-Tapped Vsec_ideal_max ~ 149.57V, got ${resCt.Vsec_ideal_max_V}`
  );

  // Editing turnsRatio_n updates integer turns cleanly
  const ratioEdited = syncDcdcTurnsRatioState(
    { turnsRatio_n: 6.0 },
    { ...DCDC_PRESETS[0].state, turnsRatio_n: 6.0 },
    'turnsRatio_n'
  );
  assert.equal(
    Number((ratioEdited.Np_turns / ratioEdited.Ns_turns).toFixed(4)),
    ratioEdited.turnsRatio_n
  );
});

test('Analog Compensator RC Impedance Scaling: R2 in 10–220 kOhm, C1 <= 47 nF, C2 >= 15 pF with exact zero/pole preservation', () => {
  const state: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    controlType: '2p2z',
    fc_target_kHz: 10.0,
    pm_target_deg: 60,
  };
  const res = solveDcDcDesign(state);
  assert.ok(
    res.R2_kOhm >= 10 && res.R2_kOhm <= 220,
    `Expected practical R2_kOhm in [10, 220], got ${res.R2_kOhm}`
  );
  assert.ok(res.C1_nF <= 47, `Expected C0G-friendly C1_nF <= 47 nF, got ${res.C1_nF}`);
  assert.ok(res.C2_pF >= 15, `Expected noise-immune C2_pF >= 15 pF, got ${res.C2_pF}`);

  // Verify zero frequency fz1 = 1 / (2*pi*R2*C1) matches res.fz1_kHz within 1%
  const fz1_from_rc_kHz = 1 / (2 * Math.PI * (res.R2_kOhm * 1e3) * (res.C1_nF * 1e-9)) / 1e3;
  const relErr = Math.abs(fz1_from_rc_kHz - res.fz1_kHz) / res.fz1_kHz;
  assert.ok(
    relErr < 0.01,
    `Expected RC zero frequency ${fz1_from_rc_kHz.toFixed(3)} kHz to match fz1_kHz ${res.fz1_kHz.toFixed(3)} kHz`
  );
});

test('Auto-Optimizer (Unlocked): solves 400V->48V 3.3kW PSFB cleanly across 100kHz & 200kHz with 0 Danger, 0 Warning, 200V SR, and compact core', () => {
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);
  const unlocked = makeUnlockedDcdcLocks();

  for (const fsw_kHz of [100, 200]) {
    for (const txType of ['center-tapped', 'full-bridge'] as const) {
      const init: DcDcDesignState = {
        ...DCDC_PRESETS[0].state,
        fsw_kHz,
        txType,
        coreId: 'ee703332',
        materialId: '3C97',
        Np_turns: 46,
        Ns_turns: 8,
        turnsRatio_n: 5.75,
        secDeviceId: 'IPP041N15N5',
        slopeFactor_mc: 1.8,
        fc_target_kHz: 4.2,
      };
      const opt = optimizeDcDcUnlocked(init, init, 'fsw_kHz', unlocked);
      const res = solveDcDcDesign(opt.nextState);
      const alerts = evaluateDesignAlerts({
        dcdcState: opt.nextState,
        dcdcRes: res,
        acdcState,
        acdcRes,
      });

      const dcdcDangers = alerts.danger.filter((a) => a.domain === 'dcdc');
      const dcdcWarnings = alerts.warning.filter((a) => a.domain === 'dcdc');

      assert.equal(
        dcdcDangers.length,
        0,
        `Expected 0 DC-DC Danger alerts for ${fsw_kHz}kHz ${txType}, got: ${dcdcDangers
          .map((a) => `${a.id}: ${a.metric}`)
          .join('; ')}`
      );
      assert.equal(
        dcdcWarnings.length,
        0,
        `Expected 0 DC-DC Warning alerts for ${fsw_kHz}kHz ${txType}, got: ${dcdcWarnings
          .map((a) => `${a.id}: ${a.metric}`)
          .join('; ')}`
      );

      // Turns ratio synced
      assert.equal(
        Number((opt.nextState.Np_turns / opt.nextState.Ns_turns).toFixed(4)),
        opt.nextState.turnsRatio_n
      );
      // Core is no longer grossly underutilized
      assert.ok(
        res.saturationCheck.utilization_100C_pct >= 12,
        `Expected core flux utilization >= 12%, got ${res.saturationCheck.utilization_100C_pct}% on ${opt.nextState.coreId}`
      );
      // Subharmonic Qp healthy
      assert.ok(
        res.Qp_subharmonic <= 1.25 && res.slopeStable,
        `Expected Qp <= 1.25, got ${res.Qp_subharmonic}`
      );
      // Crossover frequency safely above f0
      assert.ok(
        opt.nextState.fc_target_kHz >= res.f0_lc_kHz * 1.6,
        `Expected fc (${opt.nextState.fc_target_kHz} kHz) >= 1.6*f0 (${(res.f0_lc_kHz * 1.6).toFixed(2)} kHz)`
      );
      // SR FET margin healthy (< 88% unclamped)
      const secUnclampedUtil = (res.Vsec_unclamped_pk_V / res.secDevice.Vds_max_V) * 100;
      assert.ok(
        secUnclampedUtil <= 88,
        `Expected SR unclamped voltage util <= 88%, got ${secUnclampedUtil.toFixed(1)}% (${res.secDevice.id})`
      );
    }
  }
});

test('Design Alerts & Report Model catch Rev 4 regressions accurately (oversized core, subharmonic risk, fc near f0, 150V SR margin, 2P2Z wording, HF MLCC note)', () => {
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);

  // Reproduce Rev 4 broken configuration
  const rev4Broken: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    fsw_kHz: 200,
    txType: 'full-bridge',
    controlType: 'pcmc',
    coreId: 'ee703332',
    materialId: '3C97',
    Np_turns: 46,
    Ns_turns: 8,
    turnsRatio_n: 5.75,
    secDeviceId: 'IPP041N15N5',
    nParallelSec: 2,
    Lo_uH: 4.5,
    Co_uF: 400,
    slopeFactor_mc: 1.8,
    fc_target_kHz: 4.2,
  };
  const resBroken = solveDcDcDesign(rev4Broken);
  const alertsBroken = evaluateDesignAlerts({
    dcdcState: rev4Broken,
    dcdcRes: resBroken,
    acdcState,
    acdcRes,
  });

  const ids = new Set(alertsBroken.all.map((a) => a.id));
  assert.ok(ids.has('dcdc-pcmc-slope'), 'Expected dcdc-pcmc-slope alert on mc=1.80, Deff=69%');
  assert.ok(ids.has('dcdc-sec-vds-warn'), 'Expected dcdc-sec-vds-warn on 150V SR with ~138V unclamped peak');
  assert.ok(ids.has('dcdc-core-oversized'), 'Expected dcdc-core-oversized on EE70/33/32 at low Bpk & high Pcu');
  assert.ok(ids.has('dcdc-ctrl-fc-near-f0') || ids.has('dcdc-ctrl-retune'), 'Expected crossover warning near LC f0');

  const oversizedAlert = alertsBroken.all.find((a) => a.id === 'dcdc-core-oversized');
  assert.ok(
    oversizedAlert?.fixes && oversizedAlert.fixes.length > 0,
    'Expected 1-click compact core fix on dcdc-core-oversized alert'
  );

  // Verify 2P2Z report wording is single-zero Type-II and marks PCMC Step D6.1 N/A
  const state2p2z: DcDcDesignState = {
    ...rev4Broken,
    controlType: '2p2z',
    fc_target_kHz: 10.0,
  };
  const res2p2z = solveDcDcDesign(state2p2z);
  const alerts2p2z = evaluateDesignAlerts({
    dcdcState: state2p2z,
    dcdcRes: res2p2z,
    acdcState,
    acdcRes,
  });
  const passiveRows = solvePassiveRows(state2p2z, res2p2z, acdcState, acdcRes);
  const report = buildDesignReportModel({
    scope: 'dcdc',
    dcdcState: state2p2z,
    dcdcRes: res2p2z,
    acdcState,
    acdcRes,
    ...passiveRows,
    scopedAlerts: alerts2p2z,
  });

  const ch5 = report.chapters.find((c) => c.id === 'ch-dcdc-passives');
  const ch6 = report.chapters.find((c) => c.id === 'ch-dcdc-ctrl');
  assert.ok(ch5 && ch6, 'Expected Chapters 5 and 6 in DC-DC report');
  const ch5Text = JSON.stringify(ch5);
  assert.ok(
    ch5Text.includes('MLCC') && ch5Text.includes('10 µF'),
    'Expected Chapter 5 to include parallel HF MLCC decoupling guidance for polymer/film Co'
  );
  const ch6Text = JSON.stringify(ch6);
  assert.ok(
    !ch6Text.includes('Places dual zeros'),
    'Type-II 2P2Z report must NOT claim dual zeros'
  );
  assert.ok(
    ch6Text.includes('N/A (2P2Z Mode)'),
    'Non-PCMC Step D6.1 verdict should read N/A (2P2Z Mode)'
  );
});

test('AI Provider Config validation, normalization, and server payload stripping', () => {
  const def = getDefaultAiProviderConfig('gemini');
  assert.equal(def.provider, 'gemini');
  assert.equal(validateAiProviderConfig(def), null);

  const openaiMissingKey = getDefaultAiProviderConfig('openai');
  assert.ok(validateAiProviderConfig(openaiMissingKey)?.includes('OpenAI requires'));

  const openaiValid = normalizeAiProviderConfig({
    provider: 'openai',
    apiKey: '  sk-test-123  ',
    model: ' gpt-4o ',
  });
  assert.equal(validateAiProviderConfig(openaiValid), null);
  assert.equal(toServerAiConfig(openaiValid).apiKey, 'sk-test-123');

  const claudeMissingKey = getDefaultAiProviderConfig('anthropic');
  assert.ok(validateAiProviderConfig(claudeMissingKey)?.includes('Anthropic Claude requires'));

  const compatValid = normalizeAiProviderConfig({
    provider: 'openai-compatible',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:14b',
    apiKey: '',
  });
  assert.equal(validateAiProviderConfig(compatValid), null);

  const cleared = clearAiProviderConfig();
  assert.equal(cleared.provider, 'gemini');
  assert.equal(cleared.apiKey, '');

  assert.equal(isOpenAiReasoningModel('o3-mini'), true);
  assert.equal(isOpenAiReasoningModel('gpt-5-mini'), true);
  assert.equal(isOpenAiReasoningModel('openai/o4-mini'), true);
  assert.equal(isOpenAiReasoningModel('gpt-4o'), false);
  assert.equal(isOpenAiReasoningModel('claude-sonnet-4-20250514'), false);
});

test('Low-line (Vin_min_V) PCMC subharmonic oscillation & 1-click slope fix restore stability across entire line range', () => {
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);

  // Set slopeFactor_mc so nominal 400V looks borderline stable, but low-line Vin_min=360V hits Qp_wc > 2.0
  const lowLineRisk: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    Vin_min_V: 350,
    Np_turns: 21,
    Ns_turns: 3,
    turnsRatio_n: 7.0,
    slopeFactor_mc: 1.55,
  };
  const resLowLine = solveDcDcDesign(lowLineRisk);
  assert.ok(
    resLowLine.Deff_max > resLowLine.Deff_nom,
    'Expected Deff_max at Vin_min to exceed nominal Deff_nom'
  );
  assert.ok(
    resLowLine.Qp_subharmonic_wc > 2.0,
    `Expected low-line Qp_subharmonic_wc > 2.0, got ${resLowLine.Qp_subharmonic_wc}`
  );

  const alerts = evaluateDesignAlerts({
    dcdcState: lowLineRisk,
    dcdcRes: resLowLine,
    acdcState,
    acdcRes,
  });
  const slopeAlert = alerts.danger.find((a) => a.id === 'dcdc-pcmc-slope');
  assert.ok(slopeAlert, 'Expected Danger dcdc-pcmc-slope alert when low-line Qp_wc > 2.0');
  const fix = slopeAlert?.fixes?.[0];
  assert.ok(fix?.dcdcPatch?.slopeFactor_mc, 'Expected 1-click slopeFactor_mc fix');

  const fixedState: DcDcDesignState = { ...lowLineRisk, ...fix!.dcdcPatch };
  const fixedRes = solveDcDcDesign(fixedState);
  assert.ok(
    fixedRes.slopeStable && fixedRes.slopeStable_wc && fixedRes.Qp_subharmonic_wc <= 1.25,
    `Expected fixed Qp_subharmonic_wc <= 1.25, got ${fixedRes.Qp_subharmonic_wc}`
  );
});

test('Low-line duty cycle saturation (D_loss & D_applied_max > 0.94) triggers dcdc-duty-saturation with 1-click fix', () => {
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);

  const satState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    Vin_min_V: 340,
    Np_turns: 22,
    Ns_turns: 3,
    turnsRatio_n: Number((22 / 3).toFixed(4)),
    Llk_uH: 6.5,
  };
  const satRes = solveDcDcDesign(satState);
  assert.ok(
    satRes.Dloss_max > 0 && satRes.D_applied_max > 0.94,
    `Expected D_applied_max > 0.94 with positive Dloss_max, got D_app=${satRes.D_applied_max}, Dloss=${satRes.Dloss_max}`
  );

  const alerts = evaluateDesignAlerts({
    dcdcState: satState,
    dcdcRes: satRes,
    acdcState,
    acdcRes,
  });
  const dutyAlert = alerts.all.find((a) => a.id === 'dcdc-duty-saturation');
  assert.ok(dutyAlert, 'Expected dcdc-duty-saturation alert when D_applied_max > 0.94');
  assert.ok(dutyAlert?.fixes?.[0]?.dcdcPatch?.Np_turns, 'Expected 1-click Np reduction fix');
});

test('Page 9 ch-audit catches chapter failures even if scopedAlerts is empty', () => {
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);
  const brokenState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    controlType: 'pcmc',
    slopeFactor_mc: 1.05,
    fc_target_kHz: 0.4,
  };
  const brokenRes = solveDcDcDesign(brokenState);
  const passiveRows = solvePassiveRows(brokenState, brokenRes, acdcState, acdcRes);

  const reportWithEmptyAlerts = buildDesignReportModel({
    scope: 'dcdc',
    dcdcState: brokenState,
    dcdcRes: brokenRes,
    acdcState,
    acdcRes,
    ...passiveRows,
    scopedAlerts: { danger: [], warning: [], all: [] },
  });

  const chCtrl = reportWithEmptyAlerts.chapters.find((c) => c.id === 'ch-dcdc-ctrl');
  const chAudit = reportWithEmptyAlerts.chapters.find((c) => c.id === 'ch-audit');
  assert.ok(chCtrl && chCtrl.status === 'fail', `Expected ch-dcdc-ctrl to fail, got ${chCtrl?.status}`);
  assert.ok(chAudit && chAudit.status === 'fail', `Expected ch-audit to aggregate chapter fail even with empty scopedAlerts, got ${chAudit?.status}`);
  assert.ok(
    JSON.stringify(chAudit.paramTables).includes('FAIL'),
    'Expected Page 9 Sign-Off Matrix to list chapter FAIL status'
  );
});

test('All built-in DCDC_PRESETS (0..3) and ACDC_PRESETS (0..4) solve with 0 Danger alerts and DCDC_PRESETS[0] has 0 Danger / 0 Warning', () => {
  const baseAcdc = ACDC_PRESETS[0].state;
  const baseAcdcRes = solveAcDcDesign(baseAcdc);
  const baseDcdc = DCDC_PRESETS[0].state;
  const baseDcdcRes = solveDcDcDesign(baseDcdc);

  const bootAlerts = evaluateDesignAlerts({
    dcdcState: baseDcdc,
    dcdcRes: baseDcdcRes,
    acdcState: baseAcdc,
    acdcRes: baseAcdcRes,
  });
  assert.equal(bootAlerts.danger.length, 0, `Expected 0 Danger on boot presets, got ${bootAlerts.danger.map((a) => a.id).join(', ')}`);
  assert.equal(bootAlerts.warning.length, 0, `Expected 0 Warning on boot presets, got ${bootAlerts.warning.map((a) => a.id).join(', ')}`);

  for (const preset of DCDC_PRESETS) {
    const res = solveDcDcDesign(preset.state);
    const al = evaluateDesignAlerts({
      dcdcState: preset.state,
      dcdcRes: res,
      acdcState: baseAcdc,
      acdcRes: baseAcdcRes,
    });
    assert.equal(
      al.danger.length,
      0,
      `Expected 0 Danger alerts on DC-DC preset "${preset.id}", got: ${al.danger.map((a) => a.id).join(', ')}`
    );
  }

  for (const preset of ACDC_PRESETS) {
    const res = solveAcDcDesign(preset.state);
    const al = evaluateDesignAlerts({
      dcdcState: baseDcdc,
      dcdcRes: baseDcdcRes,
      acdcState: preset.state,
      acdcRes: res,
    });
    assert.equal(
      al.danger.length,
      0,
      `Expected 0 Danger alerts on AC-DC preset "${preset.id}", got: ${al.danger.map((a) => a.id).join(', ')}`
    );
  }
});

test('Analog compensator C0G/NP0 RC bounds hold across pcmc, 2p2z, type-iii, and both 48V and 400V outputs', () => {
  for (const controlType of ['pcmc', '2p2z', 'type-iii'] as const) {
    for (const Vout_V of [48, 400]) {
      const state: DcDcDesignState = {
        ...DCDC_PRESETS[0].state,
        controlType,
        Vout_V,
        Np_turns: Vout_V === 400 ? 16 : 18,
        Ns_turns: Vout_V === 400 ? 20 : 3,
        turnsRatio_n: Vout_V === 400 ? 0.8 : 6.0,
        Lo_uH: Vout_V === 400 ? 140 : 4.5,
        Co_uF: Vout_V === 400 ? 220 : 440,
        ESR_Co_mOhm: Vout_V === 400 ? 120 : 7.5,
        fc_target_kHz: 7.5,
        pm_target_deg: 60,
      };
      const res = solveDcDcDesign(state);
      assert.ok(
        res.R1_kOhm >= 4.7,
        `[${controlType} ${Vout_V}V] Expected R1_kOhm >= 4.7, got ${res.R1_kOhm}`
      );
      assert.ok(
        res.R2_kOhm >= 10 && res.R2_kOhm <= 220,
        `[${controlType} ${Vout_V}V] Expected R2_kOhm in [10, 220], got ${res.R2_kOhm}`
      );
      assert.ok(
        res.C1_nF <= 47,
        `[${controlType} ${Vout_V}V] Expected C1_nF <= 47 nF (C0G-friendly), got ${res.C1_nF}`
      );
      assert.ok(
        res.C2_pF >= 15,
        `[${controlType} ${Vout_V}V] Expected C2_pF >= 15 pF, got ${res.C2_pF}`
      );
    }
  }
});

test('calcStringToTexLines produces 100% valid strict KaTeX across all DC-DC and AC-DC presets and report chapters', () => {
  const acdcDefault = ACDC_PRESETS[0].state;
  const acdcDefaultRes = solveAcDcDesign(acdcDefault);
  let checkedCount = 0;

  for (const preset of DCDC_PRESETS) {
    const dcdcRes = solveDcDcDesign(preset.state);
    const passiveRows = solvePassiveRows(preset.state, dcdcRes, acdcDefault, acdcDefaultRes);
    const alerts = evaluateDesignAlerts({
      dcdcState: preset.state,
      dcdcRes,
      acdcState: acdcDefault,
      acdcRes: acdcDefaultRes,
    });
    const report = buildDesignReportModel({
      scope: 'dcdc',
      dcdcState: preset.state,
      dcdcRes,
      acdcState: acdcDefault,
      acdcRes: acdcDefaultRes,
      ...passiveRows,
      scopedAlerts: alerts,
    });

    for (const ch of report.chapters) {
      for (const st of ch.steps) {
        // Check step governing equation st.tex
        assert.doesNotThrow(() => {
          katex.renderToString(st.tex, { displayMode: true, throwOnError: true, strict: false });
        }, `Failed st.tex on ${preset.id} Step ${st.step}: ${st.tex}`);
        checkedCount++;

        for (const field of [st.given, st.substitution, st.result]) {
          const lines = calcStringToTexLines(field);
          assert.ok(lines.length > 0, `Expected non-empty KaTeX lines for Step ${st.step}`);
          for (const tex of lines) {
            assert.doesNotThrow(() => {
              katex.renderToString(tex, { displayMode: true, throwOnError: true, strict: false });
            }, `Failed calcStringToTexLines on ${preset.id} Step ${st.step}: ${tex}`);
            checkedCount++;
          }
        }
      }
    }
  }

  for (const preset of ACDC_PRESETS) {
    const acdcRes = solveAcDcDesign(preset.state);
    const dcdcDefault = DCDC_PRESETS[0].state;
    const dcdcDefaultRes = solveDcDcDesign(dcdcDefault);
    const passiveRows = solvePassiveRows(dcdcDefault, dcdcDefaultRes, preset.state, acdcRes);
    const alerts = evaluateDesignAlerts({
      dcdcState: dcdcDefault,
      dcdcRes: dcdcDefaultRes,
      acdcState: preset.state,
      acdcRes,
    });
    const report = buildDesignReportModel({
      scope: 'acdc',
      dcdcState: dcdcDefault,
      dcdcRes: dcdcDefaultRes,
      acdcState: preset.state,
      acdcRes,
      ...passiveRows,
      scopedAlerts: alerts,
    });

    for (const ch of report.chapters) {
      for (const st of ch.steps) {
        assert.doesNotThrow(() => {
          katex.renderToString(st.tex, { displayMode: true, throwOnError: true, strict: false });
        }, `Failed st.tex on ${preset.id} Step ${st.step}: ${st.tex}`);
        checkedCount++;
        for (const field of [st.given, st.substitution, st.result]) {
          const lines = calcStringToTexLines(field);
          assert.ok(lines.length > 0);
          for (const tex of lines) {
            assert.doesNotThrow(() => {
              katex.renderToString(tex, { displayMode: true, throwOnError: true, strict: false });
            }, `Failed calcStringToTexLines on ${preset.id} Step ${st.step}: ${tex}`);
            checkedCount++;
          }
        }
      }
    }
  }

  assert.ok(checkedCount > 400, `Expected >400 validated KaTeX expressions, got ${checkedCount}`);
});

test('Gemini API key sanitization and thinkingLevel gating helpers work cleanly', () => {
  assert.equal(sanitizeApiKey('  "AIzaSyTestKey123"  '), 'AIzaSyTestKey123');
  assert.equal(sanitizeApiKey("  'sk-test-key' "), 'sk-test-key');

  const norm = normalizeAiProviderConfig({
    provider: 'gemini',
    apiKey: ' "AIzaSyCustomUserKey" ',
    model: ' gemini-2.5-flash ',
  });
  assert.equal(norm.apiKey, 'AIzaSyCustomUserKey');
  assert.equal(norm.model, 'gemini-2.5-flash');

  assert.equal(isGeminiThinkingLevelSupported('gemini-4-hydrogen'), true);
  assert.equal(isGeminiThinkingLevelSupported('gemini-3.8-flash'), true);
  assert.equal(isGeminiThinkingLevelSupported('gemini-2.5-flash'), false);
  assert.equal(isGeminiThinkingLevelSupported('gemini-2.5-pro'), false);

  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);
  const dcdcState = DCDC_PRESETS[0].state;
  const dcdcRes = solveDcDcDesign(dcdcState);
  const designAlerts = evaluateDesignAlerts({ dcdcState, dcdcRes, acdcState, acdcRes });
  const fullSnap = buildAiDesignSnapshot({
    dcdcState,
    dcdcRes,
    acdcState,
    acdcRes,
    inductorConfigs: {},
    capacitorConfigs: {},
    designAlerts,
  });
  const chatSnap = buildAiDesignSnapshot(
    {
      dcdcState,
      dcdcRes,
      acdcState,
      acdcRes,
      inductorConfigs: {},
      capacitorConfigs: {},
      designAlerts,
    },
    { compactForChat: true }
  );
  const fullBytes = JSON.stringify(fullSnap).length;
  const chatBytes = JSON.stringify(chatSnap).length;
  assert.ok(chatBytes < fullBytes * 0.5, `Expected compact chat snapshot (${chatBytes}B) < 50% of full (${fullBytes}B)`);
  assert.ok(Array.isArray((chatSnap.catalogs as { transformerCoreIds?: string[] }).transformerCoreIds));
});

test('2-Stage System Cascade Coupling computes accurate cascaded efficiency, bus link, and power balance', () => {
  const acdcState = { ...ACDC_PRESETS[0].state, Vdc_bus_V: 400, Pout_W: 2500 };
  const acdcRes = solveAcDcDesign(acdcState);
  const dcdcState = { ...DCDC_PRESETS[0].state, Vin_nom_V: 380, Pout_W: 3300 };
  const dcdcRes = solveDcDcDesign(dcdcState);

  const cascade = solveSystemCascade(acdcState, acdcRes, dcdcState, dcdcRes);
  const expectedEta = (acdcRes.efficiency_pct / 100) * (dcdcRes.efficiency_pct / 100) * 100;
  assert.ok(Math.abs(cascade.eta_system_pct - expectedEta) < 0.05);
  assert.ok(cascade.Pin_ac_system_W > dcdcState.Pout_W);
  assert.ok(Math.abs(cascade.Ploss_system_W - (acdcRes.Ptotal_loss_W + dcdcRes.Ptotal_loss_W)) < 0.3);

  const patches = computeCoupledStagePatches({
    acdcState,
    acdcRes,
    dcdcState,
    dcdcRes,
    linkConfig: { linkBusVoltage: true, linkLoadPower: true },
  });
  assert.equal(patches.dcdcPatch?.Vin_nom_V, 400);
  assert.ok(patches.acdcPatch?.Pout_W && patches.acdcPatch.Pout_W > dcdcState.Pout_W);
});

test('Project Storage validates v2/v1 JSON imports and Undo/Redo history stack', () => {
  const fallback = {
    dcdcState: DCDC_PRESETS[0].state,
    acdcState: ACDC_PRESETS[0].state,
    inductorConfigs: {},
    capacitorConfigs: {},
    systemLink: { linkBusVoltage: false, linkLoadPower: false },
  };
  const fileV2 = buildProjectFile('Lab Rev 5', fallback);
  const parsedV2 = parseImportedProjectJson(JSON.stringify(fileV2), fallback);
  assert.equal(parsedV2.ok, true);
  if (parsedV2.ok) {
    assert.equal(parsedV2.project.name, 'Lab Rev 5');
    assert.equal(parsedV2.project.schemaVersion, 2);
  }

  const v1Export = JSON.stringify({
    domain: 'dc-dc-isolated',
    state: { ...DCDC_PRESETS[0].state, Pout_W: 4200, presetName: '4.2kW Custom' },
  });
  const parsedV1 = parseImportedProjectJson(v1Export, fallback);
  assert.equal(parsedV1.ok, true);
  if (parsedV1.ok) {
    assert.equal(parsedV1.project.dcdcState.Pout_W, 4200);
  }

  const bad = parseImportedProjectJson('{invalid', fallback);
  assert.equal(bad.ok, false);

  let hist = createHistory(1);
  hist = pushHistoryState(hist, 2);
  hist = pushHistoryState(hist, 3);
  assert.equal(hist.present, 3);
  hist = undoHistory(hist);
  assert.equal(hist.present, 2);
  hist = redoHistory(hist);
  assert.equal(hist.present, 3);
});

test('Multi-channel evalFullWaveforms produces realistic PSFB and LLC tank signals', () => {
  const psfbRes = solveDcDcDesign(DCDC_PRESETS[0].state);
  assert.ok(psfbRes.waveforms.length >= 100);
  const psfbPt = psfbRes.evaluators.evalFullWaveforms(2.5);
  assert.ok(Number.isFinite(psfbPt.v_pri_V));
  assert.ok(Number.isFinite(psfbPt.i_lm_A));
  assert.ok(Number.isFinite(psfbPt.v_cr_V));

  const llcPreset = DCDC_PRESETS.find((p) => p.state.topology.startsWith('llc')) ?? DCDC_PRESETS[1];
  const llcRes = solveDcDcDesign(llcPreset.state);
  const llcPt = llcRes.evaluators.evalFullWaveforms(1.5);
  assert.ok(Number.isFinite(llcPt.i_pri_A));
  assert.ok(Number.isFinite(llcPt.v_cr_V));
});

test('RK4 Transient ODE Solver & Monte Carlo Tolerance Engine compute bounded physical outputs', () => {
  const state = DCDC_PRESETS[0].state;
  const res = solveDcDcDesign(state);
  const tran = runTransientLoadStep(state, res, {
    scenario: 'load-step',
    initialLoad_pct: 20,
    finalLoad_pct: 90,
    totalTime_us: 800,
  });
  assert.ok(tran.points.length > 50);
  assert.ok(tran.maxDeviation_pct < 15, `Expected bounded transient deviation, got ${tran.maxDeviation_pct}%`);
  assert.ok(Math.abs(tran.steadyStateError_mV) < 1500);

  const mc = runMonteCarloAnalysis(state, { numTrials: 60, seed: 42 });
  assert.equal(mc.numTrials, 60);
  assert.ok(mc.yield_pct >= 0 && mc.yield_pct <= 100);
  assert.ok(mc.stats.efficiency_pct.mean > 85);
  assert.ok(mc.sensitivities.length >= 4);
});

test('SPICE .cir Netlist & Embedded C Header Exporters emit valid netlists and Tustin coefficients', () => {
  const dcdcState = DCDC_PRESETS[0].state;
  const dcdcRes = solveDcDcDesign(dcdcState);
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);

  const dcdcCir = generateDcDcSpiceNetlist(dcdcState, dcdcRes);
  assert.ok(dcdcCir.includes('.tran'));
  assert.ok(dcdcCir.includes('K_TX L_PRI L_SEC1'));
  assert.ok(dcdcCir.includes('.SUBCKT '));
  assert.ok(!dcdcCir.includes('SW_PRI'));
  assert.ok(dcdcCir.endsWith('.end'));

  const acdcCir = generateAcDcSpiceNetlist(acdcState, acdcRes);
  assert.ok(acdcCir.includes('L_PFC1'));
  assert.ok(acdcCir.endsWith('.end'));

  const header = generateControlFirmwareHeader(dcdcState, dcdcRes, acdcState, acdcRes);
  assert.ok(header.includes('#define DCDC_CTRL_B0'));
  assert.ok(header.includes('#define ACDC_I_B0'));
  assert.ok(header.includes('#endif /* POWERSTAGE_CONTROL_CFG_H */'));
});

test('Dowell Litz proximity factor scales physically with interleaving and AWG strand gauge', () => {
  const base = DCDC_PRESETS[0].state;
  const rNone = solveDcDcDesign({ ...base, fsw_kHz: 200, interleaving: 'none', litzStrandAWG: 38 });
  const rSplit = solveDcDcDesign({ ...base, fsw_kHz: 200, interleaving: 'split-pri', litzStrandAWG: 38 });
  const rFull = solveDcDcDesign({ ...base, fsw_kHz: 200, interleaving: 'full-interleaved', litzStrandAWG: 38 });
  const rAwg40 = solveDcDcDesign({ ...base, fsw_kHz: 200, interleaving: 'split-pri', litzStrandAWG: 40 });

  assert.ok(rNone.Fr_dowell_pri > 1.05, `Expected measurable Dowell Fr at 200kHz, got ${rNone.Fr_dowell_pri}`);
  assert.ok(rNone.Fr_dowell_pri > rSplit.Fr_dowell_pri, 'Expected non-interleaved Fr > split-pri Fr');
  assert.ok(rSplit.Fr_dowell_pri > rFull.Fr_dowell_pri, 'Expected split-pri Fr > full-interleaved Fr');
  assert.ok(rSplit.Fr_dowell_pri > rAwg40.Fr_dowell_pri, 'Expected AWG38 Fr > finer AWG40 Fr');
});

test('Dead-time-bounded ZVS & LLC low-line gain alerts synthesize safe 1-click fixes', () => {
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);

  // 1. PSFB with overly short dead-time triggers zvsDeadTimeInsufficient
  const shortDtState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    Llk_uH: 8.0,
    deadTime_ns: 12,
  };
  const shortDtRes = solveDcDcDesign(shortDtState);
  assert.equal(shortDtRes.zvsDeadTimeInsufficient, true);
  assert.equal(shortDtRes.zvsAchieved, false);
  assert.ok(shortDtRes.Vds_res_lag_V > 5);

  const shortDtAlerts = evaluateDesignAlerts({
    dcdcState: shortDtState,
    dcdcRes: shortDtRes,
    acdcState,
    acdcRes,
  });
  const zvsAlert = shortDtAlerts.all.find((a) => a.id === 'dcdc-zvs-incomplete');
  assert.ok(zvsAlert && zvsAlert.fixes && zvsAlert.fixes.length > 0);
  const zvsFixed = solveDcDcDesign({ ...shortDtState, ...zvsAlert.fixes[0].dcdcPatch });
  assert.equal(zvsFixed.zvsAchieved, true);

  // 2. LLC with excessive Lm and low Vin_min fails low-line gain and gets cured without corrupting Lr
  const llcBase = DCDC_PRESETS[3].state;
  const llcLowGainState: DcDcDesignState = {
    ...llcBase,
    Vin_min_V: 300,
    Lm_uH: 380,
  };
  const llcLowGainRes = solveDcDcDesign(llcLowGainState);
  assert.equal(llcLowGainRes.llcRegulatesMinLine, false);
  const llcAlerts = evaluateDesignAlerts({
    dcdcState: llcLowGainState,
    dcdcRes: llcLowGainRes,
    acdcState,
    acdcRes,
  });
  const gainAlert = llcAlerts.all.find((a) => a.id === 'dcdc-llc-gain-deficit');
  assert.ok(gainAlert && gainAlert.fixes && gainAlert.fixes.length > 0);
  const gainFixed = solveDcDcDesign({ ...llcLowGainState, ...gainAlert.fixes[0].dcdcPatch });
  assert.equal(gainFixed.llcRegulatesMinLine, true);
});

test('evalFullWaveforms numerical RMS & DC averages match analytical solver currents', () => {
  for (const preset of DCDC_PRESETS) {
    const res = solveDcDcDesign(preset.state);
    const N = 2000;
    const T_us = 1000 / preset.state.fsw_kHz;
    let sumIlo = 0;
    let sumIpri2 = 0;
    let imPkWf = 0;
    for (let i = 0; i < N; i++) {
      const pt = res.evaluators.evalFullWaveforms(((i + 0.5) / N) * T_us);
      sumIlo += pt.i_lo_A;
      sumIpri2 += pt.i_pri_A * pt.i_pri_A;
      imPkWf = Math.max(imPkWf, Math.abs(pt.i_lm_A ?? 0));
    }
    const meanIlo = sumIlo / N;
    const rmsIpriWf = Math.sqrt(sumIpri2 / N);
    const iloErrPct = (Math.abs(meanIlo - res.Iout_phase_A) / res.Iout_phase_A) * 100;
    const imErrPct = (Math.abs(imPkWf - res.Im_pk_A) / Math.max(0.1, res.Im_pk_A)) * 100;
    assert.ok(iloErrPct < 2.5, `[${preset.id}] Expected mean(i_lo) ≈ Iout_phase within 2.5%, got ${iloErrPct.toFixed(2)}%`);
    assert.ok(imErrPct < 2.5, `[${preset.id}] Expected max(|i_lm|) ≈ Im_pk within 2.5%, got ${imErrPct.toFixed(2)}%`);
    assert.ok(rmsIpriWf > 0.5 && Number.isFinite(rmsIpriWf));
  }
});

test('Auto-Optimizer solves unlocked LLC across low-line 330V with 0 Danger alerts & standard parts', () => {
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);
  const unlocked = makeUnlockedDcdcLocks();
  const llcInit: DcDcDesignState = {
    ...DCDC_PRESETS[3].state,
    Vin_min_V: 330,
    Lm_uH: 320,
    deadTime_ns: 60,
  };
  const opt = optimizeDcDcUnlocked(llcInit, llcInit, 'Vin_min_V', unlocked);
  const res = solveDcDcDesign(opt.nextState);
  assert.equal(res.llcRegulatesMinLine, true);
  assert.equal(res.zvsAchieved, true);
  const alerts = evaluateDesignAlerts({
    dcdcState: opt.nextState,
    dcdcRes: res,
    acdcState,
    acdcRes,
  });
  const dcdcDangers = alerts.danger.filter((a) => a.domain === 'dcdc');
  assert.equal(
    dcdcDangers.length,
    0,
    `Expected 0 DC-DC Danger alerts on optimized LLC, got: ${dcdcDangers.map((a) => a.id).join(', ')}`
  );
  assert.ok([5, 8, 10, 12, 15, 20, 25, 30, 33, 40, 50, 68, 75, 100].includes(opt.nextState.Rsense_mOhm));
});

test('Ridley PCMC + Type II (Op-Amp & OTA gm) synthesizes exact plant damping, BOM & SPICE/C exports', () => {
  const base = DCDC_PRESETS[0].state;
  const pcmcOta = solveDcDcDesign({
    ...base,
    controlType: 'pcmc',
    type2Architecture: 'ota',
    ota_gm_mS: 1.2,
    slopeFactor_mc: 1.65,
    fc_target_kHz: 12,
    pm_target_deg: 60,
  });

  assert.equal(pcmcOta.isTwoZeroComp, false);
  assert.equal(pcmcOta.type2Architecture, 'ota');
  assert.ok(pcmcOta.plant_fp1_Hz > 50, 'Ridley PCMC current-loop damping pole fp1 should be positive');
  assert.ok(pcmcOta.pm_actual_deg >= 50 && pcmcOta.pm_actual_deg <= 80, `Expected healthy PM, got ${pcmcOta.pm_actual_deg}`);
  assert.ok(pcmcOta.R2_ota_kOhm >= 1 && pcmcOta.R2_ota_kOhm <= 470);
  assert.ok(pcmcOta.C1_ota_e24_nF > 0 && pcmcOta.C2_ota_e24_pF > 0);
  assert.ok(pcmcOta.fz1_kHz < pcmcOta.fc_actual_kHz && pcmcOta.fp1_kHz > pcmcOta.fc_actual_kHz);

  const spice = generateDcDcSpiceNetlist(pcmcOta.state, pcmcOta);
  assert.ok(spice.includes('B_OTA') && spice.includes('R_OTA_G') && spice.includes('R_OTA_Z') && spice.includes('PCMC Artificial Slope Ramp'));

  const acdcRes = solveAcDcDesign(ACDC_PRESETS[0].state);
  const fw = generateControlFirmwareHeader(pcmcOta.state, pcmcOta, ACDC_PRESETS[0].state, acdcRes);
  assert.ok(fw.includes('DCDC_TYPE2_IS_OTA           (1)'));
  assert.ok(fw.includes('DCDC_PCMC_QP_WC'));
});

test('Inductor Pareto Core×Material Ranker, Gap Fringing Loss & Transformer Core Ranker work accurately', () => {
  const dcdcState = DCDC_PRESETS[0].state;
  const dcdcRes = solveDcDcDesign(dcdcState);
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);

  const indReqs = extractCircuitInductors('dcdc', dcdcState, dcdcRes, acdcState, acdcRes);
  const shimReq = indReqs.find((r) => r.id === 'dcdc-res-shim')!;
  const rankedMinLoss = rankInductorCoreMaterials(shimReq, 'min-loss', 'all');
  assert.ok(rankedMinLoss.length > 0);
  assert.ok(rankedMinLoss[0].passesAll, 'Top-ranked AC shim inductor should pass all thermal/sat/fill limits');
  assert.ok(rankedMinLoss[0].sol.P_gap_fringing_W >= 0);

  const outChokeReq = indReqs.find((r) => r.id === 'dcdc-out-choke')!;
  const rankedCompact = rankInductorCoreMaterials(outChokeReq, 'compact', 'toroid');
  assert.ok(rankedCompact.length > 0 && rankedCompact.every((r) => r.core.shape === 'toroid'));

  const txRanked = rankTransformerCoresForDcDc(dcdcState);
  assert.ok(txRanked.length >= 4);
  assert.ok(txRanked.some((r) => r.passesAll));
});

test('AI Tool Registry session executes multi-step solver tools & commits verified edits', () => {
  const session = createAiToolSession({
    dcdcState: DCDC_PRESETS[0].state,
    acdcState: ACDC_PRESETS[0].state,
  });

  const summary = session.executeTool('get_design_summary', { stage: 'all' });
  assert.ok(summary.dcdc && summary.acdc);

  const simRes = session.executeTool('simulate_dcdc_patch', {
    patch: {
      controlType: 'pcmc',
      type2Architecture: 'ota',
      ota_gm_mS: 1.5,
      slopeFactor_mc: 1.75,
      fc_target_kHz: 10,
      pm_target_deg: 60,
    },
    commit: true,
  });
  assert.equal(simRes.committed, true);
  assert.equal((simRes.control as Record<string, unknown>).type2Architecture, 'ota');

  const indRes = session.executeTool('design_and_rank_inductor', {
    inductorId: 'dcdc-out-choke',
    goal: 'min-loss',
    commit: true,
  });
  assert.equal(indRes.committed, true);

  const tranRes = session.executeTool('run_transient_step_check', { scenario: 'load-step' });
  assert.ok(Number(tranRes.maxDeviation_pct) < 15);

  const catalog = session.executeTool('search_parts_catalog', { category: 'semiconductors', query: 'SiC' });
  assert.ok(Array.isArray(catalog.items) && catalog.items.length > 0);

  const diff = session.getCommittedDiff();
  assert.equal(diff.hasChanges, true);
  assert.equal(session.getWorkingState().dcdcState.controlType, 'pcmc');
  assert.equal(diff.dcdcPatch.type2Architecture, 'ota');
  assert.equal(diff.dcdcPatch.ota_gm_mS, 1.5);
  assert.ok(diff.inductorConfigsPatch['dcdc-out-choke']);
  assert.equal(session.getTrace().length, 5);
});

test('LTspice .asc schematic exporter produces grid-aligned, orthogonal, well-organized diagrams across DC-DC & AC-DC variants', () => {
  const verifyAsc = (ascText: string, label: string) => {
    assert.ok(!ascText.includes('NaN') && !ascText.includes('undefined'), `[${label}] Contains NaN/undefined`);
    const lines = ascText.trim().split('\n');
    assert.equal(lines[0], 'Version 4', `[${label}] Missing Version 4 header`);
    assert.ok(lines[1].startsWith('SHEET 1 '), `[${label}] Missing SHEET 1 line`);

    const wireLines = lines.filter((l) => l.startsWith('WIRE '));
    assert.ok(wireLines.length >= 15, `[${label}] Expected wired connections, got ${wireLines.length}`);
    for (const w of wireLines) {
      const [, x1s, y1s, x2s, y2s] = w.split(/\s+/);
      const [x1, y1, x2, y2] = [Number(x1s), Number(y1s), Number(x2s), Number(y2s)];
      assert.ok(
        x1 === x2 || y1 === y2,
        `[${label}] Non-orthogonal wire found: ${w}`
      );
      assert.ok(
        x1 % 16 === 0 && y1 % 16 === 0 && x2 % 16 === 0 && y2 % 16 === 0,
        `[${label}] Wire not aligned to 16px LTspice grid: ${w}`
      );
    }

    const symLines = lines.filter((l) => l.startsWith('SYMBOL '));
    assert.ok(symLines.length >= 8, `[${label}] Expected symbols`);
    for (const s of symLines) {
      const parts = s.split(/\s+/);
      const sx = Number(parts[2]);
      const sy = Number(parts[3]);
      assert.ok(sx % 16 === 0 && sy % 16 === 0, `[${label}] Symbol off 16px grid: ${s}`);
    }

    assert.ok(lines.some((l) => l.startsWith('FLAG ') && l.endsWith(' 0')), `[${label}] Missing GND flag 0`);
    assert.ok(lines.some((l) => l.includes('!.tran ')), `[${label}] Missing .tran directive`);
    assert.ok(lines.some((l) => l.includes('!.ic ')), `[${label}] Missing .ic directive`);
    assert.ok(lines.some((l) => l.includes('!.options reltol=1m')), `[${label}] Missing .options reltol=1m`);
    assert.ok(lines.some((l) => l.startsWith('TEXT ') && l.includes('\\n.SUBCKT ') && l.includes('\\n.ENDS ')), `[${label}] Expected atomic multi-line .SUBCKT directive`);
    // Verify pure 7-bit printable ASCII so LTspice Windows-1252 parser never renders mojibake
    assert.ok(/^[\x0A\x0D\x20-\x7E]+$/.test(ascText), `[${label}] Non-ASCII characters found in .asc`);
  };

  // Test DC-DC PSFB (CT + Op-Amp), PSFB (Full-Bridge + OTA), PSFB (Current-Doubler), and LLC-HB
  for (const variant of [
    { ...DCDC_PRESETS[0].state, txType: 'center-tapped' as const, type2Architecture: 'opamp' as const },
    { ...DCDC_PRESETS[0].state, txType: 'full-bridge' as const, type2Architecture: 'ota' as const },
    { ...DCDC_PRESETS[0].state, txType: 'current-doubler' as const, type2Architecture: 'ota' as const },
    { ...DCDC_PRESETS[3].state, topology: 'llc-hb' as const },
  ]) {
    const res = solveDcDcDesign(variant);
    const asc = generateDcDcLtspiceAsc(variant, res);
    verifyAsc(asc, `${variant.topology}-${variant.txType}-${variant.type2Architecture ?? 'default'}`);
    assert.ok(asc.includes('K_TX L_PRI L_SEC1'));
    assert.ok(asc.includes('SYMBOL nmos '));
    // Verify L_PRI uses M0 (labels left) and L_SEC1 uses R0 (labels right) so transformer labels never collide
    const priLine = asc.split('\n').find((l) => l.startsWith('SYMBOL ind2 ') && asc.split('\n')[asc.split('\n').indexOf(l) + 1]?.includes('L_PRI'));
    assert.ok(priLine?.endsWith(' M0'), 'Expected L_PRI to use M0 mirror so labels face away from core');
  }

  // Test AC-DC PFC (2-Phase Interleaved & 1-Phase)
  for (const preset of [ACDC_PRESETS[0].state, ACDC_PRESETS[1].state]) {
    const res = solveAcDcDesign(preset);
    const asc = generateAcDcLtspiceAsc(preset, res);
    verifyAsc(asc, preset.topology);
    assert.ok(asc.includes('SYMBOL nmos '));
  }
});

test('QSPICE ZIP bundle exports valid .zip with runnable .qsch, _cblock.qsch, .qsym, .lib, binary .qraw, .cir, and DMC-compatible .cpp files', () => {
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);
  const dcBundle = generateDcDcQspiceBundle(dcState, dcRes);

  // Primary .qsch is 100% native SPICE (no uncompiled DLL blocker) & spaciously laid out
  assert.ok(dcBundle.qschContent.startsWith('«schematic'));
  assert.ok(dcBundle.qschContent.includes('«wire '));
  assert.ok(dcBundle.qschContent.includes('«component '));
  assert.ok(!dcBundle.qschContent.includes('«type: Ø(.DLL)»'));
  assert.ok(dcBundle.qschContent.includes('«type: X»'));
  assert.ok(dcBundle.qschContent.includes(`PULSE(0 ${dcState.Vgs_drive_V}`));
  assert.ok(dcBundle.qschContent.includes('.lib voltcraft_models.lib'));
  assert.ok(!dcBundle.qschContent.includes('«library file: voltcraft_models.lib»'));
  // C-Block variant carries properly formatted Ø(.DLL) symbol
  assert.ok(dcBundle.cblockQschContent.startsWith('«schematic'));
  assert.ok(dcBundle.cblockQschContent.includes('«type: Ø(.DLL)»'));
  assert.ok(!dcBundle.cblockQschContent.includes(`«library file: ${dcBundle.baseName}_ctrl.dll»`));

  // Manufacturer library uses universal SPICE3/QSPICE/LTspice MOSFET + diode subcircuits (no proprietary VDMOS / uramp)
  assert.ok(dcBundle.libContent.includes(`.SUBCKT ${dcRes.priDevice.id.toUpperCase()}`));
  assert.ok(!dcBundle.libContent.includes('VDMOS('));
  assert.ok(!dcBundle.libContent.includes('uramp('));
  assert.ok(dcBundle.qsymFiles.length >= 2);
  assert.ok(
    dcBundle.qsymFiles.every((f) => f.path.endsWith('.qsym') && f.content.startsWith('«symbol'))
  );

  // QSPICE64 binary .qraw verification: Flags: real + Command: QSPICE64 + exact <f8 byte length
  assert.ok(
    dcBundle.qrawContent.includes('Plotname: Transient Analysis') &&
      dcBundle.qrawContent.includes('Flags: real') &&
      dcBundle.qrawContent.includes('0\tTime\ttime') &&
      dcBundle.qrawContent.includes('Command: QSPICE64') &&
      dcBundle.qrawContent.includes('Binary:')
  );
  const dcPtsMatch = dcBundle.qrawContent.match(/No\. Points:\s*(\d+)/);
  const dcVarsMatch = dcBundle.qrawContent.match(/No\. Variables:\s*(\d+)/);
  assert.ok(dcPtsMatch && dcVarsMatch);
  const dcExpectedPayload = Number(dcPtsMatch[1]) * Number(dcVarsMatch[1]) * 8;
  const dcHeaderLen = Buffer.byteLength(dcBundle.qrawContent, 'latin1');
  assert.equal(dcBundle.qrawBytes.length, dcHeaderLen + dcExpectedPayload);

  assert.ok(dcBundle.cirContent.includes('.tran ') && dcBundle.cirContent.includes('.end'));
  assert.ok(
    dcBundle.cppContent.includes('__declspec(dllexport)') &&
      dcBundle.cppContent.includes('union uData') &&
      dcBundle.cppContent.includes('DllMain') &&
      dcBundle.cppContent.includes('calloc(') &&
      !dcBundle.cppContent.includes('constexpr')
  );
  assert.equal(dcBundle.zipBytes[0], 0x50); // 'P'
  assert.equal(dcBundle.zipBytes[1], 0x4b); // 'K'
  assert.equal(dcBundle.zipBytes[2], 0x03);
  assert.equal(dcBundle.zipBytes[3], 0x04);

  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);
  const acBundle = generateAcDcQspiceBundle(acState, acRes);
  assert.ok(acBundle.qschContent.startsWith('«schematic'));
  assert.ok(!acBundle.qschContent.includes('«type: Ø(.DLL)»'));
  assert.ok(acBundle.cblockQschContent.includes('«type: Ø(.DLL)»'));
  assert.ok(acBundle.qschContent.includes('Q_LF_HI') && acBundle.qschContent.includes('Q_PFC1_HS'));
  assert.ok(acBundle.libContent.includes('IPT60R022S7_LF'));
  const acBoostPreset = ACDC_PRESETS.find((p) => p.state.topology === '2ph-interleaved-boost')!;
  const acBoostBundle = generateAcDcQspiceBundle(acBoostPreset.state, solveAcDcDesign(acBoostPreset.state));
  assert.ok(acBoostBundle.qschContent.includes('GBJ2510_DIODE'));
  assert.ok(acBoostBundle.libContent.includes('GBJ2510_DIODE'));
  assert.ok(acBundle.qsymFiles.some((f) => f.path.endsWith('.qsym')));
  assert.ok(acBundle.qrawContent.includes('V(v_dc)') && acBundle.qrawContent.includes('I(L_DM)'));
  assert.ok(acBundle.qrawContent.includes('Flags: real') && acBundle.qrawContent.includes('Binary:'));
  assert.ok(acBundle.cppContent.includes('struct sVOLTCRAFT_') && acBundle.cppContent.includes('DllMain'));
  assert.equal(acBundle.zipBytes[0], 0x50);
  assert.equal(acBundle.zipBytes[1], 0x4b);
});

test('Manufacturer SPICE .SUBCKT library covers all 22 catalog devices and binds cleanly in LTspice .asc, .cir, and QSPICE', () => {
  assert.equal(SEMICONDUCTOR_DATABASE.length, 22);

  for (const dev of SEMICONDUCTOR_DATABASE) {
    const mos = generateManufacturerMosfetSubckt(dev, 2);
    assert.ok(
      mos.spiceText.includes(`.SUBCKT ${mos.subcktName} ${mos.pinOrder}`),
      `Missing .SUBCKT (${mos.pinOrder}) for ${dev.id}`
    );
    assert.ok(
      mos.spiceText.includes(`.SUBCKT ${mos.compat3PinSubcktName} d g s`),
      `Missing 3-pin wrapper .SUBCKT ${mos.compat3PinSubcktName} for ${dev.id}`
    );
    assert.ok(!mos.spiceText.includes('VDMOS('), `Must not emit proprietary VDMOS() for ${dev.id}`);
    assert.ok(!mos.spiceText.includes('uramp('), `Must not emit uramp() for ${dev.id}`);
    assert.ok(
      mos.spiceText.includes('NMOS') || mos.spiceText.includes('.MODEL '),
      `Missing SPICE MOSFET model for ${dev.id}`
    );
    assert.ok(
      mos.spiceText.includes('L_D d ') || mos.spiceText.includes('Ld '),
      `Missing drain package inductance for ${dev.id}`
    );
    assert.ok(mos.spiceText.includes('.ENDS'), `Missing .ENDS for ${dev.id}`);

    const sr = generateManufacturerRectifierSubckt(dev, 2, 'sync-fet');
    assert.ok(sr.spiceText.includes(`.SUBCKT ${sr.subcktName} a k`), `Missing SR wrapper for ${dev.id}`);
    if (dev.tech === 'SiC Schottky') {
      assert.ok(sr.spiceText.includes('D_DIO'), `Missing diode instance for ${dev.id}`);
    } else {
      assert.ok(sr.spiceText.includes('B_SRDRV'), `Missing SR gate driver for ${dev.id}`);
    }

    const dio = generateManufacturerRectifierSubckt(dev, 1, 'schottky-diode');
    assert.ok(dio.spiceText.includes(`.SUBCKT ${dio.subcktName} a k`), `Missing diode wrapper for ${dev.id}`);
  }

  const sic400 = generatePfcBoostDiodeSubckt(400);
  assert.equal(sic400.mpn, 'STPSC10H065DY');
  assert.ok(sic400.spiceText.includes('.SUBCKT GBJ2510_DIODE a k'));

  const sic800 = generatePfcBoostDiodeSubckt(800);
  assert.equal(sic800.mpn, 'C4D20120D');

  // Verify LTspice .asc embeds Prefix X + 3-pin compat .SUBCKT for DC-DC (SR MOSFET + Diode) and AC-DC
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);
  const dcPri = generateManufacturerMosfetSubckt(dcRes.priDevice, dcState.nParallelPri);
  const dcSecMos = generateManufacturerMosfetSubckt(dcRes.secDevice, dcState.nParallelSec);
  const dcAsc = generateDcDcLtspiceAsc(dcState, dcRes);
  assert.ok(dcAsc.includes('SYMATTR Prefix X'));
  assert.ok(dcAsc.includes(`.SUBCKT ${dcPri.compat3PinSubcktName} d g s`));
  assert.ok(dcAsc.includes('Q_SR1') && dcAsc.includes(`.SUBCKT ${dcSecMos.compat3PinSubcktName} d g s`));
  assert.ok(dcAsc.includes('B_GSR1') && dcAsc.includes('B_GSR4'));

  const dcDiodeState: DcDcDesignState = {
    ...dcState,
    rectMode: 'schottky-diode',
    secDeviceId: 'C4D20120D',
  };
  const dcDiodeRes = solveDcDcDesign(dcDiodeState);
  const dcSecDio = generateManufacturerRectifierSubckt(dcDiodeRes.secDevice, dcDiodeState.nParallelSec, 'schottky-diode');
  const dcDiodeAsc = generateDcDcLtspiceAsc(dcDiodeState, dcDiodeRes);
  assert.ok(dcDiodeAsc.includes('D_SR1') && dcDiodeAsc.includes(`.SUBCKT ${dcSecDio.subcktName} a k`));

  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);
  const acSw = generateManufacturerMosfetSubckt(acRes.sw, 1);
  const acAsc = generateAcDcLtspiceAsc(acState, acRes);
  assert.ok(acAsc.includes('SYMATTR Prefix X'));
  assert.ok(acAsc.includes(`.SUBCKT ${acSw.compat3PinSubcktName} d g s`));
  assert.ok(acAsc.includes('.SUBCKT GBJ2510_DIODE a k'));
});

test('Hybrid multi-branch capacitor bank solver computes admittance sharing, MLCC bias derating & anti-resonance', () => {
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);

  const hybridBank = buildHybridCapPreset('dcdc-cout', '3elec-2mlcc', dcState.Vout_V);
  assert.ok(hybridBank.branches.length >= 2, 'Expected at least 2 capacitor technology branches');

  const sol = solveHybridCapBank(hybridBank, {
    fsw_kHz: dcRes.fRipple_out_kHz,
    f_lf_Hz: 120,
    I_hf_rms_A: dcRes.ICo_rms_A,
    I_lf_rms_A: 0,
    V_op_pk_V: dcState.Vout_V * 1.05,
    Tamb_C: dcState.Tamb_C,
  });

  assert.ok(sol.totalCapEff_uF > 0, 'Total effective capacitance must be positive');
  assert.ok(sol.esrEffAtFsw_mOhm > 0 && sol.esrEffAtFsw_mOhm < 100, 'Effective ESR at fsw should be realistic');
  assert.ok(sol.impedanceCurve.length > 20, 'Impedance sweep |Z(f)| must be populated');

  const elecBranch = sol.branches.find((b) => b.branch.technology === 'electrolytic');
  const mlccBranch = sol.branches.find((b) => b.branch.technology === 'mlcc');
  assert.ok(elecBranch && mlccBranch, 'Expected electrolytic + mlcc branches');
  // MLCC should show DC-bias derating when operated at Vout > 0 and carry major HF ripple share
  assert.ok(mlccBranch.effCapEach_uF <= mlccBranch.branch.capEach_uF, 'MLCC C_eff should be <= nominal');
  assert.ok(mlccBranch.I_hf_branch_A > 0, 'MLCC branch must share HF switching current');

  const expanded = expandHybridCapBankForSpice(hybridBank, 'C_OUT', dcState.Vout_V * 1.05, 4);
  assert.ok(expanded.some((u) => u.refDes.startsWith('C_OUT_E1_')), 'Expected expanded E1 electrolytic unit refdes');
  assert.ok(expanded.some((u) => u.refDes.startsWith('C_OUT_M2_')), 'Expected expanded M2 MLCC unit refdes');
});

test('Hybrid parallel capacitor branches are emitted in LTspice .asc, QSPICE .qsch/.zip, SPICE .cir, and PLECS .plecs/.zip', () => {
  const dcState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    coutBank: buildHybridCapPreset('dcdc-cout', '3elec-2mlcc', DCDC_PRESETS[0].state.Vout_V),
    cinBank: buildHybridCapPreset('dcdc-cin', '2film-4mlcc', DCDC_PRESETS[0].state.Vin_max_V),
  };
  const dcRes = solveDcDcDesign(dcState);

  const acState = {
    ...ACDC_PRESETS[0].state,
    cdcBank: buildHybridCapPreset('acdc-cdc', '4elec-2film', ACDC_PRESETS[0].state.Vdc_bus_V),
  };
  const acRes = solveAcDcDesign(acState);

  // 1. LTspice .asc
  const dcAsc = generateDcDcLtspiceAsc(dcState, dcRes);
  assert.ok(dcAsc.includes('SYMATTR InstName C_OUT_E1_1'), 'Expected hybrid Cout E1 in DC-DC .asc');
  assert.ok(dcAsc.includes('SYMATTR InstName C_OUT_M2_1'), 'Expected hybrid Cout M2 in DC-DC .asc');
  assert.ok(dcAsc.includes('Rser=') && dcAsc.includes('Lser='), 'Expected Rser/Lser parasitics in .asc');

  const acAsc = generateAcDcLtspiceAsc(acState, acRes);
  assert.ok(acAsc.includes('SYMATTR InstName C_DC_E1_1'), 'Expected hybrid Cdc E1 in AC-DC .asc');
  assert.ok(acAsc.includes('SYMATTR InstName C_DC_F2_1'), 'Expected hybrid Cdc F2 in AC-DC .asc');

  // 2. SPICE .cir
  const dcCir = generateDcDcSpiceNetlist(dcState, dcRes);
  assert.ok(dcCir.includes('C_OUT_E1_1') && dcCir.includes('C_OUT_M2_1'), 'Expected hybrid Cout branches in .cir');
  const acCir = generateAcDcSpiceNetlist(acState, acRes);
  assert.ok(acCir.includes('C_DC_E1_1') && acCir.includes('C_DC_F2_1'), 'Expected hybrid Cdc branches in .cir');

  // 3. QSPICE .qsch / .zip
  const dcQspice = generateDcDcQspiceBundle(dcState, dcRes);
  assert.ok(dcQspice.qschContent.includes('C_OUT_E1_1'), 'Expected hybrid Cout E1 in QSPICE .qsch');
  assert.ok(dcQspice.qschContent.includes('C_OUT_M2_1'), 'Expected hybrid Cout M2 in QSPICE .qsch');
  assert.equal(dcQspice.zipBytes[0], 0x50);
  assert.equal(dcQspice.zipBytes[1], 0x4b);

  const acQspice = generateAcDcQspiceBundle(acState, acRes);
  assert.ok(acQspice.qschContent.includes('C_DC_E1_1'), 'Expected hybrid Cdc E1 in AC-DC QSPICE .qsch');
  assert.equal(acQspice.zipBytes[0], 0x50);
  assert.equal(acQspice.zipBytes[1], 0x4b);

  // 4. Plexim PLECS Standalone .plecs / .zip
  const dcPlecs = generateDcDcPlecsBundle(dcState, dcRes);
  assert.ok(dcPlecs.plecsText.startsWith('Plecs {'), 'Expected valid PLECS header');
  assert.ok(dcPlecs.plecsText.includes('Version       "4.8"'), 'Expected PLECS 4.8 version');
  assert.ok(dcPlecs.plecsText.includes('Solver        "RADAU"'), 'Expected RADAU solver');
  assert.ok(dcPlecs.plecsText.includes('C_OUT_E1_1') && dcPlecs.plecsText.includes('R_C_OUT_E1_1'), 'Expected explicit R+L+C hybrid branch in DC-DC PLECS');
  assert.ok(dcPlecs.capVerifyScriptText.includes('Hybrid Multi-Branch Capacitor Bank Impedance & Ripple Sharing Verification'), 'Expected MATLAB/Octave cap verification script');
  assert.ok(dcPlecs.thermalXmlText.includes('ThermalModel'), 'Expected PLECS thermal XML');
  assert.equal(dcPlecs.zipBytes[0], 0x50);
  assert.equal(dcPlecs.zipBytes[1], 0x4b);

  const acPlecs = generateAcDcPlecsBundle(acState, acRes);
  assert.ok(acPlecs.plecsText.startsWith('Plecs {'), 'Expected valid AC-DC PLECS header');
  assert.ok(acPlecs.plecsText.includes('C_DC_E1_1') && acPlecs.plecsText.includes('R_C_DC_E1_1'), 'Expected explicit R+L+C hybrid Cdc branch in AC-DC PLECS');
  assert.equal(acPlecs.zipBytes[0], 0x50);
  assert.equal(acPlecs.zipBytes[1], 0x4b);
});

test('Engineering report model includes acdc-schematic, dcdc-schematic figures and hybrid capacitor schedule tables', () => {
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);
  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);

  const model = buildDesignReportModel({
    scope: 'both',
    dcdcState: dcState,
    dcdcRes: dcRes,
    acdcState: acState,
    acdcRes: acRes,
    dcdcInductorRows: [],
    dcdcCapRows: [],
    acdcInductorRows: [],
    acdcCapRows: [],
    scopedAlerts: evaluateDesignAlerts({
      dcdcState: dcState,
      dcdcRes: dcRes,
      acdcState: acState,
      acdcRes: acRes,
    }),
  });

  const figIds = model.chapters.flatMap((c) => (c.figures ?? []).map((f) => f.figId));
  assert.ok(figIds.includes('combined-schematic'), 'Report should include combined-schematic figure in both scope');
  assert.ok(figIds.includes('acdc-schematic'), 'Report should include acdc-schematic figure');
  assert.ok(figIds.includes('dcdc-schematic'), 'Report should include dcdc-schematic figure');

  const paramTableTitles = model.chapters.flatMap((c) => (c.paramTables ?? []).map((t) => t.title));
  assert.ok(
    paramTableTitles.some((t) => t.includes('Hybrid DC-Link Multi-Branch')),
    'Report should include Hybrid DC-Link Multi-Branch table'
  );
  assert.ok(
    paramTableTitles.some((t) => t.includes('Hybrid Multi-Branch Input & Output')),
    'Report should include Hybrid Multi-Branch Input & Output table'
  );
});

test('PLECS schematic layout has zero overlapping blocks across DC-DC, AC-DC, and Combined models', () => {
  const acState2Ph = ACDC_PRESETS[0].state;
  const acRes2Ph = solveAcDcDesign(acState2Ph);
  const acState1Ph = { ...acState2Ph, topology: '1ph-totem-pfc' as const };
  const acRes1Ph = solveAcDcDesign(acState1Ph);

  const dcPsfb = DCDC_PRESETS[0].state;
  const dcPsfbRes = solveDcDcDesign(dcPsfb);
  const dcLlcHb: DcDcDesignState = { ...dcPsfb, topology: 'llc-hb', txType: 'center-tapped' };
  const dcLlcHbRes = solveDcDcDesign(dcLlcHb);

  for (const [label, plecsText] of [
    ['DC-DC PSFB', generateDcDcPlecsBundle(dcPsfb, dcPsfbRes).plecsText],
    ['DC-DC LLC-HB', generateDcDcPlecsBundle(dcLlcHb, dcLlcHbRes).plecsText],
    ['AC-DC 2-Ph', generateAcDcPlecsBundle(acState2Ph, acRes2Ph).plecsText],
    ['AC-DC 1-Ph', generateAcDcPlecsBundle(acState1Ph, acRes1Ph).plecsText],
    ['Combined 2-Stage', generateCombinedSystemPlecsBundle(acState2Ph, acRes2Ph, dcPsfb, dcPsfbRes).plecsText],
  ] as const) {
    const overlaps = findPlecsBlockOverlaps(plecsText, 55, 55);
    assert.deepEqual(
      overlaps,
      [],
      `${label} PLECS schematic should have zero block overlaps, found: ${JSON.stringify(overlaps)}`
    );
  }
});

test('Combined AC-DC -> DC-DC system exports (PLECS, LTspice, QSPICE, SPICE) and ProjectOutputMode scoping', () => {
  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);

  // Combined SPICE .cir
  const combCir = generateCombinedSystemSpiceNetlist(acState, acRes, dcState, dcRes);
  assert.ok(combCir.includes('COMBINED 2-STAGE SPICE Netlist'));
  assert.ok(combCir.includes('XQ1 v_dc g_q1 sw_a'), 'Expected Stage 2 primary bridge powered directly from v_dc');
  assert.ok(!combCir.includes('V_IN vin_pos'), 'Combined netlist should omit standalone V_IN source');

  // Combined LTspice .asc
  const combAsc = generateCombinedSystemLtspiceAsc(acState, acRes, dcState, dcRes);
  assert.ok(combAsc.includes('COMBINED 2-STAGE'));
  assert.ok(combAsc.includes('FSW_PFC=') && combAsc.includes('FSW_DC='));
  assert.ok(combAsc.includes('v_dc') && !combAsc.includes('SYMATTR InstName V_IN'));

  // Combined QSPICE .zip
  const combQspice = generateCombinedSystemQspiceBundle(acState, acRes, dcState, dcRes);
  assert.ok(combQspice.qschContent.includes('COMBINED 2-STAGE QSPICE'));
  assert.equal(combQspice.zipBytes[0], 0x50);
  assert.equal(combQspice.zipBytes[1], 0x4b);

  // Combined PLECS .zip
  const combPlecs = generateCombinedSystemPlecsBundle(acState, acRes, dcState, dcRes);
  assert.ok(combPlecs.plecsText.includes('VM_VDC_BUS') && combPlecs.plecsText.includes('SCOPE_VOUT'));
  assert.equal(combPlecs.zipBytes[0], 0x50);
  assert.equal(combPlecs.zipBytes[1], 0x4b);

  // ProjectOutputMode alert filtering & projectStorage round-trip
  const highStressDc: DcDcDesignState = { ...dcState, Np_turns: 4 }; // force DC-DC saturation danger
  const highStressDcRes = solveDcDcDesign(highStressDc);
  const acdcOnlyAlerts = evaluateDesignAlerts({
    dcdcState: highStressDc,
    dcdcRes: highStressDcRes,
    acdcState: acState,
    acdcRes: acRes,
    outputMode: 'acdc-only',
  });
  assert.ok(
    acdcOnlyAlerts.all.every((a) => a.domain === 'acdc'),
    'acdc-only mode must exclude DC-DC alerts'
  );
  const dcdcOnlyAlerts = evaluateDesignAlerts({
    dcdcState: highStressDc,
    dcdcRes: highStressDcRes,
    acdcState: acState,
    acdcRes: acRes,
    outputMode: 'dcdc-only',
  });
  assert.ok(
    dcdcOnlyAlerts.all.length > 0 && dcdcOnlyAlerts.all.every((a) => a.domain === 'dcdc'),
    'dcdc-only mode must exclude AC-DC alerts'
  );

  const projFile = buildProjectFile('Combined Scope Test', {
    dcdcState: dcState,
    acdcState: acState,
    inductorConfigs: {},
    capacitorConfigs: {},
    systemLink: { outputMode: 'dcdc-only', linkBusVoltage: false, linkLoadPower: false, sharedMcu: false },
  });
  const parsed = parseImportedProjectJson(JSON.stringify(projFile), {
    dcdcState: dcState,
    acdcState: acState,
    inductorConfigs: {},
    capacitorConfigs: {},
    systemLink: { outputMode: 'combined', linkBusVoltage: false, linkLoadPower: false, sharedMcu: true },
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.project.systemLink.outputMode, 'dcdc-only');
    assert.equal(parsed.project.systemLink.sharedMcu, false);
  }
});

test('QSPICE .qsch spacing eliminates hybrid bank & gate-driver overlaps, prevents wire-pin shorts, and pairs transformer coils closely', () => {
  for (const preset of DCDC_PRESETS) {
    const dcRes = solveDcDcDesign(preset.state);
    const bundle = generateDcDcQspiceBundle(preset.state, dcRes);
    const overlaps = findQspiceComponentOverlaps(bundle.qschContent);
    assert.deepEqual(overlaps, [], `Expected zero QSPICE component overlaps for ${preset.id}`);
    assert.deepEqual(
      findQspiceWirePinCollisions(bundle.qschContent),
      [],
      `Expected zero QSPICE wire-pin collisions for ${preset.id}`
    );
    assert.deepEqual(
      findQspiceComponentOverlaps(bundle.cblockQschContent),
      [],
      `Expected zero QSPICE _cblock component overlaps for ${preset.id}`
    );
    assert.deepEqual(
      findQspiceWirePinCollisions(bundle.cblockQschContent),
      [],
      `Expected zero QSPICE _cblock wire-pin collisions for ${preset.id}`
    );

    const comps = extractQspiceComponents(bundle.qschContent);
    const q1 = comps.find((c) => c.ref === 'Q1');
    const cins = comps.filter((c) => c.ref.startsWith('C_IN_')).sort((a, b) => a.x - b.x);
    assert.ok(q1 && cins.length >= 1, `Expected Q1 and C_IN banks for ${preset.id}`);
    for (const cin of cins) {
      assert.ok(
        cin.x <= q1.x - 1800,
        `Expected ${cin.ref} (x=${cin.x}) well left of Q1 (x=${q1.x}) for ${preset.id}`
      );
    }
    for (let i = 1; i < cins.length; i++) {
      assert.ok(
        cins[i].x - cins[i - 1].x >= 1600,
        `Expected >=1600 pitch between C_IN banks for ${preset.id}`
      );
    }

    const lpri = comps.find((c) => c.ref === 'L_PRI');
    const lsec = comps.find((c) => c.ref === 'L_SEC1');
    assert.ok(lpri && lsec, 'Expected L_PRI and L_SEC1');
    assert.ok(
      Math.abs(lpri.x - lsec.x) <= 500,
      `Expected coupled transformer coils close together, got dx=${Math.abs(lpri.x - lsec.x)}`
    );

    const couts = comps.filter((c) => c.ref.startsWith('C_OUT_')).sort((a, b) => a.x - b.x);
    for (let i = 1; i < couts.length; i++) {
      assert.ok(couts[i].x - couts[i - 1].x >= 1600, 'Expected >=1600 pitch between C_OUT banks');
    }
  }

  for (const preset of ACDC_PRESETS) {
    const acRes = solveAcDcDesign(preset.state);
    const acBundle = generateAcDcQspiceBundle(preset.state, acRes);
    assert.deepEqual(
      findQspiceComponentOverlaps(acBundle.qschContent),
      [],
      `Expected zero AC-DC QSPICE overlaps for ${preset.id}`
    );
    assert.deepEqual(
      findQspiceWirePinCollisions(acBundle.qschContent),
      [],
      `Expected zero AC-DC QSPICE wire-pin collisions for ${preset.id}`
    );
    assert.deepEqual(
      findQspiceComponentOverlaps(acBundle.cblockQschContent),
      [],
      `Expected zero AC-DC _cblock overlaps for ${preset.id}`
    );
    assert.deepEqual(
      findQspiceWirePinCollisions(acBundle.cblockQschContent),
      [],
      `Expected zero AC-DC _cblock wire-pin collisions for ${preset.id}`
    );
  }

  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);
  const combBundle = generateCombinedSystemQspiceBundle(acState, acRes, dcState, dcRes, true);
  assert.deepEqual(findQspiceComponentOverlaps(combBundle.qschContent), [], 'Expected zero Combined QSPICE overlaps');
  assert.deepEqual(findQspiceWirePinCollisions(combBundle.qschContent), [], 'Expected zero Combined QSPICE wire-pin collisions');
  assert.ok(combBundle.qschContent.includes('INOM_PK='), 'Combined QSPICE .param must define INOM_PK for PFC B_IREF');
});

test('Combined Same MCU vs Separate MCUs selection propagates across firmware header and all simulation exports', () => {
  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);

  const hdrSame = generateControlFirmwareHeader(dcState, dcRes, acState, acRes, true);
  const hdrSep = generateControlFirmwareHeader(dcState, dcRes, acState, acRes, false);
  assert.ok(hdrSame.includes('#define SYSTEM_SHARED_MCU           (1)'));
  assert.ok(hdrSame.includes('#define SHARED_MCU_PWM_SYNC_EN      (1)'));
  assert.ok(hdrSep.includes('#define SYSTEM_SHARED_MCU           (0)'));
  assert.ok(hdrSep.includes('#define DUAL_MCU_PG_OK_HANDSHAKE_US (100U)'));

  const cirSame = generateCombinedSystemSpiceNetlist(acState, acRes, dcState, dcRes, true);
  const cirSep = generateCombinedSystemSpiceNetlist(acState, acRes, dcState, dcRes, false);
  assert.ok(cirSame.includes('Same Shared MCU'));
  assert.ok(cirSep.includes('Separate MCUs'));

  const ascSep = generateCombinedSystemLtspiceAsc(acState, acRes, dcState, dcRes, false);
  assert.ok(ascSep.includes('Separate MCUs'));

  const plecsSame = generateCombinedSystemPlecsBundle(acState, acRes, dcState, dcRes, true);
  const plecsSep = generateCombinedSystemPlecsBundle(acState, acRes, dcState, dcRes, false);
  assert.ok(plecsSame.plecsText.includes('SYSTEM_SHARED_MCU = 1;'));
  assert.ok(plecsSep.plecsText.includes('SYSTEM_SHARED_MCU = 0;'));

  const qspSep = generateCombinedSystemQspiceBundle(acState, acRes, dcState, dcRes, false);
  assert.ok(qspSep.qschContent.includes('SEPARATE MCUs'));
});

test('QSPICE schematics have zero unnamed wire nets (no V(n01)/V(n02)) and preserve g1/g2/pri_hot/pri_lk/v_rect_sec labels', () => {
  for (const preset of DCDC_PRESETS) {
    const res = solveDcDcDesign(preset.state);
    const bundle = generateDcDcQspiceBundle(preset.state, res);
    assert.deepEqual(
      findQspiceUnnamedWireNets(bundle.qschContent),
      [],
      `Expected zero unnamed QSPICE wire nets for DC-DC ${preset.id}`
    );
    assert.deepEqual(
      findQspiceUnnamedWireNets(bundle.cblockQschContent),
      [],
      `Expected zero unnamed QSPICE wire nets for DC-DC _cblock ${preset.id}`
    );
    for (const reqNet of ['g1', 'g2', 'pri_hot', 'pri_lk', 'isns_node', 'v_out']) {
      assert.ok(
        bundle.qschContent.includes(`"${reqNet}"»`),
        `Expected explicit net port "${reqNet}" in DC-DC QSPICE for ${preset.id}`
      );
    }
    if (!res.isLLC) {
      if (preset.state.txType === 'current-doubler') {
        assert.ok(
          bundle.qschContent.includes('"sec_p"»') && bundle.qschContent.includes('"sec_n"»'),
          `Expected explicit sec_p/sec_n ports for current-doubler in ${preset.id}`
        );
      } else {
        assert.ok(
          bundle.qschContent.includes('"v_rect_sec"»'),
          `Expected explicit net port "v_rect_sec" (no Stage 1 v_rect collision) in ${preset.id}`
        );
      }
      assert.ok(
        !bundle.qschContent.includes('"v_rect"»'),
        `DC-DC ${preset.id} must not emit Stage 1 v_rect label`
      );
    }
  }

  for (const preset of ACDC_PRESETS) {
    const res = solveAcDcDesign(preset.state);
    const bundle = generateAcDcQspiceBundle(preset.state, res);
    assert.deepEqual(
      findQspiceUnnamedWireNets(bundle.qschContent),
      [],
      `Expected zero unnamed QSPICE wire nets for AC-DC ${preset.id}`
    );
    assert.deepEqual(
      findQspiceUnnamedWireNets(bundle.cblockQschContent),
      [],
      `Expected zero unnamed QSPICE wire nets for AC-DC _cblock ${preset.id}`
    );
    for (const reqNet of ['ac_in', 'ac_dm', 'v_rect', 'sw1', 'v_dc']) {
      assert.ok(
        bundle.qschContent.includes(`"${reqNet}"»`),
        `Expected explicit net port "${reqNet}" in AC-DC QSPICE for ${preset.id}`
      );
    }
  }

  const combBundle = generateCombinedSystemQspiceBundle(
    ACDC_PRESETS[0].state,
    solveAcDcDesign(ACDC_PRESETS[0].state),
    DCDC_PRESETS[0].state,
    solveDcDcDesign(DCDC_PRESETS[0].state),
    true
  );
  assert.deepEqual(
    findQspiceUnnamedWireNets(combBundle.qschContent),
    [],
    'Expected zero unnamed QSPICE wire nets in Combined .qsch'
  );
  assert.ok(combBundle.qschContent.includes('"v_rect"»'), 'Expected Stage 1 v_rect in Combined .qsch');
  assert.ok(combBundle.qschContent.includes('"v_rect_sec"»'), 'Expected Stage 2 v_rect_sec in Combined .qsch');
});

test('User-configurable simulation stop time propagates across SPICE, LTspice, QSPICE, PLECS, and project JSON', () => {
  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);

  // DC-DC custom stop time (1800 us)
  const dcCir = generateDcDcSpiceNetlist(dcState, dcRes, 1800);
  const dcAsc = generateDcDcLtspiceAsc(dcState, dcRes, 1800);
  const dcQsp = generateDcDcQspiceBundle(dcState, dcRes, 1800);
  const dcPlecs = generateDcDcPlecsBundle(dcState, dcRes, 1800);
  assert.ok(dcCir.includes('.tran 0 1800u 0'), 'DC-DC .cir should reflect 1800u stop time');
  assert.ok(dcCir.includes('FROM 1296u TO 1800u'), 'DC-DC .cir .meas window should scale with 1800u');
  assert.ok(dcAsc.includes('.tran 0 1800u 0'), 'DC-DC .asc should reflect 1800u stop time');
  assert.ok(dcQsp.qschContent.includes('.tran 0 1800u 0'), 'DC-DC .qsch should reflect 1800u stop time');
  assert.ok(dcQsp.cblockQschContent.includes('.tran 0 1800u 0'), 'DC-DC _cblock.qsch should reflect 1800u stop time');
  assert.match(
    dcQsp.qrawContent,
    /Abscissa:\s+0\.000000000000000e\+00\s+1\.80+e-3/,
    'DC-DC .qraw Abscissa max should reflect 1800 us (1.8e-3 s)'
  );
  assert.ok(dcPlecs.plecsText.includes('SimulationTime "0.0018"'), 'DC-DC .plecs SimulationTime should reflect 0.0018s');

  // AC-DC custom short stop time (12 ms) must use Tstart=0 so waveform data is recorded
  const acCir = generateAcDcSpiceNetlist(acState, acRes, 12);
  const acAsc = generateAcDcLtspiceAsc(acState, acRes, 12);
  const acQsp = generateAcDcQspiceBundle(acState, acRes, 12);
  const acPlecs = generateAcDcPlecsBundle(acState, acRes, 12);
  assert.ok(acCir.includes('.tran 0 12m 0 250n'), 'AC-DC .cir should use Tstart=0 and 12m Tstop');
  assert.ok(acAsc.includes('.tran 0 12m 0 250n'), 'AC-DC .asc should use Tstart=0 and 12m Tstop');
  assert.ok(acQsp.qschContent.includes('.tran 0 12m 0 250n'), 'AC-DC .qsch should use Tstart=0 and 12m Tstop');
  assert.ok(acQsp.cblockQschContent.includes('.tran 0 12m 0 250n'), 'AC-DC _cblock.qsch should use Tstart=0 and 12m Tstop');
  assert.ok(acPlecs.plecsText.includes('SimulationTime "0.0120"'), 'AC-DC .plecs SimulationTime should reflect 0.0120s');

  // Combined custom stop time (25 ms)
  const combCir = generateCombinedSystemSpiceNetlist(acState, acRes, dcState, dcRes, true, 25);
  const combAsc = generateCombinedSystemLtspiceAsc(acState, acRes, dcState, dcRes, true, 25);
  const combQsp = generateCombinedSystemQspiceBundle(acState, acRes, dcState, dcRes, true, 25);
  const combPlecs = generateCombinedSystemPlecsBundle(acState, acRes, dcState, dcRes, true, 25);
  assert.ok(combCir.includes('.tran 0 25m 0 100n'), 'Combined .cir should reflect 25m');
  assert.ok(combAsc.includes('.tran 0 25m 0 100n'), 'Combined .asc should reflect 25m');
  assert.ok(combQsp.qschContent.includes('.tran 0 25m 0 100n'), 'Combined .qsch should reflect 25m');
  assert.ok(combPlecs.plecsText.includes('SimulationTime "0.0250"'), 'Combined .plecs should reflect 0.0250s');

  // Project JSON persistence of simulation times
  const snapshot = {
    dcdcState: dcState,
    acdcState: acState,
    inductorConfigs: {},
    capacitorConfigs: {},
    systemLink: {
      outputMode: 'combined' as const,
      linkBusVoltage: true,
      linkLoadPower: true,
      sharedMcu: true,
      dcdcSimTime_us: 1800,
      acdcSimTime_ms: 12,
      combinedSimTime_ms: 25,
    },
  };
  const proj = buildProjectFile('SimTime Test', snapshot);
  const parsed = parseImportedProjectJson(JSON.stringify(proj), {
    dcdcState: dcState,
    acdcState: acState,
    inductorConfigs: {},
    capacitorConfigs: {},
    systemLink: { outputMode: 'combined', linkBusVoltage: true, linkLoadPower: true, sharedMcu: true },
  });
  assert.ok(parsed.ok, 'Expected imported project JSON to parse cleanly');
  if (parsed.ok) {
    assert.equal(parsed.project.systemLink.dcdcSimTime_us, 1800);
    assert.equal(parsed.project.systemLink.acdcSimTime_ms, 12);
    assert.equal(parsed.project.systemLink.combinedSimTime_ms, 25);
  }
});

test('QSPICE PSFB closes voltage regulation loop (V_REF=2.5V, B_EA/R_COMP_2/C_COMP_1/C_COMP_2, R_IOUT_SNS, B_G3/B_G4), includes secondary RC snubber, and fixes SR gate threshold', () => {
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);
  const bundle = generateDcDcQspiceBundle(dcState, dcRes);

  // 1. Real Type-II Op-Amp feedback network & inner current loop via R_IOUT_SNS
  assert.ok(bundle.qschContent.includes(`"${dcRes.R1_kOhm.toFixed(2)}k"`), 'Expected R1_kOhm R_FB_TOP');
  assert.ok(bundle.qschContent.includes('"2.5"'), 'Expected 2.5V V_REF matching divider');
  assert.ok(bundle.qschContent.includes('B_EA') && bundle.qschContent.includes('R_COMP_2') && bundle.qschContent.includes('C_COMP_1') && bundle.qschContent.includes('C_COMP_2'));
  assert.ok(bundle.qschContent.includes('R_IOUT_SNS') && bundle.qschContent.includes('B_DCMD') && bundle.qschContent.includes('(V(v_out_l)-V(v_out))*1000.0'));
  assert.ok(bundle.qschContent.includes('B_G3') && bundle.qschContent.includes('B_G4'));
  assert.ok(bundle.qschContent.includes('.ic V(v_out)={VOUT_REF*0.98} V(v_out_l)={VOUT_REF*0.98} V(comp_node)={D_INIT*4.0}'));

  // 2. Secondary RC snubber in QSPICE & SPICE .cir
  assert.ok(bundle.qschContent.includes('R_SNUB') && bundle.qschContent.includes('C_SNUB'));
  assert.ok(bundle.qschContent.includes('"snub_mid"»'));
  assert.ok(bundle.cirContent.includes('R_SNUB') && bundle.cirContent.includes('C_SNUB'));

  // 3. Synchronous Rectifier renders actual 3-terminal MOSFETs (Q_SR1..Q_SR4) + manufacturer MOSFET .SUBCKT + SR gate drive
  const srMos = generateManufacturerMosfetSubckt(dcRes.secDevice, dcState.nParallelSec);
  assert.ok(bundle.qschContent.includes('Q_SR1') && bundle.qschContent.includes('Q_SR4'));
  assert.ok(!bundle.qschContent.includes('D_SR1'), 'Sync-FET mode must render SR MOSFETs, not diodes');
  assert.ok(bundle.qschContent.includes('B_GSR1') && bundle.qschContent.includes('B_GSR4'));
  assert.ok(bundle.libContent.includes(`.SUBCKT ${srMos.subcktName} d g s`));
  assert.ok(bundle.cirContent.includes(`XQ_SR1`) && bundle.cirContent.includes('B_GSR1'));

  // 4. Combined QSPICE preserves TSW_DC in B_G3/B_G4 and D_INIT .ic
  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);
  const comb = generateCombinedSystemQspiceBundle(acState, acRes, dcState, dcRes, true);
  assert.ok(comb.qschContent.includes('TDEAD/TSW_DC'), 'Expected Combined Stage 2 B_G3/B_G4 to reference TSW_DC');
  assert.ok(comb.qschContent.includes('D_INIT='), 'Expected Combined .param D_INIT');
  assert.deepEqual(findQspiceComponentOverlaps(comb.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(comb.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(comb.qschContent), []);
});

test('QSPICE & SPICE .cir faithfully represent every topology, clamp, gate-drive, compensator, passive override, and control mode', () => {
  // 1. PSFB 2-Phase Current-Doubler + Type-III Lead Network + Active Clamp + Custom Vgs/Rsense
  const cdrBase = DCDC_PRESETS.find((p) => p.id === 'psfb-2ph-6k6-cdr-2p2z')!.state;
  const cdrState: DcDcDesignState = {
    ...cdrBase,
    clampVariant: 'active-clamp',
    controlType: 'type-iii',
    Vgs_drive_V: 15,
    Rsense_mOhm: 12,
  };
  const cdrRes = solveDcDcDesign(cdrState);
  const cdrBundle = generateDcDcQspiceBundle(cdrState, cdrRes);
  assert.deepEqual(findQspiceComponentOverlaps(cdrBundle.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(cdrBundle.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(cdrBundle.qschContent), []);
  // Current doubler dual output inductors + phase 2
  assert.ok(cdrBundle.qschContent.includes('L_OUT1') && cdrBundle.qschContent.includes('L_OUT2'));
  assert.ok(cdrBundle.qschContent.includes('L_OUT1_2') && cdrBundle.qschContent.includes('L_OUT2_2'));
  assert.ok(cdrBundle.qschContent.includes('B_G3_2') && cdrBundle.qschContent.includes('B_G4_2'));
  // Active clamp + Type-III lead network + custom Vgs=15V & Rsense=12mOhm
  assert.ok(cdrBundle.qschContent.includes('Q_CLAMP') && cdrBundle.qschContent.includes('C_CLAMP'));
  assert.ok(cdrBundle.qschContent.includes('R_LEAD') && cdrBundle.qschContent.includes('C_LEAD'));
  assert.ok(cdrBundle.qschContent.includes('VGS_DRV=15') && cdrBundle.qschContent.includes('PULSE(0 15'));
  assert.ok(cdrBundle.qschContent.includes('"12.0m"'));
  assert.ok(cdrBundle.cirContent.includes('L_OUT1') && cdrBundle.cirContent.includes('L_OUT2_2'));
  assert.ok(cdrBundle.cirContent.includes('XQ_CLAMP') && cdrBundle.cirContent.includes('R_LEAD'));
  assert.ok(cdrBundle.cppContent.includes('VGS_DRV = 15.0'));

  // 2. PSFB Primary Diode Clamp + OTA Type-II Compensator
  const otaState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    clampVariant: 'pri-diode-clamp',
    type2Architecture: 'ota',
    ota_gm_mS: 2.2,
  };
  const otaRes = solveDcDcDesign(otaState);
  const otaBundle = generateDcDcQspiceBundle(otaState, otaRes);
  assert.deepEqual(findQspiceComponentOverlaps(otaBundle.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(otaBundle.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(otaBundle.qschContent), []);
  assert.ok(otaBundle.qschContent.includes('D_CLMP1') && otaBundle.qschContent.includes(otaRes.priClampDiode.mpn));
  assert.ok(otaBundle.qschContent.includes('"1.25"') && otaBundle.qschContent.includes('B_OTA') && otaBundle.qschContent.includes('C_OTA_2'));
  assert.ok(otaBundle.cirContent.includes('D_CLMP1') && otaBundle.cirContent.includes(otaRes.priClampDiode.mpn) && cdrRes.isLLC === false);

  // 3. LLC Full-Bridge + Half-Bridge: Closed-loop PFM VCO (NO PSFB B_DCMD phase shift!)
  const llcFbState = DCDC_PRESETS.find((p) => p.id === 'llc-3kw-sr-ct-charge')!.state;
  const llcFbBundle = generateDcDcQspiceBundle(llcFbState, solveDcDcDesign(llcFbState));
  assert.deepEqual(findQspiceComponentOverlaps(llcFbBundle.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(llcFbBundle.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(llcFbBundle.qschContent), []);
  assert.ok(llcFbBundle.qschContent.includes('B_FCMD') && llcFbBundle.qschContent.includes('idt(V(f_cmd))'));
  assert.ok(!llcFbBundle.qschContent.includes('B_DCMD'), 'LLC must use PFM VCO, not PSFB phase-shift B_DCMD');
  assert.ok(llcFbBundle.cppContent.includes('PFM') && llcFbBundle.cirContent.includes('C_RES'));

  const llcHbState: DcDcDesignState = { ...llcFbState, topology: 'llc-hb' };
  const llcHbBundle = generateDcDcQspiceBundle(llcHbState, solveDcDcDesign(llcHbState));
  assert.deepEqual(findQspiceComponentOverlaps(llcHbBundle.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(llcHbBundle.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(llcHbBundle.qschContent), []);
  assert.ok(llcHbBundle.qschContent.includes('C_HB_TOP') && llcHbBundle.qschContent.includes('B_FCMD'));

  // 4. AC-DC Totem-Pole (LF Sync MOSFETs, NO GBJ2510 bridge) + Dual-Boost + EMI passives + MPC mismatch
  const totemState = ACDC_PRESETS.find((p) => p.id === 'acdc-11kw-hv-pfc')!.state;
  const totemRes = solveAcDcDesign(totemState);
  const totemBundle = generateAcDcQspiceBundle(totemState, totemRes);
  assert.deepEqual(findQspiceComponentOverlaps(totemBundle.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(totemBundle.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(totemBundle.qschContent), []);
  assert.ok(totemBundle.qschContent.includes('Q_LF_HI') && totemBundle.qschContent.includes('Q_PFC1_HS'));
  assert.ok(!totemBundle.qschContent.includes('GBJ2510_DIODE'), 'Totem-pole must not emit diode bridge');
  assert.ok(totemBundle.qschContent.includes('L_CM') && totemBundle.qschContent.includes('C_Y1'));
  assert.ok(totemBundle.libContent.includes('C3M0016120K_LF') && totemBundle.cirContent.includes('XQ_S1'));
  assert.ok(totemBundle.cppContent.includes('LPFC_H') && totemBundle.cppContent.includes('Model Predictive Control'));

  const dualState = ACDC_PRESETS.find((p) => p.id === 'acdc-4k0-dual-boost')!.state;
  const dualRes = solveAcDcDesign(dualState);
  const dualBundle = generateAcDcQspiceBundle(dualState, dualRes);
  assert.deepEqual(findQspiceComponentOverlaps(dualBundle.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(dualBundle.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(dualBundle.qschContent), []);
  assert.ok(dualBundle.qschContent.includes('D_R1') && dualBundle.qschContent.includes('D_R2'));
  assert.ok(!dualBundle.qschContent.includes('D_R3'), 'Dual-boost only uses 2 return diodes');

  // 5. Passive Designer Overrides (inductorConfigs + capacitorConfigs) propagate into QSPICE & SPICE .cir
  const overrides = {
    inductorConfigs: {
      'dcdc-out-choke': {
        buildMode: 'custom' as const,
        overrides: { targetL_uH: 7.5 },
        locks: {
          targetL_uH: true,
          coreId: false,
          materialId: false,
          turnsN: false,
          airGap_mm: false,
          wireAwg: false,
          parallelStrands: false,
          conductorForm: false,
        },
      },
      'pfc-boost': {
        buildMode: 'custom' as const,
        overrides: { targetL_uH: 410 },
        locks: {
          targetL_uH: true,
          coreId: false,
          materialId: false,
          turnsN: false,
          airGap_mm: false,
          wireAwg: false,
          parallelStrands: false,
          conductorForm: false,
        },
      },
    },
    capacitorConfigs: {
      'dcdc-res-cap': {
        viewMode: 'builder' as const,
        overrides: { targetC_uF: 22 },
        locks: { targetC_uF: true, partId: false, seriesCount: false, parallelCount: false },
      },
    },
  };
  const dcCustomBundle = generateDcDcQspiceBundle(DCDC_PRESETS[0].state, solveDcDcDesign(DCDC_PRESETS[0].state), undefined, overrides);
  assert.ok(dcCustomBundle.qschContent.includes('"7.50u"'), 'Expected custom dcdc-out-choke 7.50u in .qsch');
  assert.ok(dcCustomBundle.cirContent.includes('7.50u'), 'Expected custom dcdc-out-choke 7.50u in .cir');
  assert.ok(dcCustomBundle.qschContent.includes('"40.00u"') && !dcCustomBundle.qschContent.includes('"45.00u"'), 'Expected custom dcdc-res-cap bank C_BLK 40.00u in .qsch');
  const acCustomBundle = generateAcDcQspiceBundle(totemState, totemRes, undefined, overrides);
  assert.ok(acCustomBundle.qschContent.includes('"410.0u"'), 'Expected custom ac-pfc-ind 410.0u in .qsch');
  assert.ok(acCustomBundle.cirContent.includes('410.0u'), 'Expected custom ac-pfc-ind 410.0u in .cir');

  // 6. Combined 2-Stage Totem-Pole + 2-Phase PSFB (stage2Dy = -10400, sharedMcu B_VDC_FF vs B_PG_OK)
  const comb2PhShared = generateCombinedSystemQspiceBundle(totemState, totemRes, cdrState, cdrRes, true, undefined, overrides);
  assert.deepEqual(findQspiceComponentOverlaps(comb2PhShared.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(comb2PhShared.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(comb2PhShared.qschContent), []);
  assert.ok(comb2PhShared.qschContent.includes('B_VDC_FF'));
  assert.ok(!comb2PhShared.qschContent.includes('B_PG_OK'));

  const comb2PhSep = generateCombinedSystemQspiceBundle(totemState, totemRes, cdrState, cdrRes, false, undefined, overrides);
  assert.deepEqual(findQspiceComponentOverlaps(comb2PhSep.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(comb2PhSep.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(comb2PhSep.qschContent), []);
  assert.ok(comb2PhSep.qschContent.includes('B_PG_OK'));
  assert.ok(!comb2PhSep.qschContent.includes('B_VDC_FF'));
});

test('SR MOSFET rendering + gate drive across QSPICE/SPICE/LTspice/PLECS and lock-respecting rectMode auto-selection', () => {
  // 1. Default lock for secDeviceId is false (unlocked) so switching rectMode auto-selects matching part
  assert.equal(DCDC_DEFAULT_LOCKS.secDeviceId, false);

  const diodeBase: DcDcDesignState = {
    ...DCDC_PRESETS[2].state, // schottky-diode + C4D20120D
  };
  assert.equal(diodeBase.rectMode, 'schottky-diode');
  assert.equal(diodeBase.secDeviceId, 'C4D20120D');

  // Switch to sync-fet when secDeviceId is UNLOCKED -> must auto-switch to SR MOSFET
  const toSrCandidate: DcDcDesignState = { ...diodeBase, rectMode: 'sync-fet' };
  const unlockedOpt = optimizeDcDcUnlocked(diodeBase, toSrCandidate, 'rectMode', { ...DCDC_DEFAULT_LOCKS });
  const pickedSr = SEMICONDUCTOR_DATABASE.find((d) => d.id === unlockedOpt.nextState.secDeviceId);
  assert.ok(pickedSr && pickedSr.tech !== 'SiC Schottky', `Expected SR MOSFET when switching to sync-fet, got ${unlockedOpt.nextState.secDeviceId}`);

  // Switch back to schottky-diode when secDeviceId is UNLOCKED -> must auto-switch to SiC Schottky diode
  const toDiodeCandidate: DcDcDesignState = { ...unlockedOpt.nextState, rectMode: 'schottky-diode' };
  const unlockedDiodeOpt = optimizeDcDcUnlocked(unlockedOpt.nextState, toDiodeCandidate, 'rectMode', { ...DCDC_DEFAULT_LOCKS });
  const pickedDiode = SEMICONDUCTOR_DATABASE.find((d) => d.id === unlockedDiodeOpt.nextState.secDeviceId);
  assert.ok(pickedDiode && pickedDiode.tech === 'SiC Schottky', `Expected SiC Schottky diode when switching to schottky-diode, got ${unlockedDiodeOpt.nextState.secDeviceId}`);

  // Switch to sync-fet when secDeviceId IS LOCKED -> MUST NEVER modify secDeviceId (or any locked key)
  const lockedLocks: Record<DcDcLockableKey, boolean> = {
    ...DCDC_DEFAULT_LOCKS,
    secDeviceId: true,
    Lo_uH: true,
    Co_uF: true,
  };
  const lockedOpt = optimizeDcDcUnlocked(diodeBase, toSrCandidate, 'rectMode', lockedLocks);
  assert.equal(lockedOpt.nextState.secDeviceId, 'C4D20120D', 'Locked secDeviceId must never be modified');
  assert.equal(lockedOpt.nextState.Lo_uH, diodeBase.Lo_uH, 'Locked Lo_uH must never be modified');
  assert.equal(lockedOpt.nextState.Co_uF, diodeBase.Co_uF, 'Locked Co_uF must never be modified');

  // 2. Verify SR MOSFETs + gate drive in QSPICE (_cblock & native), SPICE .cir, LTspice .asc, and PLECS across txTypes
  for (const txType of ['full-bridge', 'center-tapped', 'current-doubler'] as const) {
    const srState: DcDcDesignState = {
      ...DCDC_PRESETS[0].state,
      txType,
      rectMode: 'sync-fet',
      secDeviceId: 'IPP110N20N3',
    };
    const srRes = solveDcDcDesign(srState);
    const qsp = generateDcDcQspiceBundle(srState, srRes);
    const cir = generateDcDcSpiceNetlist(srState, srRes);
    const asc = generateDcDcLtspiceAsc(srState, srRes);
    const plecs = generateDcDcPlecsBundle(srState, srRes);

    assert.deepEqual(findQspiceComponentOverlaps(qsp.qschContent), [], `QSPICE overlap for ${txType}`);
    assert.deepEqual(findQspiceWirePinCollisions(qsp.qschContent), [], `QSPICE pin collision for ${txType}`);
    assert.deepEqual(findQspiceUnnamedWireNets(qsp.qschContent), [], `QSPICE unnamed net for ${txType}`);
    assert.ok(qsp.qschContent.includes('Q_SR1') && qsp.qschContent.includes('Q_SR2'));
    assert.ok(qsp.qschContent.includes('B_GSR1') && qsp.qschContent.includes('B_GSR2'));
    assert.ok(qsp.cblockQschContent.includes('Q_SR1') && qsp.cblockQschContent.includes('B_GSR1'));
    assert.ok(!qsp.qschContent.includes('D_SR1'), `Expected no D_SR1 diode in sync-fet ${txType}`);
    assert.ok(qsp.libContent.includes('.SUBCKT IPP110N20N3_X2 d g s'));
    assert.ok(cir.includes('XQ_SR1') && cir.includes('B_GSR1') && cir.includes('IPP110N20N3_X2'));
    assert.ok(asc.includes('Q_SR1') && asc.includes('B_GSR1') && asc.includes('IPP110N20N3_X2'));
    assert.ok(plecs.plecsText.includes('Q_SR1') && plecs.plecsText.includes('SR_DRV'));
    assert.deepEqual(findPlecsBlockOverlaps(plecs.plecsText, 55, 55), []);
  }
});

test('Secondary Coil RCD Clamp (sec-rcd-clamp) & secSnubberEnabled gating across solver, optimizer, and all 4 simulation exporters', () => {
  for (const txType of ['full-bridge', 'center-tapped', 'current-doubler'] as const) {
    const rcdState: DcDcDesignState = {
      ...DCDC_PRESETS[0].state,
      txType,
      clampVariant: 'sec-rcd-clamp',
      secSnubberEnabled: false,
      rectMode: 'sync-fet',
    };
    const rcdRes = solveDcDcDesign(rcdState);
    assert.ok(rcdRes.Rrcd_Ohm > 0 && Number.isFinite(rcdRes.Rrcd_Ohm), `Rrcd_Ohm valid for ${txType}`);
    assert.ok(rcdRes.Crcd_nF > 0 && Number.isFinite(rcdRes.Crcd_nF), `Crcd_nF valid for ${txType}`);

    const pickedSrInfo = selectOptimalSecDeviceId(rcdState);
    assert.ok(pickedSrInfo.device.tech !== 'SiC Schottky', `selectOptimalSecDeviceId picks SR MOSFET under sec-rcd-clamp (${pickedSrInfo.deviceId})`);

    const cirNoSnub = generateDcDcSpiceNetlist(rcdState, rcdRes);
    const qspNoSnub = generateDcDcQspiceBundle(rcdState, rcdRes);
    const ascNoSnub = generateDcDcLtspiceAsc(rcdState, rcdRes);
    const plecsNoSnub = generateDcDcPlecsBundle(rcdState, rcdRes);

    // RCD clamp components & exact manufacturer diode MPN/.MODEL present across all 4 exporters
    const expectedDiode = txType === 'full-bridge' ? 'D_RCD' : 'D_RCD1';
    const rcdMpn = rcdRes.secRcdDiode.mpn;
    assert.ok(cirNoSnub.includes(expectedDiode) && cirNoSnub.includes('R_RCD') && cirNoSnub.includes('C_RCD') && cirNoSnub.includes(`.MODEL ${rcdMpn}`));
    assert.ok(qspNoSnub.qschContent.includes(expectedDiode) && qspNoSnub.qschContent.includes('R_RCD') && qspNoSnub.qschContent.includes('C_RCD') && qspNoSnub.qschContent.includes(`.MODEL ${rcdMpn}`));
    assert.ok(qspNoSnub.libContent.includes(`.MODEL ${rcdMpn}`));
    assert.ok(ascNoSnub.includes(expectedDiode) && ascNoSnub.includes('R_RCD') && ascNoSnub.includes('C_RCD') && ascNoSnub.includes(`.MODEL ${rcdMpn}`));
    assert.ok(plecsNoSnub.plecsText.includes('D_RCD') && plecsNoSnub.plecsText.includes('R_RCD') && plecsNoSnub.plecsText.includes('C_RCD') && plecsNoSnub.plecsText.includes(rcdMpn));

    // Secondary RC snubber omitted when secSnubberEnabled === false & clampVariant !== 'rc-snubber'
    assert.ok(!cirNoSnub.includes('R_SNUB'), `SPICE omits R_SNUB when secSnubberEnabled=false (${txType})`);
    assert.ok(!qspNoSnub.qschContent.includes('R_SNUB'), `QSPICE omits R_SNUB when secSnubberEnabled=false (${txType})`);
    assert.ok(!ascNoSnub.includes('R_SNUB'), `LTspice omits R_SNUB when secSnubberEnabled=false (${txType})`);
    assert.ok(!plecsNoSnub.plecsText.includes('R_SNUB'), `PLECS omits R_SNUB when secSnubberEnabled=false (${txType})`);

    // Zero overlaps / pin collisions / unnamed nets in QSPICE & PLECS
    assert.deepEqual(findQspiceComponentOverlaps(qspNoSnub.qschContent), [], `QSPICE sec-rcd-clamp overlaps (${txType})`);
    assert.deepEqual(findQspiceWirePinCollisions(qspNoSnub.qschContent), [], `QSPICE sec-rcd-clamp pin collisions (${txType})`);
    assert.deepEqual(findQspiceUnnamedWireNets(qspNoSnub.qschContent), [], `QSPICE sec-rcd-clamp unnamed nets (${txType})`);
    assert.deepEqual(findPlecsBlockOverlaps(plecsNoSnub.plecsText, 55, 55), [], `PLECS sec-rcd-clamp overlaps (${txType})`);

    // With secSnubberEnabled: true, BOTH RCD clamp AND RC snubber are emitted cleanly
    const withBothState: DcDcDesignState = { ...rcdState, secSnubberEnabled: true };
    const withBothRes = solveDcDcDesign(withBothState);
    const qspBoth = generateDcDcQspiceBundle(withBothState, withBothRes);
    const plecsBoth = generateDcDcPlecsBundle(withBothState, withBothRes);
    assert.ok(qspBoth.qschContent.includes('R_SNUB') && qspBoth.qschContent.includes('R_RCD'));
    assert.ok(plecsBoth.plecsText.includes('R_SNUB') && plecsBoth.plecsText.includes('R_RCD'));
    assert.deepEqual(findQspiceComponentOverlaps(qspBoth.qschContent), []);
    assert.deepEqual(findQspiceWirePinCollisions(qspBoth.qschContent), []);
    assert.deepEqual(findQspiceUnnamedWireNets(qspBoth.qschContent), []);
    assert.deepEqual(findPlecsBlockOverlaps(plecsBoth.plecsText, 55, 55), []);

    // Simultaneous Pri Dc1/Dc2 + Sec RCD Clamp with Secondary RC Snubber removed
    const priPlusSecRcdState: DcDcDesignState = {
      ...DCDC_PRESETS[0].state,
      txType,
      clampVariant: 'pri-diode-clamp',
      secRcdClampEnabled: true,
      secSnubberEnabled: false,
      rectMode: 'sync-fet',
    };
    const priPlusSecRcdRes = solveDcDcDesign(priPlusSecRcdState);
    const cirCombo = generateDcDcSpiceNetlist(priPlusSecRcdState, priPlusSecRcdRes);
    const qspCombo = generateDcDcQspiceBundle(priPlusSecRcdState, priPlusSecRcdRes);
    const ascCombo = generateDcDcLtspiceAsc(priPlusSecRcdState, priPlusSecRcdRes);
    const plecsCombo = generateDcDcPlecsBundle(priPlusSecRcdState, priPlusSecRcdRes);
    assert.ok(cirCombo.includes('D_CLMP1') && cirCombo.includes(expectedDiode) && !cirCombo.includes('R_SNUB'));
    assert.ok(qspCombo.qschContent.includes('D_CLMP1') && qspCombo.qschContent.includes(expectedDiode) && !qspCombo.qschContent.includes('R_SNUB'));
    assert.ok(ascCombo.includes('D_CLMP1') && ascCombo.includes(expectedDiode) && !ascCombo.includes('R_SNUB'));
    assert.ok(plecsCombo.plecsText.includes('D_RCD') && !plecsCombo.plecsText.includes('R_SNUB'));
    assert.deepEqual(findQspiceComponentOverlaps(qspCombo.qschContent), []);
    assert.deepEqual(findQspiceWirePinCollisions(qspCombo.qschContent), []);
    assert.deepEqual(findQspiceUnnamedWireNets(qspCombo.qschContent), []);
    assert.deepEqual(findPlecsBlockOverlaps(plecsCombo.plecsText, 55, 55), []);
  }
});

test('Official Infineon L0 SPICE models, 25C Rds(on) calibration, 4-pin Kelvin wiring, and QSPICE Kelvin layout audits', () => {
  // 1. Official Infineon CoolSiC L0 (4-pin Kelvin) & OptiMOS3 200V L0 (3-pin)
  const imzDev = SEMICONDUCTOR_DATABASE.find((d) => d.id === 'IMZA65R027M1H')!;
  const imbDev = SEMICONDUCTOR_DATABASE.find((d) => d.id === 'IMBG65R022M1H')!;
  const ippDev = SEMICONDUCTOR_DATABASE.find((d) => d.id === 'IPP110N20N3')!;

  const imzModel = generateManufacturerMosfetSubckt(imzDev, 1);
  assert.equal(imzModel.hasKelvinPin, true);
  assert.equal(imzModel.pinOrder, 'd g s s_k');
  assert.equal(imzModel.compat3PinSubcktName, 'IMZA65R027M1H_3PIN');
  assert.ok(imzModel.spiceText.includes('.SUBCKT IMZA65R027M1H d g s s_k'));
  assert.ok(imzModel.spiceText.includes('.SUBCKT IMZA65R027M1H_3PIN d g s'));
  assert.ok(imzModel.spiceText.includes('.SUBCKT  tech_sicmos_L0'));
  assert.ok(imzModel.spiceText.includes('.SUBCKT IMZA65R027M1H_L0 drain gate source source_k'));

  const imbModel = generateManufacturerMosfetSubckt(imbDev, 2);
  assert.equal(imbModel.hasKelvinPin, true);
  assert.equal(imbModel.subcktName, 'IMBG65R022M1H_X2');
  assert.ok(imbModel.spiceText.includes('.SUBCKT IMBG65R022M1H_X2 d g s s_k'));
  assert.ok(imbModel.spiceText.includes('.SUBCKT IMBG65R022M1H_L0 drain gate source source_k'));
  assert.ok(imbModel.spiceText.includes('X_P1 d g s s_k IMBG65R022M1H_L0'));
  assert.ok(imbModel.spiceText.includes('X_P2 d g s s_k IMBG65R022M1H_L0'));
  assert.ok(imbModel.spiceText.includes('x2 parallel'));

  const ippModel = generateManufacturerMosfetSubckt(ippDev, 2);
  assert.equal(ippModel.hasKelvinPin, false);
  assert.equal(ippModel.pinOrder, 'd g s');
  assert.equal(ippDev.Rg_int_Ohm, 2.3);
  assert.ok(ippModel.spiceText.includes('.SUBCKT IPP110N20N3_X2 d g s'));
  assert.ok(ippModel.spiceText.includes('.SUBCKT IPP110N20N3_L0 drain gate source'));
  assert.ok(ippModel.spiceText.includes('DMOS') && ippModel.spiceText.includes('MVDR'));
  assert.ok(ippModel.spiceText.includes('X_P1 d g s IPP110N20N3_L0') && ippModel.spiceText.includes('X_P2 d g s IPP110N20N3_L0'));

  // 2. Generic SPICE3 Level=3 MOSFETs have accurate 25C Rds(on) and non-zero Cgd without VDMOS
  const c3mDev = SEMICONDUCTOR_DATABASE.find((d) => d.id === 'C3M0040120K')!;
  const c3mModel = generateManufacturerMosfetSubckt(c3mDev, 1);
  assert.equal(c3mModel.hasKelvinPin, true);
  assert.ok(c3mModel.spiceText.includes('NMOS(') && c3mModel.spiceText.includes('LEVEL=3'));
  assert.ok(c3mModel.spiceText.includes('VTO=2.50'));
  assert.ok(c3mModel.spiceText.includes('Target Rds(on) @ 25C'));
  assert.ok(!c3mModel.spiceText.includes('VDMOS('));

  // 3. SPICE .cir netlist wires 4-pin Kelvin gate returns when kelvinSourcePri is true vs shorted when false
  const baseDc = DCDC_PRESETS[0].state;
  const resBaseDc = solveDcDcDesign(baseDc);
  const cirKelvinOn = generateDcDcSpiceNetlist({ ...baseDc, kelvinSourcePri: true }, resBaseDc);
  assert.ok(cirKelvinOn.includes('XQ1 vin_pos g_q1 sw_a sk_q1 IMZA65R027M1H'));
  assert.ok(cirKelvinOn.includes('V_G1 g_q1_drv sk_q1'));
  assert.ok(cirKelvinOn.includes('R_G1 g_q1_drv g_q1 4.7'));
  assert.ok(cirKelvinOn.includes('B_G3 g_q3_drv sk_q3'));

  const cirKelvinOff = generateDcDcSpiceNetlist({ ...baseDc, kelvinSourcePri: false }, resBaseDc);
  assert.ok(cirKelvinOff.includes('XQ1 vin_pos g_q1 sw_a sw_a IMZA65R027M1H'));
  assert.ok(cirKelvinOff.includes('XQ2 sw_a g_q2 0 0 IMZA65R027M1H'));

  // 4. QSPICE native, _cblock, and combined schematics have zero collisions/unnamed nets with 4-pin Kelvin devices
  const kelvinDcVariants: DcDcDesignState[] = [
    { ...baseDc, clampVariant: 'active-clamp' },
    { ...DCDC_PRESETS.find((p) => p.id === 'psfb-2ph-6k6-cdr-2p2z')!.state, clampVariant: 'active-clamp' },
    { ...DCDC_PRESETS[3].state, topology: 'llc-hb' },
    { ...baseDc, secDeviceId: 'IMZA65R027M1H', rectMode: 'sync-fet' },
  ];
  for (const st of kelvinDcVariants) {
    const r = solveDcDcDesign(st);
    const b = generateDcDcQspiceBundle(st, r);
    assert.ok(b.qschContent.includes('NMOS_KELVIN'), `Expected NMOS_KELVIN in ${st.topology}`);
    assert.deepEqual(findQspiceComponentOverlaps(b.qschContent), [], `DC QSPICE overlaps (${st.topology})`);
    assert.deepEqual(findQspiceWirePinCollisions(b.qschContent), [], `DC QSPICE pin collisions (${st.topology})`);
    assert.deepEqual(findQspiceUnnamedWireNets(b.qschContent), [], `DC QSPICE unnamed nets (${st.topology})`);
    assert.deepEqual(findQspiceComponentOverlaps(b.cblockQschContent), [], `DC cblock overlaps (${st.topology})`);
    assert.deepEqual(findQspiceWirePinCollisions(b.cblockQschContent), [], `DC cblock pin collisions (${st.topology})`);
    assert.deepEqual(findQspiceUnnamedWireNets(b.cblockQschContent), [], `DC cblock unnamed nets (${st.topology})`);
  }

  for (const acPreset of ACDC_PRESETS) {
    const acSt: AcDcDesignState = { ...acPreset.state, fastSwitchId: 'IMZA65R027M1H' };
    const acR = solveAcDcDesign(acSt);
    const acB = generateAcDcQspiceBundle(acSt, acR);
    assert.ok(acB.qschContent.includes('NMOS_KELVIN'), `Expected NMOS_KELVIN in ${acSt.topology}`);
    assert.deepEqual(findQspiceComponentOverlaps(acB.qschContent), [], `AC QSPICE overlaps (${acSt.topology})`);
    assert.deepEqual(findQspiceWirePinCollisions(acB.qschContent), [], `AC QSPICE pin collisions (${acSt.topology})`);
    assert.deepEqual(findQspiceUnnamedWireNets(acB.qschContent), [], `AC QSPICE unnamed nets (${acSt.topology})`);
    assert.deepEqual(findQspiceComponentOverlaps(acB.cblockQschContent), [], `AC cblock overlaps (${acSt.topology})`);
    assert.deepEqual(findQspiceWirePinCollisions(acB.cblockQschContent), [], `AC cblock pin collisions (${acSt.topology})`);
    assert.deepEqual(findQspiceUnnamedWireNets(acB.cblockQschContent), [], `AC cblock unnamed nets (${acSt.topology})`);
  }

  const combB = generateCombinedSystemQspiceBundle(ACDC_PRESETS[0].state, solveAcDcDesign(ACDC_PRESETS[0].state), baseDc, resBaseDc, true);
  assert.ok(combB.cirContent.includes('XQ1 v_dc g_q1 sw_a sk_q1 IMZA65R027M1H'));
  assert.deepEqual(findQspiceComponentOverlaps(combB.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(combB.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(combB.qschContent), []);
});

test('Verbatim manufacturer Infineon L0 SPICE models preserved unmodified with deduplication & external QSPICE convergence hardening', () => {
  const imzDev = SEMICONDUCTOR_DATABASE.find((d) => d.id === 'IMZA65R027M1H')!;
  const imbDev = SEMICONDUCTOR_DATABASE.find((d) => d.id === 'IMBG65R022M1H')!;
  const ippDev = SEMICONDUCTOR_DATABASE.find((d) => d.id === 'IPP110N20N3')!;

  for (const dev of [imzDev, imbDev]) {
    const m = generateManufacturerMosfetSubckt(dev, 1);
    assert.ok(m.spiceText.includes('.SUBCKT  tech_sicmos_L0  dd  g  s   PARAMS:'), `${dev.id} keeps verbatim tech_sicmos_L0`);
    assert.ok(m.spiceText.includes('Maux   g2      c    a    a   sw'), `${dev.id} keeps verbatim Maux`);
    assert.ok(m.spiceText.includes('Eaux   c       a    d2    g2   {Eaux}'), `${dev.id} keeps verbatim Eaux`);
    assert.ok(m.spiceText.includes('.PARAM RDIBL1=500G RDIBL2=3G'), `${dev.id} keeps verbatim RDIBL1/RDIBL2`);
    assert.ok(m.spiceText.includes('Rsskcon source_k sk1  1.0'), `${dev.id} keeps verbatim Rsskcon`);
    assert.ok(!m.spiceText.includes('C_GDMIN'), `${dev.id} must not replace manufacturer Cgd network`);
  }

  const ipp = generateManufacturerMosfetSubckt(ippDev, 1);
  assert.ok(ipp.spiceText.includes('.SUBCKT IPP110N20N3_L0 drain gate source'), 'IPP110N20N3 keeps L0 subckt');
  assert.ok(ipp.spiceText.includes('.MODEL DMOS NMOS ( KP=330.6  VTO=3.9  THETA=0  VMAX=1.5e5  ETA=0.004  LEVEL=3)'));
  assert.ok(ipp.spiceText.includes('Rlg    gate   g1   1.0') && ipp.spiceText.includes('Rld    drain  d1   1.0') && ipp.spiceText.includes('Rls    source s1   1.0'), 'IPP110N20N3 damps Lg/Ld/Ls with 1.0 Ohm');
  assert.ok(ipp.spiceText.includes('.MODEL     DGD_S  D(') && ipp.spiceText.includes('R_DG_DC g2   d2    10Meg'), 'IPP110N20N3 uses smooth DGD_S Cgd + DC convergence bleed');

  // Shared tech_sicmos_L0 is deduplicated cleanly when primary and secondary both use CoolSiC 650V
  const deduped = dedupeSpiceSubcktBlocks([
    generateManufacturerMosfetSubckt(imzDev, 1).spiceText,
    generateManufacturerMosfetSubckt(imbDev, 1).spiceText,
  ]).join('\n');
  assert.equal(deduped.match(/\.SUBCKT\s+tech_sicmos_L0\b/g)?.length, 1);
  assert.ok(deduped.includes('.SUBCKT IMZA65R027M1H_L0'));
  assert.ok(deduped.includes('.SUBCKT IMBG65R022M1H_L0'));

  for (const preset of DCDC_PRESETS) {
    const res = solveDcDcDesign(preset.state);
    const qsp = generateDcDcQspiceBundle(preset.state, res);
    const cir = generateDcDcSpiceNetlist(preset.state, res);
    const asc = generateDcDcLtspiceAsc(preset.state, res);

    assert.ok(qsp.qschContent.includes('R_G1') && qsp.qschContent.includes('R_G2'), `${preset.id} .qsch has external series R_G1/R_G2`);
    assert.ok(qsp.cblockQschContent.includes('R_G1') && qsp.cblockQschContent.includes('R_G2'), `${preset.id} _cblock.qsch has external series R_G1/R_G2`);
    assert.ok(qsp.qschContent.includes('C_SWA') && qsp.qschContent.includes('C_SWB'), `${preset.id} .qsch includes C_SWA/C_SWB switch-node parasitics`);
    assert.ok(!qsp.qschContent.includes('cshunt='), `${preset.id} .qsch omits cshunt so CoolSiC RDIBL1/2 nodes stay uncorrupted`);
    assert.ok(!qsp.cblockQschContent.includes('cshunt='), `${preset.id} _cblock.qsch omits cshunt`);
    assert.ok(qsp.qschContent.includes('reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7'), `${preset.id} .qsch enables Gear convergence options`);
    assert.ok(qsp.cblockQschContent.includes('reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7'), `${preset.id} _cblock.qsch enables Gear convergence options`);
    assert.ok(qsp.qschContent.includes('V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0'), `${preset.id} .qsch zeroes tank nodes in .ic`);
    assert.ok(qsp.cblockQschContent.includes('V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0'), `${preset.id} _cblock.qsch zeroes tank nodes in .ic`);
    assert.ok(qsp.cppContent.includes('last_sample_idx') && qsp.cppContent.includes('pwm_trapezoid') && qsp.cppContent.includes('Trunc'), `${preset.id} _ctrl.cpp is rejected-step-safe with trapezoidal edges & edge-aware Trunc`);
    assert.ok(cir.includes('R_G1 g_q1_drv g_q1 4.7'), `${preset.id} .cir has external series R_G1`);
    assert.ok(cir.includes('C_SWA sw_a 0 100p') && cir.includes('C_SWB sw_b 0 100p'), `${preset.id} .cir includes C_SWA/C_SWB`);
    assert.ok(!cir.includes('cshunt='), `${preset.id} .cir omits cshunt`);
    assert.ok(cir.includes('reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7'), `${preset.id} .cir enables Gear convergence options`);
    assert.ok(cir.includes('V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0'), `${preset.id} .cir zeroes tank nodes in .ic`);
    assert.ok(asc.includes('PULSE(0 {VGS_DRV}'), `${preset.id} .asc uses parameterized {VGS_DRV}`);
    assert.ok(asc.includes('C_SWA') && asc.includes('C_SWB'), `${preset.id} .asc includes C_SWA/C_SWB`);
    assert.ok(!asc.includes('cshunt=') && asc.includes('method=gear trtol=7') && asc.includes('V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0'), `${preset.id} .asc enables Gear without cshunt + tank .ic`);
    if (!res.isLLC) {
      assert.ok(qsp.qschContent.includes('tanh(60*('), `${preset.id} .qsch uses sharp tanh(60) PSFB phase-shift gates`);
      assert.ok(qsp.qschContent.includes('B_EA') && qsp.qschContent.includes('R_IOUT_SNS'), `${preset.id} .qsch uses real Type-II/III EA + R_IOUT_SNS inner loop`);
      assert.ok(cir.includes('B_DCMD') && cir.includes('B_G3') && cir.includes('B_EA') && cir.includes('R_IOUT_SNS'), `${preset.id} .cir uses closed-loop PSFB + real EA + R_IOUT_SNS`);
      assert.ok(asc.includes('B_DCMD') && asc.includes('B_G3') && asc.includes('B_EA') && asc.includes('R_IOUT_SNS'), `${preset.id} .asc uses closed-loop PSFB + real EA + R_IOUT_SNS`);
    }
    if (preset.state.rectMode === 'sync-fet') {
      assert.ok(qsp.qschContent.includes('R_GSR1') && qsp.qschContent.includes('R_GSR2'), `${preset.id} .qsch has external series R_GSR1/2`);
      assert.ok(qsp.qschContent.includes('R_SENSE_P') && qsp.qschContent.includes('C_SENSE_P'), `${preset.id} .qsch has RC sense filter on B_GSR inputs`);
      assert.ok(qsp.qschContent.includes('tanh(120*(') && qsp.qschContent.includes('-0.010))'), `${preset.id} .qsch uses chatter-free V_SD SR gate drive tanh(120*(...-0.010))`);
      assert.ok(cir.includes('R_GSR1 gsr1_drv gsr1 4.7') && cir.includes('R_SENSE_P') && cir.includes('tanh(120*('), `${preset.id} .cir has external series R_GSR1 + RC sense filter + tanh(120)`);
      assert.ok(asc.includes('R_SENSE_P') && asc.includes('C_SENSE_P') && asc.includes('tanh(120*(') && asc.includes('-0.010))'), `${preset.id} .asc uses RC sense filter + tanh(120*(...-0.010)) SR gate drive`);
    }
    assert.deepEqual(findQspiceComponentOverlaps(qsp.qschContent), [], `${preset.id} .qsch zero overlaps`);
    assert.deepEqual(findQspiceWirePinCollisions(qsp.qschContent), [], `${preset.id} .qsch zero wire-pin collisions`);
    assert.deepEqual(findQspiceUnnamedWireNets(qsp.qschContent), [], `${preset.id} .qsch zero unnamed nets`);
    assert.deepEqual(findQspiceComponentOverlaps(qsp.cblockQschContent), [], `${preset.id} _cblock zero overlaps`);
    assert.deepEqual(findQspiceWirePinCollisions(qsp.cblockQschContent), [], `${preset.id} _cblock zero wire-pin collisions`);
    assert.deepEqual(findQspiceUnnamedWireNets(qsp.cblockQschContent), [], `${preset.id} _cblock zero unnamed nets`);
  }

  // Real manufacturer clamp diode selection across voltage classes + deduplication when both match C4D05120A
  const psfb400Res = solveDcDcDesign(DCDC_PRESETS[0].state);
  assert.equal(psfb400Res.priClampDiode.mpn, 'IDH06G65C6');
  assert.equal(psfb400Res.secRcdDiode.mpn, 'MBRS3200T3G');

  const hvState: DcDcDesignState = {
    ...DCDC_PRESETS[2].state, // Vin_max=820V, Vout=400V -> both Pri & Sec RCD select C4D05120A
    clampVariant: 'pri-diode-clamp',
    secRcdClampEnabled: true,
  };
  const hvRes = solveDcDcDesign(hvState);
  assert.equal(hvRes.priClampDiode.mpn, 'C4D05120A');
  assert.equal(hvRes.secRcdDiode.mpn, 'C4D05120A');
  const hvQsp = generateDcDcQspiceBundle(hvState, hvRes);
  const hvCir = generateDcDcSpiceNetlist(hvState, hvRes);
  assert.equal(hvQsp.libContent.match(/\.MODEL C4D05120A\b/g)?.length, 1);
  assert.equal(hvCir.match(/\.MODEL C4D05120A\b/g)?.length, 1);

  // Si SR vs SiC SR drive voltage & non-overlapping D_CLMP2/B_DCMD/B_G3/B_G4 coordinates
  const psfb0Qsp = generateDcDcQspiceBundle(DCDC_PRESETS[0].state, psfb400Res);
  assert.ok(psfb0Qsp.qschContent.includes('V=10*0.5*(1+tanh(120*('), 'Si SR IPP110N20N3 uses 10V gate drive');
  assert.ok(psfb0Qsp.qschContent.includes('«component (1800,400)'), 'D_CLMP2 placed on 100/200-unit snap grid at x=1800 clear of R_ISNS/sw_b');
  assert.ok(psfb0Qsp.qschContent.includes('«component (-10600,-2800)'), 'B_DCMD placed at x=-10600');
  assert.ok(psfb0Qsp.qschContent.includes('«component (-3400,-2800)'), 'B_G3 placed at x=-3400 clear of B_DCMD');
  assert.ok(psfb0Qsp.qschContent.includes('«component (-10600,-4200)'), 'B_G4 placed at x=-10600');
  const sicSrRes = solveDcDcDesign(DCDC_PRESETS[1].state);
  const sicSrQsp = generateDcDcQspiceBundle(DCDC_PRESETS[1].state, sicSrRes);
  assert.ok(sicSrQsp.qschContent.includes('V=15*0.5*(1+tanh(120*('), 'SiC SR SCTW90N65G2V uses 15V gate drive');
});

test('Combined & AC-DC QSPICE/SPICE/LTspice exports carry Gear solver options without cshunt, tank .ic zeroing, and Rsense normalization', () => {
  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);

  const acQsp = generateAcDcQspiceBundle(acState, acRes, 20);
  const acCir = generateAcDcSpiceNetlist(acState, acRes, 20);
  const acAsc = generateAcDcLtspiceAsc(acState, acRes, 20);
  assert.ok(acQsp.qschContent.includes('method=gear trtol=7') && !acQsp.qschContent.includes('cshunt='));
  assert.ok(acQsp.cblockQschContent.includes('method=gear trtol=7') && !acQsp.cblockQschContent.includes('cshunt='));
  assert.ok(acCir.includes('method=gear trtol=7') && !acCir.includes('cshunt='));
  assert.ok(acAsc.includes('method=gear trtol=7') && !acAsc.includes('cshunt='));

  const combQsp = generateCombinedSystemQspiceBundle(acState, acRes, dcState, dcRes, true, 20);
  const combCir = generateCombinedSystemSpiceNetlist(acState, acRes, dcState, dcRes, true, 20);
  const combAsc = generateCombinedSystemLtspiceAsc(acState, acRes, dcState, dcRes, true, 20);
  assert.ok(combQsp.qschContent.includes('V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0'));
  assert.ok(combQsp.qschContent.includes('method=gear trtol=7') && !combQsp.qschContent.includes('cshunt='));
  assert.ok(combCir.includes('V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0'));
  assert.ok(combCir.includes('B_DCMD') && combCir.includes('method=gear trtol=7') && !combCir.includes('cshunt='));
  assert.ok(combAsc.includes('{TDEAD_DC}') && combAsc.includes('{D_INIT_DC}') && combAsc.includes('method=gear trtol=7'));
  assert.ok(combAsc.includes('V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0'));

  const clamped = normalizeImportedDcDcState({ Rsense_mOhm: -5, Vgs_drive_V: 99 });
  assert.equal(clamped.Rsense_mOhm, 0.5);
  assert.equal(clamped.Vgs_drive_V, 22);
  const clampedHi = normalizeImportedDcDcState({ Rsense_mOhm: 999, Vgs_drive_V: 1 });
  assert.equal(clampedHi.Rsense_mOhm, 200);
  assert.equal(clampedHi.Vgs_drive_V, 5);
});

test('Older JSON project imports normalize legacy fields and produce clean QSPICE exports', () => {
  const fallback = {
    dcdcState: DCDC_PRESETS[0].state,
    acdcState: ACDC_PRESETS[0].state,
    inductorConfigs: {},
    capacitorConfigs: {},
    systemLink: {
      outputMode: 'dcdc-only' as const,
      linkBusVoltage: false,
      linkLoadPower: false,
      sharedMcu: true,
    },
  };

  // Legacy v1 DC-DC export with mismatched secDeviceId, legacy clampVariant, invalid coreId, and NaN turns
  const legacyV1 = JSON.stringify({
    domain: 'dc-dc-isolated',
    state: {
      presetName: 'Old 1kW PSFB JSON',
      Vin_nom_V: 400,
      Vout_V: 48,
      Pout_W: 1000,
      rectMode: 'sync-fet',
      secDeviceId: 'C4D20120D', // mismatched Schottky ID from older schema
      clampVariant: 'sec-rcd-clamp',
      coreId: 'nonexistent-legacy-core',
      Llk_uH: 36.9,
      deadTime_ns: 225,
    },
  });

  const parsedV1 = parseImportedProjectJson(legacyV1, fallback);
  assert.equal(parsedV1.ok, true);
  if (!parsedV1.ok) return;
  assert.equal(parsedV1.project.dcdcState.secDeviceId, DCDC_PRESETS[0].state.secDeviceId);
  assert.equal(parsedV1.project.dcdcState.secRcdClampEnabled, true);
  assert.equal(parsedV1.project.dcdcState.coreId, DCDC_PRESETS[0].state.coreId);
  assert.equal(parsedV1.project.dcdcState.Llk_uH, 36.9);

  const res = solveDcDcDesign(parsedV1.project.dcdcState);
  const bundle = generateDcDcQspiceBundle(parsedV1.project.dcdcState, res);
  assert.ok(!bundle.qschContent.includes('V_SAW'), 'Imported old JSON exports modern carrier without V_SAW');
  assert.ok(bundle.qschContent.includes('V=10*0.5*(1+tanh(120*('), 'Imported old JSON exports 10V Si SR gate drive');
  assert.deepEqual(findQspiceComponentOverlaps(bundle.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(bundle.qschContent), []);
});

test('Auto-Optimizer solves edge operating points (400V->67.2V 1kW 65kHz, 400V->120V, 400V->48V 500W, 800V->48V, LLC-FB, 240V->400V 500W AC-DC) cleanly', () => {
  const baseAc = ACDC_PRESETS[0].state;
  const baseAcRes = solveAcDcDesign(baseAc);
  const baseDc = DCDC_PRESETS[0].state;
  const baseDcRes = solveDcDcDesign(baseDc);

  const zeroAlertCases: Array<{ name: string; patch: Partial<DcDcDesignState> }> = [
    { name: '400V->67.2V 1kW 65kHz PSFB', patch: { Vin_nom_V: 400, Vout_V: 67.2, Pout_W: 1000, fsw_kHz: 65 } },
    { name: '400V->120V 2kW 80kHz PSFB', patch: { Vin_nom_V: 400, Vout_V: 120, Pout_W: 2000, fsw_kHz: 80 } },
    { name: '400V->48V 500W 100kHz Light-Load', patch: { Vin_nom_V: 400, Vout_V: 48, Pout_W: 500, fsw_kHz: 100 } },
    { name: '400V->67.2V 1kW 65kHz LLC-FB', patch: { Vin_nom_V: 400, Vout_V: 67.2, Pout_W: 1000, fsw_kHz: 65, topology: 'llc-fb' } },
  ];

  for (const c of zeroAlertCases) {
    const cand = { ...baseDc, ...c.patch };
    const { nextState } = optimizeDcDcUnlocked(baseDc, cand, null, DCDC_DEFAULT_LOCKS);
    const res = solveDcDcDesign(nextState);
    const alerts = evaluateDesignAlerts({
      dcdcState: nextState,
      dcdcRes: res,
      acdcState: baseAc,
      acdcRes: baseAcRes,
    }).all.filter((a) => a.domain === 'dcdc');
    assert.equal(
      alerts.length,
      0,
      `Expected 0 DC-DC alerts for ${c.name}, got: ${alerts.map((a) => `${a.severity}:${a.id}`).join(', ')}`
    );
  }

  // 800V -> 48V 5kW with priDeviceId unlocked picks 1200V SiC and keeps 0 Danger alerts & <90% duty
  const hvCand = { ...baseDc, Vin_nom_V: 800, Vin_min_V: 720, Vin_max_V: 860, Vout_V: 48, Pout_W: 5000, fsw_kHz: 70 };
  const hvOpt = optimizeDcDcUnlocked(baseDc, hvCand, null, { ...DCDC_DEFAULT_LOCKS, priDeviceId: false });
  const hvRes = solveDcDcDesign(hvOpt.nextState);
  const hvPri = SEMICONDUCTOR_DATABASE.find((d) => d.id === hvOpt.nextState.priDeviceId)!;
  assert.ok(hvPri.Vds_max_V >= 1200, `Expected >=1200V primary switch for 800V bus, got ${hvPri.id}`);
  assert.ok(hvRes.D_applied_max <= 0.91, `Expected D_applied_max <= 0.91, got ${hvRes.D_applied_max}`);
  const hvDangers = evaluateDesignAlerts({
    dcdcState: hvOpt.nextState,
    dcdcRes: hvRes,
    acdcState: baseAc,
    acdcRes: baseAcRes,
  }).danger.filter((a) => a.domain === 'dcdc');
  assert.equal(hvDangers.length, 0);

  // AC-DC light load 240V -> 400V 500W solves with 0 AC-DC alerts
  const acLightCand = { ...baseAc, Vac_rms_V: 240, Vdc_bus_V: 400, Pout_W: 500, topology: '1ph-totem-pfc' as const };
  const acLightOpt = optimizeAcDcUnlocked(baseAc, acLightCand, null, ACDC_DEFAULT_LOCKS);
  const acLightRes = solveAcDcDesign(acLightOpt.nextState);
  const acAlerts = evaluateDesignAlerts({
    acdcState: acLightOpt.nextState,
    acdcRes: acLightRes,
    dcdcState: baseDc,
    dcdcRes: baseDcRes,
  }).all.filter((a) => a.domain === 'acdc');
  assert.equal(acAlerts.length, 0, `Expected 0 AC-DC alerts, got: ${acAlerts.map((a) => a.id).join(', ')}`);
});

test('Lock & turnsRatio sync isolation: locked turnsRatio_n, Np_turns, Ns_turns, and protectedKeys are never overwritten', () => {
  const base = DCDC_PRESETS[0].state;

  // 1. syncDcdcTurnsRatioState with turnsRatio_n locked does not overwrite turnsRatio_n on Np_turns edit
  const ratioLocked = syncDcdcTurnsRatioState(
    { Np_turns: 44 },
    { ...base, Np_turns: 44, turnsRatio_n: 5.5 },
    'Np_turns',
    { turnsRatio_n: true, Np_turns: false, Ns_turns: false }
  );
  assert.equal(ratioLocked.turnsRatio_n, 5.5, 'Locked turnsRatio_n must stay unchanged');
  assert.equal(ratioLocked.Np_turns, 44);
  assert.equal(ratioLocked.Ns_turns, 8);

  // 2. syncDcdcTurnsRatioState with both Np & Ns locked keeps both untouched when turnsRatio_n is edited
  const turnsBothLocked = syncDcdcTurnsRatioState(
    { turnsRatio_n: 4.5 },
    { ...base, Np_turns: 50, Ns_turns: 8, turnsRatio_n: 4.5 },
    'turnsRatio_n',
    { Np_turns: true, Ns_turns: true, turnsRatio_n: false }
  );
  assert.equal(turnsBothLocked.Np_turns, 50);
  assert.equal(turnsBothLocked.Ns_turns, 8);
  assert.equal(turnsBothLocked.turnsRatio_n, 4.5);

  // 3. optimizeDcDcUnlocked respects locked turnsRatio_n even when user edited Np_turns
  const optLockedRatio = optimizeDcDcUnlocked(
    base,
    { ...base, Np_turns: 46, turnsRatio_n: 6.25 },
    'Np_turns',
    { ...DCDC_DEFAULT_LOCKS, turnsRatio_n: true, Np_turns: false, Ns_turns: false }
  );
  assert.equal(optLockedRatio.nextState.turnsRatio_n, 6.25, 'Locked turnsRatio_n must not be overwritten after Np_turns edit');
  assert.equal(optLockedRatio.nextState.Np_turns, 46, 'changedKey Np_turns must stay preserved');

  // 4. protectedKeys preserves multi-key patch fields even when unlocked
  const optProtected = optimizeDcDcUnlocked(
    base,
    { ...base, Co_uF: 333, ESR_Co_mOhm: 9.5 },
    'Co_uF',
    DCDC_DEFAULT_LOCKS,
    ['Co_uF', 'ESR_Co_mOhm']
  );
  assert.equal(optProtected.nextState.Co_uF, 333);
  assert.equal(optProtected.nextState.ESR_Co_mOhm, 9.5);
});

test('Output voltage ripple limit model (Vout_ripple_max_pct), ESR-aware auto-optimizer sizing, lock isolation, alert & AI patch', () => {
  const base = DCDC_PRESETS[0].state;
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);

  // 1. Tight ripple limit (0.2% of 48V = 96 mVpp) flags high-ESR undersized filter and triggers dcdc-vout-ripple-exceeded
  const tightState: DcDcDesignState = {
    ...base,
    Co_uF: 200,
    ESR_Co_mOhm: 15,
    Vout_ripple_max_pct: 0.2,
  };
  const tightRes = solveDcDcDesign(tightState);
  assert.equal(tightRes.Vout_ripple_max_pct, 0.2);
  assert.ok(Math.abs(tightRes.Vout_ripple_max_mVpp - 96) < 0.2);
  assert.equal(tightRes.Vout_ripple_ok, false);

  const alertSummary = evaluateDesignAlerts({
    dcdcState: tightState,
    dcdcRes: tightRes,
    acdcState,
    acdcRes,
  });
  const ripAlert = alertSummary.all.find((a) => a.id === 'dcdc-vout-ripple-exceeded');
  assert.ok(ripAlert, 'Expected dcdc-vout-ripple-exceeded alert when ripple exceeds Vout_ripple_max_pct');
  assert.ok(ripAlert.fixes && ripAlert.fixes.length >= 1 && ripAlert.fixes[0].dcdcPatch);

  // 2. Unlocked ESR-aware auto-optimizer sizes Co_uF / ESR_Co_mOhm / Lo_uH so Vout_ripple_ok passes
  const optRip = optimizeDcDcUnlocked(
    tightState,
    tightState,
    'Vout_ripple_max_pct',
    { ...DCDC_DEFAULT_LOCKS, Co_uF: false, ESR_Co_mOhm: false, Lo_uH: false, Vout_ripple_max_pct: true }
  );
  const optRes = solveDcDcDesign(optRip.nextState);
  assert.equal(optRip.nextState.Vout_ripple_max_pct, 0.2, 'Locked Vout_ripple_max_pct must stay fixed');
  assert.equal(optRes.Vout_ripple_ok, true, `Expected optimizer to satisfy 0.2% ripple limit, got ${optRes.Vout_ripple_mVpp} mVpp > ${optRes.Vout_ripple_max_mVpp} mVpp`);

  // 3. Locked Co_uF/ESR_Co_mOhm prevents optimizer from overwriting them even under tight ripple
  const optLockedCap = optimizeDcDcUnlocked(
    tightState,
    tightState,
    'Pout_W',
    { ...DCDC_DEFAULT_LOCKS, Co_uF: true, ESR_Co_mOhm: true, Lo_uH: true }
  );
  assert.equal(optLockedCap.nextState.Co_uF, 200);
  assert.equal(optLockedCap.nextState.ESR_Co_mOhm, 15);

  // 4. AI Tool Registry accepts Vout_ripple_max_pct patch cleanly
  const session = createAiToolSession({ dcdcState: base, acdcState });
  const toolRes = session.executeTool('simulate_dcdc_patch', {
    patch: { Vout_ripple_max_pct: 0.35 },
    commit: true,
    reason: 'Tighten output voltage ripple limit',
  });
  assert.equal(toolRes.committed, true);
  assert.equal(session.getWorkingState().dcdcState.Vout_ripple_max_pct, 0.35);
});

test('Closed-loop PSFB current-mode (PCMC/ACMC) vs VMC (Type-III/2P2Z) compensator scaling & R_IOUT_SNS inner loop across QSPICE, SPICE .cir, and LTspice .asc', () => {
  const base = DCDC_PRESETS[0].state;

  // 1. PCMC (Op-Amp) -> R_IOUT_SNS inner current loop + B_EA/R_EA_P/C_EA_P/R_EA_OUT + R_COMP_2/C_COMP_1/C_COMP_2
  const pcmcState: DcDcDesignState = { ...base, controlType: 'pcmc', type2Architecture: 'opamp' };
  const pcmcRes = solveDcDcDesign(pcmcState);
  const pcmcQsch = generateDcDcQspiceBundle(pcmcState, pcmcRes);
  const pcmcCir = generateDcDcSpiceNetlist(pcmcState, pcmcRes);
  const pcmcAsc = generateDcDcLtspiceAsc(pcmcState, pcmcRes);

  for (const [label, txt] of [
    ['QSPICE', pcmcQsch.qschContent],
    ['SPICE .cir', pcmcCir],
    ['LTspice .asc', pcmcAsc],
  ] as const) {
    assert.ok(txt.includes('R_IOUT_SNS'), `${label} PCMC includes R_IOUT_SNS shunt`);
    assert.ok(txt.includes('v_out_l'), `${label} PCMC includes v_out_l inductor sense node`);
    assert.ok(txt.includes('B_EA') && txt.includes('R_EA_P') && txt.includes('R_EA_OUT'), `${label} PCMC uses buffered Op-Amp EA`);
    assert.ok(txt.includes('R_COMP_2') && txt.includes('C_COMP_1') && txt.includes('C_COMP_2'), `${label} PCMC includes Type-II passive feedback`);
    assert.ok(txt.includes('(V(v_out_l)-V(v_out))*1000.0'), `${label} PCMC B_DCMD senses output inductor current via node voltage difference`);
    assert.ok(txt.includes('R_FB_BOT_VAL=') && txt.includes('{R_FB_BOT_VAL}'), `${label} parameterizes R_FB_BOT on VOUT_REF`);
    assert.ok(!txt.includes('B_ERR'), `${label} must not emit legacy shorted B_ERR`);
  }
  assert.ok(!pcmcCir.includes('limit('), 'SPICE .cir uses portable min(max(...)) instead of limit(...)');

  // 2. VMC (Type-III) -> 0.25-scaled R1/R3 + 4x C3 + V(comp_node)*0.25 modulator + V(lead_mid) = VOUT_REF*0.98 .ic
  const vmcState: DcDcDesignState = { ...base, controlType: 'type-iii' };
  const vmcRes = solveDcDcDesign(vmcState);
  const vmcQsch = generateDcDcQspiceBundle(vmcState, vmcRes);
  const vmcCir = generateDcDcSpiceNetlist(vmcState, vmcRes);
  const vmcAsc = generateDcDcLtspiceAsc(vmcState, vmcRes);

  assert.deepEqual(findQspiceComponentOverlaps(vmcQsch.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(vmcQsch.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(vmcQsch.qschContent), []);
  assert.ok(vmcQsch.qschContent.includes('V=limit(V(comp_node)*0.25,0.08,0.92)'));
  assert.ok(vmcQsch.qschContent.includes('V(lead_mid)={VOUT_REF*0.98}'));
  assert.ok(vmcCir.includes('V=min(max(V(comp_node)*0.25,0.08),0.92)'));
  assert.ok(vmcCir.includes(`V(lead_mid)=${(vmcState.Vout_V * 0.98).toFixed(2)}`));
  assert.ok(vmcAsc.includes('V=limit(V(comp_node)*0.25,0.08,0.92)'));
  assert.ok(vmcAsc.includes(`V(lead_mid)=${(vmcState.Vout_V * 0.98).toFixed(2)}`));
});

test('QSPICE schematic layout audit passes with 0 overlaps/collisions/unnamed nets on Sync-FET RCD & all presets', () => {
  for (const preset of DCDC_PRESETS) {
    const res = solveDcDcDesign(preset.state);
    const qsch = generateDcDcQspiceBundle(preset.state, res);
    assert.deepEqual(
      findQspiceComponentOverlaps(qsch.qschContent),
      [],
      `Expected 0 component overlaps on ${preset.id}`
    );
    assert.deepEqual(
      findQspiceWirePinCollisions(qsch.qschContent),
      [],
      `Expected 0 wire/pin collisions on ${preset.id}`
    );
    assert.deepEqual(
      findQspiceUnnamedWireNets(qsch.qschContent),
      [],
      `Expected 0 unnamed wire nets on ${preset.id}`
    );
  }

  // Exact 400V -> 48V, 1kW, 65kHz Sync-FET + RCD clamp operating point from QSPICE screenshot audit
  const syncRcdState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    Vin_nom_V: 400,
    Vin_min_V: 360,
    Vin_max_V: 420,
    Vout_V: 48,
    Pout_W: 1000,
    fsw_kHz: 65,
    Lo_uH: 38,
    Co_uF: 155,
    Rsense_mOhm: 100,
    turnsRatio_n: 22 / 5,
    txType: 'full-bridge',
    rectMode: 'sync-fet',
    clampVariant: 'sec-rcd-clamp',
    controlType: 'pcmc',
  };
  const syncRcdRes = solveDcDcDesign(syncRcdState);
  const syncRcdQsch = generateDcDcQspiceBundle(syncRcdState, syncRcdRes);
  assert.deepEqual(findQspiceComponentOverlaps(syncRcdQsch.qschContent), []);
  assert.deepEqual(findQspiceWirePinCollisions(syncRcdQsch.qschContent), []);
  assert.deepEqual(findQspiceUnnamedWireNets(syncRcdQsch.qschContent), []);
  assert.deepEqual(findQspiceOffGridSnapItems(syncRcdQsch.qschContent), []);
});

test('QSPICE schematics strictly align to 100-unit snap grid and embed concise V+I .plot directives in .qsch and .cir', () => {
  const assertPlotDirectivesValid = (label: string, qschText: string, cirText?: string) => {
    const plotLines = qschText.split(/\r?\n/).filter((l) => l.includes('.plot '));
    assert.equal(plotLines.length, 3, `Expected 3 concise .plot directives in ${label}, got ${plotLines.length}`);
    const comps = extractQspiceComponents(qschText);
    const compRefs = new Set(comps.map((c) => c.ref));
    const nets = new Set<string>();
    for (const raw of qschText.split(/\r?\n/)) {
      const t = raw.trim();
      const wm = t.match(/^«wire\s+\(-?\d+,-?\d+\)\s+\(-?\d+,-?\d+\)\s+"([^"]*)"»$/);
      if (wm && wm[1]) nets.add(wm[1]);
      const nm = t.match(/^«net\s+\(-?\d+,-?\d+\)\s+\d+\s+\d+\s+\d+\s+"([^"]+)"»$/);
      if (nm) nets.add(nm[1]);
    }
    for (const pl of plotLines) {
      assert.ok(/V\([a-zA-Z0-9_,]+\)/.test(pl), `Plot window must include a voltage trace in ${label}: ${pl.trim()}`);
      assert.ok(/I\([a-zA-Z0-9_]+\)/.test(pl), `Plot window must include a current trace in ${label}: ${pl.trim()}`);
      for (const vm of pl.matchAll(/V\(([a-zA-Z0-9_,]+)\)/g)) {
        for (const net of vm[1].split(',')) {
          assert.ok(nets.has(net), `Plot net V(${net}) missing in ${label}: ${pl.trim()}`);
        }
      }
      for (const im of pl.matchAll(/I\(([a-zA-Z0-9_]+)\)/g)) {
        assert.ok(compRefs.has(im[1]), `Plot current I(${im[1]}) missing in ${label}: ${pl.trim()}`);
      }
    }
    // Clamp diodes must be strictly on 200-unit (and 100-unit) grid so QSPICE dragging always snaps cleanly
    for (const c of comps) {
      if (c.ref.startsWith('D_CLMP') || c.ref.startsWith('D_RCD')) {
        assert.equal(c.x % 200, 0, `${c.ref} x=${c.x} must sit on 200-unit grid in ${label}`);
        assert.equal(c.y % 200, 0, `${c.ref} y=${c.y} must sit on 200-unit grid in ${label}`);
      }
    }
    if (cirText) {
      const cirPlots = cirText.split(/\r?\n/).filter((l) => l.startsWith('.plot '));
      assert.equal(cirPlots.length, 3, `Expected 3 concise .plot lines in ${label} .cir, got ${cirPlots.length}`);
      for (const pl of cirPlots) {
        assert.ok(/V\([a-zA-Z0-9_,]+\)/.test(pl), `.cir plot must include voltage in ${label}: ${pl}`);
        assert.ok(/I\([a-zA-Z0-9_]+\)/.test(pl), `.cir plot must include current in ${label}: ${pl}`);
        for (const vm of pl.matchAll(/V\(([a-zA-Z0-9_,]+)\)/g)) {
          for (const net of vm[1].split(',')) {
            assert.ok(cirText.includes(net), `.cir plot net ${net} missing in ${label}`);
          }
        }
        for (const im of pl.matchAll(/I\(([a-zA-Z0-9_]+)\)/g)) {
          assert.ok(cirText.includes(im[1]), `.cir plot current I(${im[1]}) missing in ${label}`);
        }
      }
    }
  };

  for (const preset of DCDC_PRESETS) {
    const b = generateDcDcQspiceBundle(preset.state, solveDcDcDesign(preset.state));
    assert.deepEqual(findQspiceOffGridSnapItems(b.qschContent), [], `Off-grid items in DC-DC ${preset.id}`);
    assert.deepEqual(findQspiceOffGridSnapItems(b.cblockQschContent), [], `Off-grid items in DC-DC _cblock ${preset.id}`);
    assertPlotDirectivesValid(`DC-DC:${preset.id}`, b.qschContent, b.cirContent);
    assertPlotDirectivesValid(`DC-DC_CB:${preset.id}`, b.cblockQschContent);
  }

  for (const variant of [
    { ...DCDC_PRESETS[0].state, clampVariant: 'active-clamp' as const },
    { ...DCDC_PRESETS[0].state, secClampMode: 'sec-rcd-clamp' as const, secSnubberEnabled: true },
    { ...DCDC_PRESETS[3].state, topology: 'llc-hb' as const },
  ]) {
    const b = generateDcDcQspiceBundle(variant, solveDcDcDesign(variant));
    assert.deepEqual(findQspiceOffGridSnapItems(b.qschContent), [], `Off-grid items in variant ${variant.topology}/${variant.clampVariant}`);
    assertPlotDirectivesValid(`VAR:${variant.topology}`, b.qschContent, b.cirContent);
  }

  for (const preset of ACDC_PRESETS) {
    const b = generateAcDcQspiceBundle(preset.state, solveAcDcDesign(preset.state));
    assert.deepEqual(findQspiceOffGridSnapItems(b.qschContent), [], `Off-grid items in AC-DC ${preset.id}`);
    assert.deepEqual(findQspiceOffGridSnapItems(b.cblockQschContent), [], `Off-grid items in AC-DC _cblock ${preset.id}`);
    assertPlotDirectivesValid(`AC-DC:${preset.id}`, b.qschContent, b.cirContent);
    assertPlotDirectivesValid(`AC-DC_CB:${preset.id}`, b.cblockQschContent);
  }

  const comb = generateCombinedSystemQspiceBundle(
    ACDC_PRESETS[0].state,
    solveAcDcDesign(ACDC_PRESETS[0].state),
    DCDC_PRESETS[1].state,
    solveDcDcDesign(DCDC_PRESETS[1].state)
  );
  assert.deepEqual(findQspiceOffGridSnapItems(comb.qschContent), [], 'Off-grid items in Combined .qsch');
  assertPlotDirectivesValid('COMBINED', comb.qschContent, comb.cirContent);
});

test('Proactive control-loop diagnostics catch oscillation/Nyquist/boost/Rsense faults & 1-click fixes restore health', () => {
  const acdcState = ACDC_PRESETS[0].state;
  const acdcRes = solveAcDcDesign(acdcState);

  // All 4 shipped presets should report optimal control health and 0 dcdc-ctrl-* alerts
  for (const preset of DCDC_PRESETS) {
    const res = solveDcDcDesign(preset.state);
    assert.equal(res.ctrl_design_health, 'optimal', `Preset ${preset.id} should have optimal control health`);
    const alerts = evaluateDesignAlerts({
      dcdcState: preset.state,
      dcdcRes: res,
      acdcState,
      acdcRes,
    });
    const ctrlAlerts = alerts.all.filter((a) => a.id.startsWith('dcdc-ctrl-'));
    assert.equal(
      ctrlAlerts.length,
      0,
      `Expected 0 dcdc-ctrl-* alerts on ${preset.id}, got: ${ctrlAlerts.map((a) => a.id).join(', ')}`
    );
  }

  // 1. Type-II VMC across 2nd-order LC filter requiring >72 deg phase boost + Nyquist violation
  const badVmcState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    controlType: '2p2z',
    fc_target_kHz: 25,
    pm_target_deg: 65,
  };
  const badVmcRes = solveDcDcDesign(badVmcState);
  assert.notEqual(badVmcRes.ctrl_design_health, 'optimal');
  assert.equal(badVmcRes.ctrl_nyquist_ok, false);
  const badVmcAlerts = evaluateDesignAlerts({
    dcdcState: badVmcState,
    dcdcRes: badVmcRes,
    acdcState,
    acdcRes,
  });
  const nyqAlert = badVmcAlerts.all.find((a) => a.id === 'dcdc-ctrl-nyquist-fc');
  const boostAlert = badVmcAlerts.all.find((a) => a.id === 'dcdc-ctrl-2p2z-boost-limit');
  assert.ok(nyqAlert && nyqAlert.fixes && nyqAlert.fixes.length > 0);
  assert.ok(boostAlert && boostAlert.fixes && boostAlert.fixes.length >= 2);

  // Apply 1-click fixes (Type-III VMC + safe fc) and verify recovery
  const fixedVmcState: DcDcDesignState = {
    ...badVmcState,
    ...nyqAlert.fixes[0].dcdcPatch,
    ...boostAlert.fixes[0].dcdcPatch,
  };
  const fixedVmcRes = solveDcDcDesign(fixedVmcState);
  assert.equal(fixedVmcRes.ctrl_nyquist_ok, true);
  assert.equal(fixedVmcRes.ctrl_design_health, 'optimal');

  // 2. Weak current-sense voltage (low Rsense) & insufficient slope compensation
  const weakCsState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    controlType: 'pcmc',
    Rsense_mOhm: 2,
    slopeFactor_mc: 1.0,
  };
  const weakCsRes = solveDcDcDesign(weakCsState);
  assert.notEqual(weakCsRes.ctrl_design_health, 'optimal');
  const weakCsAlerts = evaluateDesignAlerts({
    dcdcState: weakCsState,
    dcdcRes: weakCsRes,
    acdcState,
    acdcRes,
  });
  const csAlert = weakCsAlerts.all.find((a) => a.id === 'dcdc-ctrl-cs-headroom');
  assert.ok(csAlert && csAlert.fixes && csAlert.fixes.length > 0);
  const fixedCsState: DcDcDesignState = {
    ...weakCsState,
    ...csAlert.fixes[0].dcdcPatch,
    slopeFactor_mc: Math.max(1.75, Number(weakCsRes.mc_min_recommended.toFixed(2))),
  };
  const fixedCsRes = solveDcDcDesign(fixedCsState);
  assert.equal(fixedCsRes.ctrl_design_health, 'optimal');
});

test('Passive & EMI capacitor auto-solve, lock preservation, series scaling, and design alerts work across DC-DC & AC-DC', () => {
  const dcState = DCDC_PRESETS[0].state;
  const dcRes = solveDcDcDesign(dcState);
  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);

  // 1. All default DCDC and ACDC hybrid banks must start healthy (status === 'ok')
  for (const p of DCDC_PRESETS) {
    const r = solveDcDcDesign(p.state);
    const cout = solveHybridCapBank(getDefaultHybridCapBank('dcdc-cout', p.state), {
      fsw_kHz: r.fRipple_out_kHz,
      I_hf_rms_A: r.ICo_rms_A,
      V_op_pk_V: p.state.Vout_V * 1.05,
      Tamb_C: p.state.Tamb_C,
    });
    const cin = solveHybridCapBank(getDefaultHybridCapBank('dcdc-cin', p.state), {
      fsw_kHz: p.state.fsw_kHz * 2,
      I_hf_rms_A: (p.state.Pout_W / Math.max(24, p.state.Vin_min_V)) * 0.55,
      V_op_pk_V: p.state.Vin_max_V,
      Tamb_C: p.state.Tamb_C,
    });
    assert.equal(cout.status, 'ok', `Expected default Cout ok for ${p.id}, got ${cout.statusReason}`);
    assert.equal(cin.status, 'ok', `Expected default Cin ok for ${p.id}, got ${cin.statusReason}`);
  }
  for (const p of ACDC_PRESETS) {
    const r = solveAcDcDesign(p.state);
    const cdc = solveHybridCapBank(getDefaultHybridCapBank('acdc-cdc', undefined, p.state), {
      fsw_kHz: r.f_emi_fundamental_kHz,
      f_lf_Hz: p.state.f_line_Hz * 2,
      I_hf_rms_A: r.ICdc_hf_rms_A,
      I_lf_rms_A: r.ICdc_lf_rms_A,
      V_op_pk_V: p.state.Vdc_bus_V * 1.04,
      Tamb_C: p.state.capAmbient_C ?? 45,
    });
    assert.equal(cdc.status, 'ok', `Expected default Cdc ok for ${p.id}, got ${cdc.statusReason}`);
  }

  // 2. Matrix bank solver exposes P_cap/P_rms/P_esr/P_therm & lock-preserving autoSolveCapacitorBank
  const dcdcCaps = extractCircuitCapacitors('dcdc', dcState, dcRes, acState, acRes);
  const coutReq = dcdcCaps.find((c) => c.id === 'dcdc-out-cap')!;
  assert.ok(coutReq && coutReq.recommendedC_uF && coutReq.recommendedC_uF >= 10);
  const lockedSol = solveCapacitorBank(
    coutReq,
    { partId: 'nichicon-pcx1j221', parallelCount: 1, targetC_uF: 440 },
    { targetC_uF: true, partId: true, seriesCount: false, parallelCount: true }
  );
  assert.equal(lockedSol.status, 'critical', 'Under-sized 1P bank should fail stress check');
  assert.ok(lockedSol.P_cap !== undefined && lockedSol.P_rms !== undefined && lockedSol.P_therm !== undefined);

  // Auto-solve while locking partId & targetC_uF should keep both locked and raise P to pass
  const autoUnlockedP = autoSolveCapacitorBank(
    coutReq,
    { partId: 'nichicon-pcx1j221', targetC_uF: 440 },
    { targetC_uF: true, partId: true, seriesCount: false, parallelCount: false }
  );
  assert.equal(autoUnlockedP.nextOverrides.partId, 'nichicon-pcx1j221');
  assert.equal(autoUnlockedP.nextOverrides.targetC_uF, 440);
  assert.ok(autoUnlockedP.sol.parallelCount >= 2 && autoUnlockedP.sol.status === 'ok');

  // 3. Hybrid bank lock-aware auto-solve & design alerts integration
  const badCoutState: DcDcDesignState = {
    ...dcState,
    coutBank: {
      branches: [
        {
          id: 'b-elec',
          label: 'Undersized Elec',
          technology: 'electrolytic',
          qty: 1,
          seriesCount: 1,
          locked: false,
          capEach_uF: 100,
          esrEach_mOhm: 90,
          eslEach_nH: 14,
          vRated_V: 50,
          iRmsEach_A: 1.5,
        },
        {
          id: 'b-locked-mlcc',
          label: 'Locked X7S MLCC',
          technology: 'mlcc',
          qty: 3,
          seriesCount: 1,
          locked: true,
          capEach_uF: 10,
          esrEach_mOhm: 2.2,
          eslEach_nH: 0.9,
          vRated_V: 100,
          iRmsEach_A: 6.0,
        },
      ],
    },
  };
  const badAlerts = evaluateDesignAlerts({
    dcdcState: badCoutState,
    dcdcRes: solveDcDcDesign(badCoutState),
    acdcState: acState,
    acdcRes: acRes,
  });
  const hybAlert = badAlerts.all.find((a) => a.id === 'dcdc-hybrid-cout-alert');
  assert.ok(hybAlert && hybAlert.severity === 'danger', 'Expected dcdc-hybrid-cout-alert danger');
  assert.ok(hybAlert.fixes && hybAlert.fixes.length === 1 && hybAlert.fixes[0].dcdcPatch?.coutBank);

  const solvedBank = hybAlert.fixes[0].dcdcPatch.coutBank!;
  const lockedBranchAfter = solvedBank.branches.find((b) => b.id === 'b-locked-mlcc')!;
  assert.equal(lockedBranchAfter.qty, 3, 'Locked branch qty must be preserved verbatim');
  assert.equal(lockedBranchAfter.capEach_uF, 10, 'Locked branch C_each must be preserved verbatim');
  const healedCout = solveHybridCapBank(solvedBank, {
    fsw_kHz: dcRes.fRipple_out_kHz,
    I_hf_rms_A: dcRes.ICo_rms_A,
    V_op_pk_V: badCoutState.Vout_V * 1.05,
    Tamb_C: badCoutState.Tamb_C,
  });
  assert.equal(healedCout.status, 'ok', `Expected healed hybrid bank ok, got ${healedCout.statusReason}`);
});

test('Output current ripple limit (Iout_ripple_max_pct) & Battery Charger CC/CV wide-Vout solver, auto-optimizer, alerts, AI tools, and project round-trip', () => {
  const acState = ACDC_PRESETS[0].state;
  const acRes = solveAcDcDesign(acState);

  // 1. All 4 baseline DCDC_PRESETS pass default 30% Iout ripple limit
  for (let i = 0; i < DCDC_PRESETS.length; i++) {
    const p = DCDC_PRESETS[i];
    const r = solveDcDcDesign(p.state);
    assert.equal(r.Iout_ripple_ok, true, `Preset #${i} (${p.title}) should pass default Iout ripple limit`);
    assert.ok(r.Iout_ripple_pct > 0 && r.Iout_ripple_pct <= 30.5, `Unexpected Iout_ripple_pct=${r.Iout_ripple_pct}`);
  }

  // 2. Tightening Iout_ripple_max_pct = 8% triggers dcdc-iout-ripple-exceeded with 1-click Lo_uH fix
  const tightIripState: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    Iout_ripple_max_pct: 8,
  };
  const tightIripRes = solveDcDcDesign(tightIripState);
  assert.equal(tightIripRes.Iout_ripple_ok, false, 'Expected Iout_ripple_ok=false at 8% limit');

  const tightAlerts = evaluateDesignAlerts({
    dcdcState: tightIripState,
    dcdcRes: tightIripRes,
    acdcState: acState,
    acdcRes: acRes,
  });
  const iRipAlert = tightAlerts.all.find((a) => a.id === 'dcdc-iout-ripple-exceeded');
  assert.ok(iRipAlert && iRipAlert.fixes && iRipAlert.fixes.length > 0, 'Expected dcdc-iout-ripple-exceeded with guided fix');
  const loFix = iRipAlert.fixes!.find((f) => typeof f.dcdcPatch?.Lo_uH === 'number');
  assert.ok(loFix, 'Expected Lo_uH increase fix');

  const fixedIripState = { ...tightIripState, ...loFix!.dcdcPatch };
  assert.equal(solveDcDcDesign(fixedIripState).Iout_ripple_ok, true, '1-click Lo_uH fix must restore Iout_ripple_ok');

  // 3. Auto-optimizer respects locked Iout_ripple_max_pct and sizes Lo_uH upward, while preserving locked Lo_uH
  const optIrip = optimizeDcDcUnlocked(
    DCDC_PRESETS[0].state,
    { ...DCDC_PRESETS[0].state, Iout_ripple_max_pct: 12 },
    'Iout_ripple_max_pct',
    { ...DCDC_DEFAULT_LOCKS, Iout_ripple_max_pct: true, Lo_uH: false }
  );
  assert.equal(optIrip.nextState.Iout_ripple_max_pct, 12);
  assert.ok(optIrip.nextState.Lo_uH > DCDC_PRESETS[0].state.Lo_uH, 'Auto-optimizer must increase Lo_uH for tighter Iout_ripple_max_pct');
  assert.equal(solveDcDcDesign(optIrip.nextState).Iout_ripple_ok, true, 'Auto-optimized Lo_uH must satisfy Iout_ripple_ok');

  const lockedLoOpt = optimizeDcDcUnlocked(
    DCDC_PRESETS[0].state,
    { ...DCDC_PRESETS[0].state, Iout_ripple_max_pct: 12 },
    'Iout_ripple_max_pct',
    { ...DCDC_DEFAULT_LOCKS, Iout_ripple_max_pct: true, Lo_uH: true }
  );
  assert.equal(lockedLoOpt.nextState.Lo_uH, DCDC_PRESETS[0].state.Lo_uH, 'Locked Lo_uH must never be overwritten');

  // 4. Battery Charger mode on PSFB (48V nom, 36..58.4V, 80A max)
  const chgPsfbSeed: DcDcDesignState = {
    ...DCDC_PRESETS[0].state,
    isBatteryCharger: true,
    Vout_min_V: 36,
    Vout_max_V: 58.4,
    Iout_max_A: 80,
  };
  const chgPsfbRes = solveDcDcDesign(chgPsfbSeed);
  assert.equal(chgPsfbRes.isBatteryCharger, true);
  assert.equal(chgPsfbRes.chargerCurve.length, 5);
  assert.ok(chgPsfbRes.Deff_max > chgPsfbRes.Deff_min, 'Charger Deff_max at Vout_max must exceed Deff_min at Vout_min');
  assert.equal(chgPsfbRes.chargerVoutMaxRegulates, false, 'Fixed 6:1 turns ratio should run out of duty headroom at 58.4V / Vin_min');

  const chgAlerts = evaluateDesignAlerts({
    dcdcState: chgPsfbSeed,
    dcdcRes: chgPsfbRes,
    acdcState: acState,
    acdcRes: acRes,
  });
  const vMaxAlert = chgAlerts.all.find((a) => a.id === 'dcdc-charger-vout-max-headroom');
  assert.ok(vMaxAlert && vMaxAlert.fixes && vMaxAlert.fixes.length > 0, 'Expected dcdc-charger-vout-max-headroom alert');

  // Auto-optimizer adjusts PSFB turnsRatio_n, Lo_uH, secDeviceId & Co_uF for full 36..58.4V charger window
  const chgPsfbOpt = optimizeDcDcUnlocked(
    DCDC_PRESETS[0].state,
    chgPsfbSeed,
    'isBatteryCharger',
    { ...DCDC_DEFAULT_LOCKS }
  );
  const chgPsfbOptRes = solveDcDcDesign(chgPsfbOpt.nextState);
  assert.equal(chgPsfbOptRes.chargerVoutMaxRegulates, true, 'Auto-optimized PSFB charger must regulate up to Vout_max_V');
  assert.equal(chgPsfbOptRes.Iout_ripple_ok, true);

  // Verify dcdc-out-cap rated voltage uses Vout_max_V (58.4V) rather than nominal 48V
  const chgCaps = extractCircuitCapacitors('dcdc', chgPsfbOpt.nextState, chgPsfbOptRes, acState, acRes);
  const chgCoutReq = chgCaps.find((c) => c.id === 'dcdc-out-cap')!;
  assert.ok(chgCoutReq.V_op_pk_V >= 58.4 * 1.04, `Expected V_op_pk_V >= 60.7V, got ${chgCoutReq.V_op_pk_V}`);

  // 5. Battery Charger mode on LLC (DCDC_PRESETS[3], 34..58.4V)
  const llcBase = DCDC_PRESETS[3].state;
  const chgLlcSeed: DcDcDesignState = {
    ...llcBase,
    isBatteryCharger: true,
    Vout_min_V: 34,
    Vout_max_V: 58.4,
    Iout_max_A: 75,
  };
  const chgLlcOpt = optimizeDcDcUnlocked(
    llcBase,
    chgLlcSeed,
    'isBatteryCharger',
    { ...DCDC_DEFAULT_LOCKS }
  );
  const chgLlcRes = solveDcDcDesign(chgLlcOpt.nextState);
  assert.equal(chgLlcRes.chargerVoutMaxRegulates, true, 'Auto-optimized LLC charger must regulate at Vout_max_V');
  assert.equal(chgLlcRes.llcMinGainReachable, true, 'Auto-optimized LLC charger must buck down to Vout_min_V');

  // 6. AI Tool Registry & Project Storage round-trip preserve all new fields
  const aiSession = createAiToolSession({ dcdcState: DCDC_PRESETS[0].state, acdcState: acState });
  const patchRes = aiSession.executeTool('simulate_dcdc_patch', {
    patch: {
      isBatteryCharger: true,
      Vout_min_V: 36,
      Vout_max_V: 58.4,
      Iout_max_A: 80,
      Iout_ripple_max_pct: 18,
    },
    commit: true,
  }) as { committed: boolean; isBatteryCharger: boolean; Vout_max_V: number };
  assert.equal(patchRes.committed, true);
  assert.equal(patchRes.isBatteryCharger, true);
  assert.equal(patchRes.Vout_max_V, 58.4);

  const proj = buildProjectFile('Charger Test', {
    dcdcState: chgPsfbOpt.nextState,
    acdcState: acState,
    inductorConfigs: {},
    capacitorConfigs: {},
    systemLink: { outputMode: 'dcdc-only', linkBusVoltage: false, linkLoadPower: false, sharedMcu: true },
  });
  const parsed = parseImportedProjectJson(JSON.stringify(proj), {
    dcdcState: DCDC_PRESETS[0].state,
    acdcState: acState,
    inductorConfigs: {},
    capacitorConfigs: {},
    systemLink: { outputMode: 'dcdc-only', linkBusVoltage: false, linkLoadPower: false, sharedMcu: true },
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.project.dcdcState.isBatteryCharger, true);
    assert.equal(parsed.project.dcdcState.Vout_min_V, 36);
    assert.equal(parsed.project.dcdcState.Vout_max_V, 58.4);
    assert.equal(parsed.project.dcdcState.Iout_max_A, 80);
    assert.equal(parsed.project.dcdcState.Iout_ripple_max_pct, chgPsfbOpt.nextState.Iout_ripple_max_pct);
  }
});

test('Capacitor engineering extras: footprint parser, ripple budget, balancing/bleeder, temp sweep, BOM CSV', () => {
  const cyl = parseCapDimensionsMm('Ø35 × 45 mm (Snap-In P=10mm)');
  assert.equal(cyl.height_mm, 45);
  assert.ok(cyl.footprint_mm2 > 1200, 'Ø35 mm snap-in courtyard area should exceed 1200 mm²');

  const rect = parseCapDimensionsMm('41.5 × 28.0 × 37.0 mm (4-Pin)');
  assert.equal(rect.height_mm, 37);
  assert.ok(rect.footprint_mm2 > 1100, 'Rectangular MKP footprint area should exceed 1100 mm²');

  // HV series-stacked DC-Link analysis
  const analysis = computeCapacitorEngineeringAnalysis({
    role: 'dc-link-bulk',
    C_eff_uF: 840,
    ESR_eff_mOhm: 48,
    ESL_eff_nH: 4.5,
    V_op_pk_V: 416,
    I_hf_rms_A: 8.5,
    I_lf_rms_A: 4.2,
    f_sw_kHz: 65,
    f_lf_Hz: 100,
    seriesCount: 2,
    parallelQty: 3,
    P_loss_per_cap_W: 0.95,
    Rth_ca_CW: 11.5,
    Tmax_C: 105,
    L0_hrs: 3000,
    totalFootprint_mm2: 7992,
    maxHeight_mm: 45,
    Pout_W: 2000,
    V_min_op_V: 320,
    targetHoldup_ms: 20,
    targetRipple_pct: 5,
    prechargeR_Ohm: 22,
  });

  assert.equal(analysis.needsBalancing, true, '2S stack must flag balancing resistors required');
  assert.equal(analysis.needsBleeder, true, '416V HV bus must flag IEC 62368 safety bleeder');
  assert.ok(analysis.R_bal_kOhm >= 4.7 && analysis.R_bal_kOhm <= 470, 'E24 R_bal should be in practical kΩ range');
  assert.ok(analysis.bleederDischarge60V_s > 0 && analysis.bleederDischarge60V_s <= 5.5, 'Bleeder should discharge HV bus below 60V promptly');
  assert.ok(analysis.dV_total_pp_V > analysis.dV_C_pp_V, 'Total ripple must include both ΔV_C and ΔV_ESR');
  assert.ok(analysis.holdupTime_ms !== null && analysis.holdupTime_ms > 5, 'Hold-up time should compute in ms');
  assert.equal(analysis.tempSweep.length, 7, 'Ambient temperature sweep should cover 25..85°C in 7 steps');
  assert.ok(
    analysis.tempSweep[0].L10_kHrs > analysis.tempSweep[6].L10_kHrs,
    'L10 lifetime must monotonically decrease as ambient rises from 25°C to 85°C'
  );

  // BOM CSV generation across all DC-DC capacitor banks
  const dcdcState = { ...DCDC_PRESETS[0].state };
  const dcdcRes = solveDcDcDesign(dcdcState);
  const acdcState = { ...ACDC_PRESETS[0].state };
  const acdcRes = solveAcDcDesign(acdcState);
  const reqs = extractCircuitCapacitors('dcdc', dcdcState, dcdcRes, acdcState, acdcRes);
  const csv = buildCapacitorBomCsv(
    reqs.map((req) => ({
      req,
      sol: solveCapacitorBank(req, {}, UNLOCKED_CAP_BANK_LOCKS),
      hybridSol:
        req.id === 'dcdc-out-cap'
          ? solveHybridCapBank(getDefaultHybridCapBank('dcdc-cout', dcdcState), {
              fsw_kHz: dcdcRes.fRipple_out_kHz,
              f_lf_Hz: 0,
              I_hf_rms_A: dcdcRes.ICo_rms_A,
              I_lf_rms_A: 0,
              V_op_pk_V: dcdcState.Vout_V * 1.05,
              Tamb_C: dcdcState.Tamb_C,
            })
          : undefined,
    }))
  );
  const lines = csv.trim().split('\n');
  assert.ok(lines[0].startsWith('Designator,Bank_Name,Architecture,'), 'BOM CSV header must match schema');
  assert.ok(lines.length > reqs.length, 'BOM CSV must expand hybrid branches into individual rows');
});



