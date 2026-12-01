import { AcDcDesignState, DcDcDesignState, isSecRcdClampActive, isSecRcSnubberActive } from '../data/databases';
import { AcDcResults } from './acdcEngine';
import { DcDcResults } from './dcdcEngine';
import {
  PerCapConfig,
  PerInductorConfig,
  resolveEffectiveAcDcPassives,
  resolveEffectiveDcDcPassives,
} from './passiveDesignEngine';
import {
  dedupeSpiceSubcktBlocks,
  generateManufacturerMosfetSubckt,
  generateManufacturerRectifierSubckt,
  generatePfcBoostDiodeSubckt,
  generatePfcLfSyncMosfetSubckt,
} from './spiceModelLibrary';
export {
  generateAcDcLtspiceAsc,
  generateCombinedSystemLtspiceAsc,
  generateDcDcLtspiceAsc,
} from './ltspiceAscExporter';
export {
  generateAcDcQspiceBundle,
  generateCombinedSystemQspiceBundle,
  generateDcDcQspiceBundle,
} from './qspiceExporter';
export type { QspiceDesignOverrides, QspiceSimulationBundle } from './qspiceExporter';
export {
  findPlecsBlockOverlaps,
  generateAcDcPlecsBundle,
  generateAcDcPlecsModel,
  generateCombinedSystemPlecsBundle,
  generateCombinedSystemPlecsModel,
  generateDcDcPlecsBundle,
  generateDcDcPlecsModel,
} from './plecsExporter';
export type { PlecsBundle } from './plecsExporter';

export interface SpiceExportOverrides {
  inductorConfigs?: Record<string, PerInductorConfig>;
  capacitorConfigs?: Record<string, PerCapConfig>;
}

/**
 * Generates an LTspice / QSPICE compatible .cir switching SPICE netlist
 * for the active Isolated DC-DC stage (PSFB or LLC) with exact manufacturer
 * .SUBCKT semiconductor models and floating high-side gate drive references.
 */
function resolveDcDcSecModel(state: DcDcDesignState, res: DcDcResults): {
  model: ReturnType<typeof generateManufacturerMosfetSubckt>;
  isMosfet: boolean;
} {
  if (state.rectMode === 'sync-fet' && res.secDevice.tech !== 'SiC Schottky') {
    return {
      model: generateManufacturerMosfetSubckt(res.secDevice, state.nParallelSec),
      isMosfet: true,
    };
  }
  return {
    model: generateManufacturerRectifierSubckt(res.secDevice, state.nParallelSec, state.rectMode),
    isMosfet: false,
  };
}

function formatMosfetInst(
  ref: string,
  d: string,
  g: string,
  s: string,
  sk: string,
  model: ReturnType<typeof generateManufacturerMosfetSubckt>,
  useKelvin = true
): string {
  return model.hasKelvinPin
    ? `${ref} ${d} ${g} ${s} ${useKelvin ? sk : s} ${model.subcktName}`
    : `${ref} ${d} ${g} ${s} ${model.subcktName}`;
}

function buildDcDcSrSpiceLines(
  txType: DcDcDesignState['txType'],
  secModel: ReturnType<typeof generateManufacturerMosfetSubckt>,
  useSrMosfet: boolean,
  vRectNode: string,
  vgsParam: string,
  suffix = ''
): string[] {
  const nodeTag = suffix === '_2' ? '2' : suffix;
  const secP = `sec_p${nodeTag}`;
  const secN = `sec_n${nodeTag}`;
  const secSubcktName = secModel.subcktName;
  if (!useSrMosfet) {
    if (txType === 'center-tapped' || txType === 'current-doubler') {
      return [
        `XD_SR1${suffix} 0 ${secP} ${secSubcktName}`,
        `XD_SR2${suffix} 0 ${secN} ${secSubcktName}`,
      ];
    }
    return [
      `XD_SR1${suffix} ${secP} ${vRectNode} ${secSubcktName}`,
      `XD_SR2${suffix} 0 ${secP} ${secSubcktName}`,
      `XD_SR3${suffix} ${secN} ${vRectNode} ${secSubcktName}`,
      `XD_SR4${suffix} 0 ${secN} ${secSubcktName}`,
    ];
  }
  const g1 = `gsr1${suffix}`;
  const g2 = `gsr2${suffix}`;
  const g3 = `gsr3${suffix}`;
  const g4 = `gsr4${suffix}`;
  const sk1 = secModel.hasKelvinPin ? `sk_sr1${suffix}` : '0';
  const sk2 = secModel.hasKelvinPin ? `sk_sr2${suffix}` : '0';
  const sk1Fb = secModel.hasKelvinPin ? `sk_sr1${suffix}` : secP;
  const sk3Fb = secModel.hasKelvinPin ? `sk_sr3${suffix}` : secN;
  const srVgsExpr = secModel.subcktName.includes('IMZ') || secModel.subcktName.includes('IMB') || secModel.subcktName.includes('C3M') ? '15' : '10';
  const secPs = `sec_p_s${suffix}`;
  const secNs = `sec_n_s${suffix}`;
  const vRectS = `${vRectNode}_s${suffix}`;
  const senseFilterLines = [
    `R_SENSE_P${suffix} ${secP} ${secPs} 100`,
    `C_SENSE_P${suffix} ${secPs} 0 220p`,
    `R_SENSE_N${suffix} ${secN} ${secNs} 100`,
    `C_SENSE_N${suffix} ${secNs} 0 220p`,
  ];
  if (txType === 'center-tapped' || txType === 'current-doubler') {
    return [
      formatMosfetInst(`XQ_SR1${suffix}`, secP, g1, '0', sk1, secModel),
      formatMosfetInst(`XQ_SR2${suffix}`, secN, g2, '0', sk2, secModel),
      ...senseFilterLines,
      `B_GSR1${suffix} ${g1}_drv ${sk1} V={${srVgsExpr}*0.5*(1+tanh(120*(-V(${secPs})-0.010)))}`,
      `R_GSR1${suffix} ${g1}_drv ${g1} 4.7`,
      `B_GSR2${suffix} ${g2}_drv ${sk2} V={${srVgsExpr}*0.5*(1+tanh(120*(-V(${secNs})-0.010)))}`,
      `R_GSR2${suffix} ${g2}_drv ${g2} 4.7`,
    ];
  }
  return [
    formatMosfetInst(`XQ_SR1${suffix}`, vRectNode, g1, secP, sk1Fb, secModel),
    formatMosfetInst(`XQ_SR2${suffix}`, secP, g2, '0', sk2, secModel),
    formatMosfetInst(`XQ_SR3${suffix}`, vRectNode, g3, secN, sk3Fb, secModel),
    formatMosfetInst(`XQ_SR4${suffix}`, secN, g4, '0', secModel.hasKelvinPin ? `sk_sr4${suffix}` : '0', secModel),
    ...senseFilterLines,
    `R_SENSE_R${suffix} ${vRectNode} ${vRectS} 100`,
    `C_SENSE_R${suffix} ${vRectS} 0 220p`,
    `B_GSR1${suffix} ${g1}_drv ${sk1Fb} V={${srVgsExpr}*0.5*(1+tanh(120*(V(${secPs})-V(${vRectS})-0.010)))}`,
    `R_GSR1${suffix} ${g1}_drv ${g1} 4.7`,
    `B_GSR2${suffix} ${g2}_drv ${sk2} V={${srVgsExpr}*0.5*(1+tanh(120*(-V(${secPs})-0.010)))}`,
    `R_GSR2${suffix} ${g2}_drv ${g2} 4.7`,
    `B_GSR3${suffix} ${g3}_drv ${sk3Fb} V={${srVgsExpr}*0.5*(1+tanh(120*(V(${secNs})-V(${vRectS})-0.010)))}`,
    `R_GSR3${suffix} ${g3}_drv ${g3} 4.7`,
    `B_GSR4${suffix} ${g4}_drv ${secModel.hasKelvinPin ? `sk_sr4${suffix}` : '0'} V={${srVgsExpr}*0.5*(1+tanh(120*(-V(${secNs})-0.010)))}`,
    `R_GSR4${suffix} ${g4}_drv ${g4} 4.7`,
  ];
}

export function generateDcDcSpiceNetlist(
  state: DcDcDesignState,
  res: DcDcResults,
  simStopTime_us?: number,
  overrides?: SpiceExportOverrides
): string {
  const passives = resolveEffectiveDcDcPassives(
    state,
    res,
    overrides?.inductorConfigs,
    overrides?.capacitorConfigs
  );
  const fswHz = state.fsw_kHz * 1e3;
  const Tsw = 1 / fswHz;
  const Thalf = Tsw / 2;
  const tDead_ns = Math.max(20, state.deadTime_ns);
  const tOnHalf_ns = Math.max(80, Math.round(Thalf * 1e9 - tDead_ns));
  const deff = res.isLLC
    ? 1.0
    : Math.max(0.15, Math.min(0.95, res.D_applied_nom + (tDead_ns * 1e-9) / Thalf));
  const phaseShift_ns = Math.round(deff * Thalf * 1e9);
  const vgsDrv = Math.max(5, Math.min(20, state.Vgs_drive_V || 12));

  const priModel = generateManufacturerMosfetSubckt(res.priDevice, state.nParallelPri);
  const { model: secModel, isMosfet: useSrMosfet } = resolveDcDcSecModel(state, res);
  const useKelvinPri = priModel.hasKelvinPin && state.kelvinSourcePri !== false;
  const sk1 = useKelvinPri ? 'sk_q1' : 'sw_a';
  const sk2 = useKelvinPri ? 'sk_q2' : '0';
  const sk3 = useKelvinPri ? 'sk_q3' : 'sw_b';
  const sk4 = useKelvinPri ? 'sk_q4' : '0';

  const n = Math.max(0.2, res.Np_actual / Math.max(1, res.Ns_actual));
  const Lpri_uH = Math.max(50, state.Lm_uH);
  const Lsec_uH = Lpri_uH / (n * n);
  const Rload_Ohm = (state.Vout_V * state.Vout_V) / Math.max(1, state.Pout_W);
  const tStop_us =
    typeof simStopTime_us === 'number' && Number.isFinite(simStopTime_us) && simStopTime_us > 0
      ? Math.max(50, Math.round(simStopTime_us))
      : Math.round(Math.max(500, (1e6 / fswHz) * 60));
  const Tsw_ns = Math.round(Tsw * 1e9);

  const { cinUnits, coutUnits } = passives;
  const llkRser = Math.max(0.001, passives.Llk_esr_mOhm * 1e-3).toFixed(4);
  const loRser = Math.max(0.0005, passives.Lo_esr_mOhm * 1e-3).toFixed(4);
  const rIsnsOhm = Math.max(0.0005, state.Rsense_mOhm * 1e-3).toFixed(4);

  const isOtaHdr = !res.isTwoZeroComp && res.type2Architecture === 'ota';
  const isPureVmcHdr = !res.isLLC && (state.controlType === '2p2z' || state.controlType === 'type-iii');
  const rFbTopOhmHdr = (isOtaHdr ? res.R1_ota_kOhm : res.R1_kOhm * (isPureVmcHdr ? 0.25 : 1.0)) * 1000;
  const vrefHdr = isOtaHdr ? '1.25' : '2.5';

  const header = [
    `* ============================================================================`,
    `* VoltCraft Power Electronics Studio -- SPICE Netlist (${state.topology.toUpperCase()})`,
    `* Preset: ${state.presetName}`,
    `* Topology: ${state.topology} | Sec: ${state.txType} | Rect: ${state.rectMode} | Clamp: ${state.clampVariant} | Ctrl: ${state.controlType}`,
    `* Vin=${state.Vin_nom_V}V (min=${state.Vin_min_V}V, max=${state.Vin_max_V}V) -> Vout=${state.Vout_V}V @ ${state.Pout_W}W`,
    `* Core: ${res.core.name} (${res.material.name}), Np=${res.Np_actual}, Ns=${res.Ns_actual}, n=${n.toFixed(3)}`,
    `* Primary FET: ${priModel.manufacturer} ${res.priDevice.id} x${state.nParallelPri} (Vgs=${vgsDrv}V, .SUBCKT ${priModel.subcktName})`,
    `* Secondary: ${secModel.manufacturer} ${res.secDevice.id} x${state.nParallelSec} (.SUBCKT ${secModel.subcktName})`,
    `* ============================================================================`,
    `.param FSW=${fswHz} TSW={1/FSW} TDEAD=${tDead_ns}n D_INIT=${deff.toFixed(4)} VIN=${state.Vin_nom_V} VOUT_REF=${state.Vout_V} VGS_DRV=${vgsDrv} R_FB_BOT_VAL={${rFbTopOhmHdr.toFixed(1)}/max(0.1,VOUT_REF/${vrefHdr}-1)}`,
    ``,
    `* Input Source & Hybrid Multi-Branch Decoupling Bank (Cin)`,
    `V_IN vin_pos 0 DC {VIN}`,
    ...cinUnits.map(
      (u) => `${u.refDes} vin_pos 0 ${u.cap_uF}u Rser=${u.esr_mOhm}m Lser=${u.esl_nH}n ; ${u.label}`
    ),
    ``,
    `* Primary Switching Stage (Manufacturer .SUBCKT: ${priModel.subcktName}, ${useKelvinPri ? '4-pin Kelvin gate return' : '3-pin source return'})`,
    formatMosfetInst('XQ1', 'vin_pos', 'g_q1', 'sw_a', 'sk_q1', priModel, useKelvinPri),
    formatMosfetInst('XQ2', 'sw_a', 'g_q2', '0', 'sk_q2', priModel, useKelvinPri),
    ``,
  ];

  if (state.topology === 'llc-hb') {
    header.push(
      `* Half-Bridge Split Capacitor Leg`,
      `C_HB_TOP vin_pos sw_b 22u`,
      `C_HB_BOT sw_b 0 22u`,
      ``
    );
  } else {
    header.push(
      formatMosfetInst('XQ3', 'vin_pos', 'g_q3', 'sw_b', 'sk_q3', priModel, useKelvinPri),
      formatMosfetInst('XQ4', 'sw_b', 'g_q4', '0', 'sk_q4', priModel, useKelvinPri),
      ``
    );
  }

  header.push(
    `* Isolated Gate PWM Generators (Vgs=${vgsDrv}V, ${useKelvinPri ? 'Kelvin-source' : 'source'}-referenced, Rg_ext=4.7 Ohm)`,
    `V_G1 g_q1_drv ${sk1} PULSE(0 {VGS_DRV} 0 15n 15n ${tOnHalf_ns}n ${Tsw_ns}n)`,
    `R_G1 g_q1_drv g_q1 4.7`,
    `V_G2 g_q2_drv ${sk2} PULSE(0 {VGS_DRV} ${Math.round(Thalf * 1e9)}n 15n 15n ${tOnHalf_ns}n ${Tsw_ns}n)`,
    `R_G2 g_q2_drv g_q2 4.7`,
    `C_SWA sw_a 0 100p`,
    `C_SWB sw_b 0 100p`
  );

  if (state.topology !== 'llc-hb') {
    if (res.isLLC) {
      header.push(
        `V_G3 g_q3_drv ${sk3} PULSE(0 {VGS_DRV} ${Math.round(Thalf * 1e9)}n 15n 15n ${tOnHalf_ns}n ${Tsw_ns}n)`,
        `R_G3 g_q3_drv g_q3 4.7`,
        `V_G4 g_q4_drv ${sk4} PULSE(0 {VGS_DRV} 0 15n 15n ${tOnHalf_ns}n ${Tsw_ns}n)`,
        `R_G4 g_q4_drv g_q4 4.7`
      );
    } else {
      const isCurrentMode = state.controlType !== '2p2z' && state.controlType !== 'type-iii';
      const nPhases = state.topology === 'psfb-2ph' ? 2 : 1;
      const isCdr = state.txType === 'current-doubler';
      const loEffH = Math.max(0.5e-6, (passives.Lo_uH * 1e-6) / (nPhases * (isCdr ? 2 : 1)));
      const nTurns = Math.max(0.2, res.Np_actual / Math.max(1, res.Ns_actual));
      const vRectDrive = Math.max(10, state.Vin_nom_V / nTurns);
      const fCiHz = Math.min(fswHz * 0.35, Math.max(5e3, fswHz * 0.25));
      const kiInner = (2 * Math.PI * fCiHz * loEffH) / vRectDrive;
      const kRefl = isCdr ? 1 / (2 * nTurns) : 1 / nTurns;
      const rSenseEff = Math.max(0.005, (state.Rsense_mOhm * 1e-3) / kRefl);
      const gCs = 1 / rSenseEff;
      const iOutNom = state.Pout_W / Math.max(1, state.Vout_V);
      const dCmdLine = isCurrentMode
        ? `B_DCMD d_cmd_dc 0 V=min(max(D_INIT*(VOUT_REF/${state.Vout_V.toFixed(2)})+${kiInner.toFixed(5)}*((V(comp_node)-D_INIT*4.0)*${gCs.toFixed(3)}+${iOutNom.toFixed(2)}*(VOUT_REF/${state.Vout_V.toFixed(2)})-(V(v_out_l)-V(v_out))*1000.0),0.08),0.92)`
        : `B_DCMD d_cmd_dc 0 V=min(max(V(comp_node)*0.25,0.08),0.92)`;
      header.push(
        dCmdLine,
        `B_G3 g_q3_drv ${sk3} V={VGS_DRV*0.5*(1+tanh(60*(sin(2*pi*(time/TSW)-pi*V(d_cmd_dc)-pi*TDEAD/TSW)-sin(pi*TDEAD/TSW))))}`,
        `R_G3 g_q3_drv g_q3 4.7`,
        `B_G4 g_q4_drv ${sk4} V={VGS_DRV*0.5*(1+tanh(60*(-sin(2*pi*(time/TSW)-pi*V(d_cmd_dc)-pi*TDEAD/TSW)-sin(pi*TDEAD/TSW))))}`,
        `R_G4 g_q4_drv g_q4 4.7`
      );
    }
  }

  header.push(
    ``,
    `* Resonant / Leakage Tank & Transformer (Np=${res.Np_actual} : Ns=${res.Ns_actual})`,
    `L_LK sw_a pri_lk ${passives.Llk_uH.toFixed(2)}u Rser=${llkRser}`
  );

  if (res.isLLC) {
    header.push(`C_RES pri_lk pri_hot ${passives.Cr_nF.toFixed(1)}n`);
  } else {
    header.push(
      `C_BLK pri_lk pri_hot ${passives.Cblk_uF.toFixed(2)}u Rser=${passives.Cblk_esr_mOhm.toFixed(1)}m`
    );
  }

  // Primary Clamp Variant
  const emittedClampModels = new Set<string>();
  if (state.clampVariant === 'pri-diode-clamp') {
    emittedClampModels.add(res.priClampDiode.mpn);
    header.push(
      `* Primary Diode Clamp (${res.priClampDiode.manufacturer} ${res.priClampDiode.mpn}, ${res.priClampDiode.V_max_V}V / ${res.priClampDiode.I_avg_A}A)`,
      `D_CLMP1 pri_lk vin_pos ${res.priClampDiode.mpn}`,
      `D_CLMP2 0 pri_lk ${res.priClampDiode.mpn}`,
      res.priClampDiode.spiceModelLine
    );
  } else if (state.clampVariant === 'active-clamp' && !res.isLLC) {
    header.push(
      `* Active Clamp Network (${state.clampVariant}, C_clamp=${Math.max(10, Math.round(res.Cclamp_nF))}nF)`,
      `C_CLAMP pri_lk clmp_mid ${Math.max(10, Math.round(res.Cclamp_nF))}n Rser=5m`,
      formatMosfetInst('XQ_CLAMP', 'vin_pos', 'g_q2', 'clmp_mid', 'clmp_mid', priModel, false)
    );
  }

  const emitSecSnubber = isSecRcSnubberActive(state);
  const emitSecRcd = isSecRcdClampActive(state);
  const rSnubStr = Math.max(2, res.Rsnub_Ohm).toFixed(1);
  const cSnubStr = `${Math.max(220, Math.round(res.Csnub_pF))}p`;
  const rcdClampLines = (rectNode: string, includeModel: boolean): string[] => {
    if (!emitSecRcd) return [];
    const lines =
      state.txType === 'center-tapped' || state.txType === 'current-doubler'
        ? [
            `* Secondary Coil RCD Clamp (${res.secRcdDiode.manufacturer} ${res.secRcdDiode.mpn}, ${res.Rrcd_Ohm} Ohm || ${res.Crcd_nF} nF)`,
            `D_RCD1 sec_p rcd_clamp ${res.secRcdDiode.mpn}`,
            `D_RCD2 sec_n rcd_clamp ${res.secRcdDiode.mpn}`,
            `C_RCD rcd_clamp 0 ${res.Crcd_nF}n`,
            `R_RCD rcd_clamp 0 ${res.Rrcd_Ohm}`,
          ]
        : [
            `* Secondary Coil RCD Clamp (${res.secRcdDiode.manufacturer} ${res.secRcdDiode.mpn}, ${res.Rrcd_Ohm} Ohm || ${res.Crcd_nF} nF)`,
            `D_RCD ${rectNode} rcd_clamp ${res.secRcdDiode.mpn}`,
            `C_RCD rcd_clamp 0 ${res.Crcd_nF}n`,
            `R_RCD rcd_clamp 0 ${res.Rrcd_Ohm}`,
          ];
    if (includeModel && !emittedClampModels.has(res.secRcdDiode.mpn)) {
      emittedClampModels.add(res.secRcdDiode.mpn);
      lines.push(res.secRcdDiode.spiceModelLine);
    }
    return lines;
  };
  if (state.txType === 'center-tapped') {
    header.push(
      `L_PRI pri_hot isns_node ${Lpri_uH.toFixed(2)}u Rser=${Math.max(0.002, res.Rpri_ac_mOhm * 1e-3).toFixed(4)}`,
      `R_ISNS isns_node sw_b ${rIsnsOhm}`,
      `L_SEC1 sec_p sec_ct ${Lsec_uH.toFixed(3)}u`,
      `L_SEC2 sec_ct sec_n ${Lsec_uH.toFixed(3)}u`,
      `K_TX L_PRI L_SEC1 L_SEC2 0.9995`,
      ``,
      `* Secondary Center-Tapped Rectifier (${state.rectMode} -> ${secModel.subcktName})${emitSecSnubber ? ' & RC Snubber' : ''}`,
      ...buildDcDcSrSpiceLines(state.txType, secModel, useSrMosfet, 'v_rect', 'VGS_DRV'),
      ...rcdClampLines('sec_ct', true),
      ...(emitSecSnubber ? [`R_SNUB sec_ct snub_mid ${rSnubStr}`, `C_SNUB snub_mid 0 ${cSnubStr}`] : []),
      `L_OUT sec_ct ${res.isLLC ? 'v_out' : 'v_out_l'} ${passives.Lo_uH.toFixed(2)}u Rser=${loRser}`
    );
  } else if (state.txType === 'current-doubler') {
    header.push(
      `L_PRI pri_hot isns_node ${Lpri_uH.toFixed(2)}u Rser=${Math.max(0.002, res.Rpri_ac_mOhm * 1e-3).toFixed(4)}`,
      `R_ISNS isns_node sw_b ${rIsnsOhm}`,
      `L_SEC1 sec_p sec_n ${Lsec_uH.toFixed(3)}u`,
      `K_TX L_PRI L_SEC1 0.9995`,
      ``,
      `* Secondary Current-Doubler Rectifier (${state.rectMode} -> ${secModel.subcktName})${emitSecSnubber ? ' & RC Snubbers' : ''}`,
      ...buildDcDcSrSpiceLines(state.txType, secModel, useSrMosfet, 'v_rect', 'VGS_DRV'),
      ...rcdClampLines('sec_p', true),
      ...(emitSecSnubber
        ? [
            `R_SNUB1 sec_p snub_p ${rSnubStr}`,
            `C_SNUB1 snub_p 0 ${cSnubStr}`,
            `R_SNUB2 sec_n snub_n ${rSnubStr}`,
            `C_SNUB2 snub_n 0 ${cSnubStr}`,
          ]
        : []),
      `L_OUT1 sec_p ${res.isLLC ? 'v_out' : 'v_out_l'} ${passives.Lo_uH.toFixed(2)}u Rser=${loRser}`,
      `L_OUT2 sec_n ${res.isLLC ? 'v_out' : 'v_out_l'} ${passives.Lo_uH.toFixed(2)}u Rser=${loRser}`
    );
  } else {
    header.push(
      `L_PRI pri_hot isns_node ${Lpri_uH.toFixed(2)}u Rser=${Math.max(0.002, res.Rpri_ac_mOhm * 1e-3).toFixed(4)}`,
      `R_ISNS isns_node sw_b ${rIsnsOhm}`,
      `L_SEC1 sec_p sec_n ${Lsec_uH.toFixed(3)}u`,
      `K_TX L_PRI L_SEC1 0.9995`,
      ``,
      `* Secondary Full-Bridge Rectifier (${state.rectMode} -> ${secModel.subcktName})${emitSecSnubber ? ' & RC Snubber' : ''}`,
      ...buildDcDcSrSpiceLines(state.txType, secModel, useSrMosfet, 'v_rect', 'VGS_DRV'),
      ...rcdClampLines('v_rect', true),
      ...(emitSecSnubber ? [`R_SNUB v_rect snub_mid ${rSnubStr}`, `C_SNUB snub_mid 0 ${cSnubStr}`] : []),
      `L_OUT v_rect ${res.isLLC ? 'v_out' : 'v_out_l'} ${passives.Lo_uH.toFixed(2)}u Rser=${loRser}`
    );
  }

  // 2-Phase Interleaved PSFB (Phase 2 at 90-deg interleave)
  if (state.topology === 'psfb-2ph') {
    const t90_ns = Math.round(Tsw_ns * 0.25);
    const t90B_ns = Math.round(Tsw_ns * 0.75);
    const sk1_2 = useKelvinPri ? 'sk_q1_2' : 'sw_a2';
    const sk2_2 = useKelvinPri ? 'sk_q2_2' : '0';
    const sk3_2 = useKelvinPri ? 'sk_q3_2' : 'sw_b2';
    const sk4_2 = useKelvinPri ? 'sk_q4_2' : '0';
    header.push(
      ``,
      `* Phase 2 Interleaved PSFB Stage (90-deg Carrier Interleave)`,
      formatMosfetInst('XQ1_2', 'vin_pos', 'g_q1_2', 'sw_a2', 'sk_q1_2', priModel, useKelvinPri),
      formatMosfetInst('XQ2_2', 'sw_a2', 'g_q2_2', '0', 'sk_q2_2', priModel, useKelvinPri),
      formatMosfetInst('XQ3_2', 'vin_pos', 'g_q3_2', 'sw_b2', 'sk_q3_2', priModel, useKelvinPri),
      formatMosfetInst('XQ4_2', 'sw_b2', 'g_q4_2', '0', 'sk_q4_2', priModel, useKelvinPri),
      `V_G1_2 g_q1_2_drv ${sk1_2} PULSE(0 {VGS_DRV} ${t90_ns}n 15n 15n ${tOnHalf_ns}n ${Tsw_ns}n)`,
      `R_G1_2 g_q1_2_drv g_q1_2 4.7`,
      `V_G2_2 g_q2_2_drv ${sk2_2} PULSE(0 {VGS_DRV} ${t90B_ns}n 15n 15n ${tOnHalf_ns}n ${Tsw_ns}n)`,
      `R_G2_2 g_q2_2_drv g_q2_2 4.7`,
      `B_G3_2 g_q3_2_drv ${sk3_2} V={VGS_DRV*0.5*(1+tanh(60*(sin(2*pi*(time/TSW-0.25)-pi*V(d_cmd_dc)-pi*TDEAD/TSW)-sin(pi*TDEAD/TSW))))}`,
      `R_G3_2 g_q3_2_drv g_q3_2 4.7`,
      `B_G4_2 g_q4_2_drv ${sk4_2} V={VGS_DRV*0.5*(1+tanh(60*(-sin(2*pi*(time/TSW-0.25)-pi*V(d_cmd_dc)-pi*TDEAD/TSW)-sin(pi*TDEAD/TSW))))}`,
      `R_G4_2 g_q4_2_drv g_q4_2 4.7`,
      `C_SWA_2 sw_a2 0 100p`,
      `C_SWB_2 sw_b2 0 100p`,
      `L_LK_2 sw_a2 pri_lk2 ${passives.Llk_uH.toFixed(2)}u Rser=${llkRser}`,
      `C_BLK_2 pri_lk2 pri_hot2 ${passives.Cblk_uF.toFixed(2)}u Rser=${passives.Cblk_esr_mOhm.toFixed(1)}m`,
      `L_PRI_2 pri_hot2 sw_b2 ${Lpri_uH.toFixed(2)}u Rser=${Math.max(0.002, res.Rpri_ac_mOhm * 1e-3).toFixed(4)}`,
      ...(state.txType === 'center-tapped'
        ? [
            `L_SEC1_2 sec_p2 sec_ct2 ${Lsec_uH.toFixed(3)}u`,
            `L_SEC2_2 sec_ct2 sec_n2 ${Lsec_uH.toFixed(3)}u`,
            `K_TX2 L_PRI_2 L_SEC1_2 L_SEC2_2 0.9995`,
            ...buildDcDcSrSpiceLines(state.txType, secModel, useSrMosfet, 'v_rect2', 'VGS_DRV', '_2'),
            `L_OUT_2 sec_ct2 ${res.isLLC ? 'v_out' : 'v_out_l'} ${passives.Lo_uH.toFixed(2)}u Rser=${loRser}`,
          ]
        : state.txType === 'current-doubler'
        ? [
            `L_SEC1_2 sec_p2 sec_n2 ${Lsec_uH.toFixed(3)}u`,
            `K_TX2 L_PRI_2 L_SEC1_2 0.9995`,
            ...buildDcDcSrSpiceLines(state.txType, secModel, useSrMosfet, 'v_rect2', 'VGS_DRV', '_2'),
            `L_OUT1_2 sec_p2 ${res.isLLC ? 'v_out' : 'v_out_l'} ${passives.Lo_uH.toFixed(2)}u Rser=${loRser}`,
            `L_OUT2_2 sec_n2 ${res.isLLC ? 'v_out' : 'v_out_l'} ${passives.Lo_uH.toFixed(2)}u Rser=${loRser}`,
          ]
        : [
            `L_SEC1_2 sec_p2 sec_n2 ${Lsec_uH.toFixed(3)}u`,
            `K_TX2 L_PRI_2 L_SEC1_2 0.9995`,
            ...buildDcDcSrSpiceLines(state.txType, secModel, useSrMosfet, 'v_rect2', 'VGS_DRV', '_2'),
            `L_OUT_2 v_rect2 ${res.isLLC ? 'v_out' : 'v_out_l'} ${passives.Lo_uH.toFixed(2)}u Rser=${loRser}`,
          ])
    );
  }

  const isOta = !res.isTwoZeroComp && res.type2Architecture === 'ota';
  const isPureVmc = !res.isLLC && (state.controlType === '2p2z' || state.controlType === 'type-iii');
  const vmcScale = isPureVmc ? 0.25 : 1.0;
  const r1ScaledK = res.R1_kOhm * vmcScale;
  const rFbBotK = Math.max(0.2, (r1ScaledK * 2.5) / Math.max(0.5, state.Vout_V - 2.5));
  const gmS = (res.ota_gm_mS * 1e-3).toFixed(5);

  header.push(
    ...(res.isLLC ? [] : [`R_IOUT_SNS v_out_l v_out 1m`]),
    ``,
    `* Hybrid Output Capacitor Bank (Parallel Multi-Technology Branches) & Load`,
    ...coutUnits.map(
      (u) => `${u.refDes} v_out 0 ${u.cap_uF}u Rser=${u.esr_mOhm}m Lser=${u.esl_nH}n ; ${u.label}`
    ),
    `R_LOAD v_out 0 ${Rload_Ohm.toFixed(3)}`,
    ``,
    `* Error Amplifier & ${res.isTwoZeroComp ? 'Type-III' : 'Type-II'} Compensator (${state.controlType.toUpperCase()} -- ${isOta ? `OTA gm=${res.ota_gm_mS.toFixed(2)}mS` : 'Op-Amp'})`,
    ...(isOta
      ? [
          `R_FB_TOP v_out fb_node ${res.R1_ota_kOhm.toFixed(2)}k`,
          `R_FB_BOT fb_node 0 {R_FB_BOT_VAL}`,
          `V_REF ref_node 0 DC 1.25`,
          `B_OTA ea_int 0 V=min(max(V(comp_node)+100e3*${gmS}*(V(ref_node)-V(fb_node)),0.25),3.85)`,
          `R_OTA_G ea_int comp_node 100k`,
          `R_OTA_Z comp_node comp_z ${res.R2_ota_kOhm.toFixed(2)}k`,
          `C_OTA_1 comp_z 0 ${res.C1_ota_e24_nF.toFixed(2)}n`,
          `C_OTA_2 comp_node 0 ${res.C2_ota_e24_pF.toFixed(0)}p`,
        ]
      : [
          `R_COMP_1 v_out fb_node ${r1ScaledK.toFixed(2)}k`,
          `R_FB_BOT fb_node 0 {R_FB_BOT_VAL}`,
          `R_COMP_2 fb_node comp_z ${res.R2_kOhm.toFixed(2)}k`,
          `C_COMP_1 comp_z comp_node ${res.C1_e24_nF.toFixed(2)}n`,
          `C_COMP_2 fb_node comp_node ${res.C2_e24_pF.toFixed(0)}p`,
          ...(res.isTwoZeroComp
            ? [
                `R_LEAD v_out lead_mid ${(res.R3_kOhm * vmcScale).toFixed(2)}k`,
                `C_LEAD lead_mid fb_node ${(res.C3_e24_nF / vmcScale).toFixed(2)}n`,
              ]
            : []),
          `B_EA ea_raw 0 V=min(max(D_INIT*4.0+5000.0*(V(ref_node)-V(fb_node)),0.25),3.85)`,
          `R_EA_P ea_raw ea_int 100`,
          `C_EA_P ea_int 0 1n`,
          `R_EA_OUT ea_int comp_node 50`,
          `V_REF ref_node 0 DC 2.5`,
        ]),
    `* PCMC Artificial Slope Ramp: Se=${res.Se_ramp_V_us.toFixed(3)} V/us, mc=${res.mc_slope.toFixed(2)}, Qp=${res.Qp_subharmonic.toFixed(2)}`,
    ``,
    `* Manufacturer Semiconductor .SUBCKT Models`,
    ...dedupeSpiceSubcktBlocks([priModel.spiceText, secModel.spiceText]),
    ``,
    `* Transient Simulation & Measurements`,
    `.ic V(v_out)=${(state.Vout_V * 0.98).toFixed(2)}${res.isLLC ? '' : ` V(v_out_l)=${(state.Vout_V * 0.98).toFixed(2)}`} V(comp_node)=${(deff * 4.0).toFixed(3)} ${isOta ? `V(comp_z)=${(deff * 4.0).toFixed(3)} V(fb_node)=1.25` : `V(ea_int)=${(deff * 4.0).toFixed(3)} V(comp_z)=2.5 V(fb_node)=2.5${res.isTwoZeroComp ? ` V(lead_mid)=${(state.Vout_V * 0.98).toFixed(2)}` : ''}`} V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0${state.topology === 'psfb-2ph' ? ' V(sw_a2)=0 V(pri_lk2)=0 V(pri_hot2)=0 V(sw_b2)=0' : ''}`,
    `.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7`,
    `.tran 0 ${tStop_us}u 0 ${tStop_us <= 10000 ? '50n' : '100n'}`,
    `.meas TRAN Vout_avg AVG V(v_out) FROM ${(tStop_us * 0.72).toFixed(0)}u TO ${tStop_us}u`,
    `.meas TRAN Vout_pp PP V(v_out) FROM ${(tStop_us * 0.72).toFixed(0)}u TO ${tStop_us}u`,
    `.meas TRAN Ipri_rms RMS I(L_LK) FROM ${(tStop_us * 0.72).toFixed(0)}u TO ${tStop_us}u`,
    `.plot V(v_out) I(R_LOAD)`,
    state.topology === 'psfb-2ph'
      ? `.plot V(sw_a,sw_b) I(L_LK) I(L_LK_2)`
      : `.plot V(sw_a,sw_b) I(L_LK)`,
    state.txType === 'current-doubler'
      ? `.plot V(sec_p,sec_n) I(L_OUT1) I(L_OUT2)`
      : state.txType === 'center-tapped'
        ? state.topology === 'psfb-2ph'
          ? `.plot V(sec_ct) I(L_OUT) I(L_OUT_2)`
          : `.plot V(sec_ct) I(L_OUT)`
        : state.topology === 'psfb-2ph'
          ? `.plot V(v_rect) I(L_OUT) I(L_OUT_2)`
          : `.plot V(v_rect) I(L_OUT)`,
    `.backanno`,
    `.end`
  );

  return header.join('\n');
}

/**
 * Generates an LTspice / QSPICE compatible .cir switching SPICE netlist
 * for the active AC-DC PFC Front-End stage with manufacturer .SUBCKT models.
 */
export function generateAcDcSpiceNetlist(
  state: AcDcDesignState,
  res: AcDcResults,
  simStopTime_ms?: number,
  overrides?: SpiceExportOverrides
): string {
  const passives = resolveEffectiveAcDcPassives(
    state,
    res,
    overrides?.inductorConfigs,
    overrides?.capacitorConfigs
  );
  const tStop_ms =
    typeof simStopTime_ms === 'number' && Number.isFinite(simStopTime_ms) && simStopTime_ms > 0
      ? Number(Math.max(1, simStopTime_ms).toFixed(2))
      : Number(((2 / Math.max(45, state.f_line_Hz)) * 1e3).toFixed(1));
  const tMeasStart_ms = Number((tStop_ms * 0.5).toFixed(2));
  const Vac_pk = state.Vac_rms_V * Math.SQRT2;
  const fswHz = state.fsw_kHz * 1e3;
  const swModel = generateManufacturerMosfetSubckt(res.sw, 1);
  const boostDiode = generatePfcBoostDiodeSubckt(state.Vdc_bus_V);
  const lfSyncModel = generatePfcLfSyncMosfetSubckt(state.Vdc_bus_V);
  const isTotem = state.topology === '2ph-interleaved-totem' || state.topology === '1ph-totem-pfc';
  const isDualBoost = state.topology === 'dual-boost-bridgeless';
  const Rload_dc = (state.Vdc_bus_V * state.Vdc_bus_V) / Math.max(10, state.Pout_W);
  const nPh = res.nPhases;
  const pfcRser = `${Math.max(1, passives.Lpfc_esr_mOhm).toFixed(1)}m`;
  const dmRser = `${Math.max(1, passives.Ldm_esr_mOhm).toFixed(1)}m`;
  const mpcFactor =
    state.controlType === 'mpc' ? 1 + (state.mpcL_mismatch_pct || 0) * 0.01 : 1.0;

  const lines = [
    `* ============================================================================`,
    `* VoltCraft Power Electronics Studio -- AC-DC PFC SPICE Netlist`,
    `* Topology: ${state.topology} | Control: ${state.controlType.toUpperCase()} | Preset: ${state.presetName}`,
    `* Vac=${state.Vac_rms_V}Vrms @ ${state.f_line_Hz}Hz -> Vdc=${state.Vdc_bus_V}V @ ${state.Pout_W}W`,
    `* Fast Switch: ${swModel.manufacturer} ${res.sw.id} (.SUBCKT ${swModel.subcktName})`,
    `* Boost/Sync : ${isTotem ? `${lfSyncModel.manufacturer} ${lfSyncModel.mpn} (LF Sync Leg, Zero Diode Bridge)` : `${boostDiode.manufacturer} ${boostDiode.mpn}`} | Lpfc=${passives.Lpfc_uH.toFixed(1)}uH x${nPh} | Cdc=${state.Cdc_uF}uF`,
    `* ============================================================================`,
    `.param FSW=${fswHz} TSW={1/FSW} VAC_PK=${Vac_pk.toFixed(1)} FLINE=${state.f_line_Hz} VDC_REF=${state.Vdc_bus_V} KP_V=${res.Kp_v.toFixed(5)} KP_I=${res.Kp_i.toFixed(5)}`,
    ``,
    `* AC Mains & Differential/CM EMI Input Filter`,
    `V_AC ac_in ac_n SIN(0 {VAC_PK} {FLINE})`,
    `R_AC_GND ac_n 0 10Meg`,
    `L_DM ac_in ac_dm ${passives.Ldm_uH.toFixed(1)}u Rser=${dmRser}`,
    `C_X ac_dm ac_n ${passives.Cx_uF.toFixed(2)}u`,
    `C_Y1 ac_dm 0 ${passives.Cy_nF.toFixed(2)}n`,
    `C_Y2 ac_n 0 ${passives.Cy_nF.toFixed(2)}n`,
    `R_PRE ac_dm ac_bus ${state.prechargeR_Ohm ?? 22}`,
    ``,
  ];

  if (isTotem) {
    const skS1 = lfSyncModel.hasKelvinPin ? 'sk_s1' : 'ac_n';
    const skS2 = lfSyncModel.hasKelvinPin ? 'sk_s2' : '0';
    const skH1 = swModel.hasKelvinPin ? 'sk_h1' : 'sw1';
    const skL1 = swModel.hasKelvinPin ? 'sk_l1' : '0';
    lines.push(
      `* Bridgeless Totem-Pole PFC Power Stage (Zero Input Diode Bridge!)`,
      `* Low-Frequency Synchronous Return Leg (50/60 Hz Grid Unfolding: ${lfSyncModel.subcktName})`,
      formatMosfetInst('XQ_S1', 'v_dc', 'gs_neg', 'ac_n', skS1, lfSyncModel),
      formatMosfetInst('XQ_S2', 'ac_n', 'gs_pos', '0', skS2, lfSyncModel),
      `B_GSPOS gs_pos ${skS2} V=12*0.5*(1+tanh(200*(V(ac_bus)-V(ac_n))))`,
      `B_GSNEG gs_neg ${skS1} V=12*0.5*(1+tanh(200*(V(ac_n)-V(ac_bus))))`,
      `B_VRECT v_rect 0 V=abs(V(ac_bus)-V(ac_n))`,
      ``,
      `* Fast Totem-Pole Half-Bridge Leg 1 (${swModel.subcktName})`,
      `L_PFC1 ac_bus sw1 ${passives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
      formatMosfetInst('XQ_H1', 'v_dc', 'gpfc1_hi', 'sw1', skH1, swModel),
      formatMosfetInst('XQ_L1', 'sw1', 'gpfc1_lo', '0', skL1, swModel),
      `B_DUTY d_cmd 0 V=limit(1-V(v_rect)/max(50,V(v_dc))+KP_V*(VDC_REF-V(v_dc))+KP_I*0.02*(${mpcFactor.toFixed(3)}*I(L_PFC1)),0.05,0.92)`,
      `V_SAW1 saw1 0 PULSE(0 1 0 {0.98*TSW} {0.02*TSW} 1n {TSW})`,
      `B_PWM1L gpfc1_lo ${skL1} V=if(V(ac_bus)>=V(ac_n),if(V(d_cmd)>V(saw1),12,0),if(V(d_cmd)<=V(saw1),12,0))`,
      `B_PWM1H gpfc1_hi ${skH1} V=if(V(ac_bus)>=V(ac_n),if(V(d_cmd)<=V(saw1),12,0),if(V(d_cmd)>V(saw1),12,0))`
    );
    if (nPh === 2) {
      const skH2 = swModel.hasKelvinPin ? 'sk_h2' : 'sw2';
      const skL2 = swModel.hasKelvinPin ? 'sk_l2' : '0';
      lines.push(
        `* Fast Totem-Pole Half-Bridge Leg 2 (180-deg Interleaved)`,
        `L_PFC2 ac_bus sw2 ${passives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
        formatMosfetInst('XQ_H2', 'v_dc', 'gpfc2_hi', 'sw2', skH2, swModel),
        formatMosfetInst('XQ_L2', 'sw2', 'gpfc2_lo', '0', skL2, swModel),
        `V_SAW2 saw2 0 PULSE(0 1 {0.5*TSW} {0.98*TSW} {0.02*TSW} 1n {TSW})`,
        `B_PWM2L gpfc2_lo ${skL2} V=if(V(ac_bus)>=V(ac_n),if(V(d_cmd)>V(saw2),12,0),if(V(d_cmd)<=V(saw2),12,0))`,
        `B_PWM2H gpfc2_hi ${skH2} V=if(V(ac_bus)>=V(ac_n),if(V(d_cmd)<=V(saw2),12,0),if(V(d_cmd)>V(saw2),12,0))`
      );
    }
  } else if (isDualBoost) {
    const sk1 = swModel.hasKelvinPin ? 'sk_pfc1' : '0';
    const sk2 = swModel.hasKelvinPin ? 'sk_pfc2' : '0';
    lines.push(
      `* Dual-Boost Semi-Bridgeless PFC Stage (No 4-Diode Input Bridge)`,
      `XD_RET1 0 ac_bus GBJ2510_DIODE`,
      `XD_RET2 0 ac_n GBJ2510_DIODE`,
      `B_VRECT v_rect 0 V=abs(V(ac_bus)-V(ac_n))`,
      `L_PFC1 ac_bus sw1 ${passives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
      formatMosfetInst('XQ_PFC1', 'sw1', 'g_pfc1', '0', sk1, swModel),
      `XD_B1 sw1 v_dc ${boostDiode.subcktName}`,
      `L_PFC2 ac_n sw2 ${passives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
      formatMosfetInst('XQ_PFC2', 'sw2', 'g_pfc2', '0', sk2, swModel),
      `XD_B2 sw2 v_dc ${boostDiode.subcktName}`,
      `B_DUTY d_cmd 0 V=limit(1-V(v_rect)/max(50,V(v_dc))+KP_V*(VDC_REF-V(v_dc)),0.05,0.92)`,
      `V_SAW1 saw1 0 PULSE(0 1 0 {0.98*TSW} {0.02*TSW} 1n {TSW})`,
      `B_PWM1 g_pfc1 ${sk1} V=if(V(ac_bus)>=V(ac_n) & V(d_cmd)>V(saw1),12,0)`,
      `B_PWM2 g_pfc2 ${sk2} V=if(V(ac_n)>V(ac_bus) & V(d_cmd)>V(saw1),12,0)`
    );
  } else {
    const sk1 = swModel.hasKelvinPin ? 'sk_pfc1' : '0';
    lines.push(
      `* Full-Wave Input Bridge Rectifier (Vishay GBJ2510)`,
      `XD_R1 ac_bus v_rect GBJ2510_DIODE`,
      `XD_R2 0 ac_bus GBJ2510_DIODE`,
      `XD_R3 ac_n v_rect GBJ2510_DIODE`,
      `XD_R4 0 ac_n GBJ2510_DIODE`,
      ``,
      `* Boost Inductor Stage (${nPh}-Phase, Manufacturer .SUBCKT ${swModel.subcktName} & ${boostDiode.subcktName})`,
      `L_PFC1 v_rect sw1 ${passives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
      formatMosfetInst('XQ_PFC1', 'sw1', 'g_pfc1', '0', sk1, swModel),
      `XD_B1 sw1 v_dc ${boostDiode.subcktName}`,
      `B_DUTY d_cmd 0 V=limit(1-abs(V(v_rect))/max(50,V(v_dc))+KP_V*(VDC_REF-V(v_dc)),0.05,0.92)`,
      `V_SAW1 saw1 0 PULSE(0 1 0 {0.98*TSW} {0.02*TSW} 1n {TSW})`,
      `B_PWM1 g_pfc1 ${sk1} V=if(V(d_cmd)>V(saw1),12,0)`
    );

    if (nPh === 2) {
      const sk2 = swModel.hasKelvinPin ? 'sk_pfc2' : '0';
      lines.push(
        `L_PFC2 v_rect sw2 ${passives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
        formatMosfetInst('XQ_PFC2', 'sw2', 'g_pfc2', '0', sk2, swModel),
        `XD_B2 sw2 v_dc ${boostDiode.subcktName}`,
        `V_SAW2 saw2 0 PULSE(0 1 {0.5*TSW} {0.98*TSW} {0.02*TSW} 1n {TSW})`,
        `B_PWM2 g_pfc2 ${sk2} V=if(V(d_cmd)>V(saw2),12,0)`
      );
    }
  }

  const { cdcUnits } = passives;

  lines.push(
    ``,
    `* Hybrid DC-Link Hold-Up Bulk + HF Decoupling Bank & Load`,
    ...cdcUnits.map(
      (u) => `${u.refDes} v_dc 0 ${u.cap_uF}u Rser=${u.esr_mOhm}m Lser=${u.esl_nH}n ; ${u.label}`
    ),
    `R_LOAD v_dc 0 ${Rload_dc.toFixed(2)}`,
    ``,
    `* Manufacturer Semiconductor .SUBCKT Models`,
    ...dedupeSpiceSubcktBlocks([
      swModel.spiceText,
      isTotem ? lfSyncModel.spiceText : boostDiode.spiceText,
    ]),
    ``,
    `.ic V(v_dc)=${state.Vdc_bus_V.toFixed(1)}`,
    `.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7`,
    `.tran 0 ${tStop_ms}m 0 250n`,
    `.meas TRAN Vdc_avg AVG V(v_dc) FROM ${tMeasStart_ms}m TO ${tStop_ms}m`,
    `.meas TRAN Vdc_pp PP V(v_dc) FROM ${tMeasStart_ms}m TO ${tStop_ms}m`,
    `.plot V(v_dc) I(R_LOAD)`,
    `.plot V(ac_in,ac_n) I(L_DM)`,
    res.nPhases === 2 || state.topology === 'dual-boost-bridgeless'
      ? `.plot V(sw1) I(L_PFC1) I(L_PFC2)`
      : `.plot V(sw1) I(L_PFC1)`,
    `.end`
  );

  return lines.join('\n');
}

/**
 * Generates a unified 2-stage Combined AC-DC PFC -> DC-DC SPICE netlist where the
 * PFC Hybrid DC-Link bus (v_dc) directly powers the Isolated DC-DC Primary Bridge.
 */
export function generateCombinedSystemSpiceNetlist(
  acdcState: AcDcDesignState,
  acdcRes: AcDcResults,
  dcdcState: DcDcDesignState,
  dcdcRes: DcDcResults,
  sharedMcu = true,
  simStopTime_ms?: number,
  overrides?: SpiceExportOverrides
): string {
  const acPassives = resolveEffectiveAcDcPassives(
    acdcState,
    acdcRes,
    overrides?.inductorConfigs,
    overrides?.capacitorConfigs
  );
  const dcPassives = resolveEffectiveDcDcPassives(
    dcdcState,
    dcdcRes,
    overrides?.inductorConfigs,
    overrides?.capacitorConfigs
  );

  const tStop_ms =
    typeof simStopTime_ms === 'number' && Number.isFinite(simStopTime_ms) && simStopTime_ms > 0
      ? Number(Math.max(1, simStopTime_ms).toFixed(2))
      : Number(((1 / Math.max(45, acdcState.f_line_Hz)) * 1e3).toFixed(1));
  const tMeasStart_ms = Number((tStop_ms * 0.5).toFixed(2));
  const Vac_pk = acdcState.Vac_rms_V * Math.SQRT2;
  const fswPfcHz = acdcState.fsw_kHz * 1e3;
  const fswDcHz = dcdcState.fsw_kHz * 1e3;
  const TswDc = 1 / fswDcHz;
  const ThalfDc = TswDc / 2;
  const tDead_ns = Math.max(20, dcdcState.deadTime_ns);
  const tOnHalf_ns = Math.max(80, Math.round(ThalfDc * 1e9 - tDead_ns));
  const deff = dcdcRes.isLLC
    ? 1.0
    : Math.max(0.15, Math.min(0.95, dcdcRes.D_applied_nom + (tDead_ns * 1e-9) / ThalfDc));
  const phaseShift_ns = Math.round(deff * ThalfDc * 1e9);
  const TswDc_ns = Math.round(TswDc * 1e9);
  const vgsDc = Math.max(5, Math.min(20, dcdcState.Vgs_drive_V || 12));

  const swModel = generateManufacturerMosfetSubckt(acdcRes.sw, 1);
  const boostDiode = generatePfcBoostDiodeSubckt(acdcState.Vdc_bus_V);
  const lfSyncModel = generatePfcLfSyncMosfetSubckt(acdcState.Vdc_bus_V);
  const isTotem =
    acdcState.topology === '2ph-interleaved-totem' || acdcState.topology === '1ph-totem-pfc';
  const isDualBoost = acdcState.topology === 'dual-boost-bridgeless';

  const priModel = generateManufacturerMosfetSubckt(dcdcRes.priDevice, dcdcState.nParallelPri);
  const { model: secModel, isMosfet: useSrMosfet } = resolveDcDcSecModel(dcdcState, dcdcRes);

  const n = Math.max(0.2, dcdcRes.Np_actual / Math.max(1, dcdcRes.Ns_actual));
  const Lpri_uH = Math.max(50, dcdcState.Lm_uH);
  const Lsec_uH = Lpri_uH / (n * n);
  const Rload_Ohm = (dcdcState.Vout_V * dcdcState.Vout_V) / Math.max(1, dcdcState.Pout_W);
  const nPh = acdcRes.nPhases;

  const pfcRser = `${Math.max(1, acPassives.Lpfc_esr_mOhm).toFixed(1)}m`;
  const dmRser = `${Math.max(1, acPassives.Ldm_esr_mOhm).toFixed(1)}m`;
  const llkRser = Math.max(0.001, dcPassives.Llk_esr_mOhm * 1e-3).toFixed(4);
  const loRser = Math.max(0.0005, dcPassives.Lo_esr_mOhm * 1e-3).toFixed(4);
  const rIsnsOhm = Math.max(0.0005, dcdcState.Rsense_mOhm * 1e-3).toFixed(4);

  const { cdcUnits } = acPassives;
  const { coutUnits } = dcPassives;

  const lines: string[] = [
    `* ============================================================================`,
    `* VoltCraft Power Electronics Studio -- COMBINED 2-STAGE SPICE Netlist`,
    `* Stage 1 (PFC)  : ${acdcState.topology} (${acdcState.Vac_rms_V}Vrms -> ${acdcState.Vdc_bus_V}Vdc | ${acdcState.controlType.toUpperCase()})`,
    `* Stage 2 (DC-DC): ${dcdcState.topology.toUpperCase()} (${dcdcState.Vin_nom_V}Vdc -> ${dcdcState.Vout_V}Vdc @ ${dcdcState.Pout_W}W | ${dcdcState.txType} | ${dcdcState.controlType.toUpperCase()})`,
    `* Control Arch   : ${sharedMcu ? 'Same Shared MCU (ePWM Sync + Direct Vdc_bus Feedforward)' : 'Separate MCUs (Isolated PG_OK + Fault_Trip Handshake)'}`,
    `* Connected Link : PFC C_DC Bus (v_dc) directly powers DC-DC Primary Bridge`,
    `* ============================================================================`,
    `.param FSW_PFC=${fswPfcHz} TSW_PFC={1/FSW_PFC} VAC_PK=${Vac_pk.toFixed(1)} FLINE=${acdcState.f_line_Hz} VDC_REF=${acdcState.Vdc_bus_V} KP_V=${acdcRes.Kp_v.toFixed(5)}`,
    `.param FSW_DC=${fswDcHz} TSW_DC={1/FSW_DC} TDEAD_DC=${tDead_ns}n D_INIT_DC=${deff.toFixed(4)} VOUT_REF=${dcdcState.Vout_V} VGS_DC=${vgsDc}`,
    ``,
    `* --- STAGE 1: AC MAINS, EMI FILTER & ${acdcState.topology.toUpperCase()} (${nPh}-PHASE) ---`,
    `V_AC ac_in ac_n SIN(0 {VAC_PK} {FLINE})`,
    `R_AC_GND ac_n 0 10Meg`,
    `L_DM ac_in ac_dm ${acPassives.Ldm_uH.toFixed(1)}u Rser=${dmRser}`,
    `C_X ac_dm ac_n ${acPassives.Cx_uF.toFixed(2)}u`,
    `R_PRE ac_dm ac_bus ${acdcState.prechargeR_Ohm ?? 22}`,
  ];

  if (isTotem) {
    const skS1 = lfSyncModel.hasKelvinPin ? 'sk_s1' : 'ac_n';
    const skS2 = lfSyncModel.hasKelvinPin ? 'sk_s2' : '0';
    const skH1 = swModel.hasKelvinPin ? 'sk_h1' : 'sw1';
    const skL1 = swModel.hasKelvinPin ? 'sk_l1' : '0';
    lines.push(
      formatMosfetInst('XQ_S1', 'v_dc', 'gs_neg', 'ac_n', skS1, lfSyncModel),
      formatMosfetInst('XQ_S2', 'ac_n', 'gs_pos', '0', skS2, lfSyncModel),
      `B_GSPOS gs_pos ${skS2} V=12*0.5*(1+tanh(200*(V(ac_bus)-V(ac_n))))`,
      `B_GSNEG gs_neg ${skS1} V=12*0.5*(1+tanh(200*(V(ac_n)-V(ac_bus))))`,
      `B_VRECT v_rect 0 V=abs(V(ac_bus)-V(ac_n))`,
      `L_PFC1 ac_bus sw1 ${acPassives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
      formatMosfetInst('XQ_H1', 'v_dc', 'gpfc1_hi', 'sw1', skH1, swModel),
      formatMosfetInst('XQ_L1', 'sw1', 'gpfc1_lo', '0', skL1, swModel),
      `B_DUTY d_cmd 0 V=limit(1-V(v_rect)/max(50,V(v_dc))+KP_V*(VDC_REF-V(v_dc)),0.05,0.92)`,
      `V_SAW1 saw1 0 PULSE(0 1 0 {0.98*TSW_PFC} {0.02*TSW_PFC} 1n {TSW_PFC})`,
      `B_PWM1L gpfc1_lo ${skL1} V=if(V(ac_bus)>=V(ac_n),if(V(d_cmd)>V(saw1),12,0),if(V(d_cmd)<=V(saw1),12,0))`,
      `B_PWM1H gpfc1_hi ${skH1} V=if(V(ac_bus)>=V(ac_n),if(V(d_cmd)<=V(saw1),12,0),if(V(d_cmd)>V(saw1),12,0))`
    );
    if (nPh === 2) {
      const skH2 = swModel.hasKelvinPin ? 'sk_h2' : 'sw2';
      const skL2 = swModel.hasKelvinPin ? 'sk_l2' : '0';
      lines.push(
        `L_PFC2 ac_bus sw2 ${acPassives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
        formatMosfetInst('XQ_H2', 'v_dc', 'gpfc2_hi', 'sw2', skH2, swModel),
        formatMosfetInst('XQ_L2', 'sw2', 'gpfc2_lo', '0', skL2, swModel),
        `V_SAW2 saw2 0 PULSE(0 1 {0.5*TSW_PFC} {0.98*TSW_PFC} {0.02*TSW_PFC} 1n {TSW_PFC})`,
        `B_PWM2L gpfc2_lo ${skL2} V=if(V(ac_bus)>=V(ac_n),if(V(d_cmd)>V(saw2),12,0),if(V(d_cmd)<=V(saw2),12,0))`,
        `B_PWM2H gpfc2_hi ${skH2} V=if(V(ac_bus)>=V(ac_n),if(V(d_cmd)<=V(saw2),12,0),if(V(d_cmd)>V(saw2),12,0))`
      );
    }
  } else if (isDualBoost) {
    const sk1 = swModel.hasKelvinPin ? 'sk_pfc1' : '0';
    const sk2 = swModel.hasKelvinPin ? 'sk_pfc2' : '0';
    lines.push(
      `XD_RET1 0 ac_bus GBJ2510_DIODE`,
      `XD_RET2 0 ac_n GBJ2510_DIODE`,
      `B_VRECT v_rect 0 V=abs(V(ac_bus)-V(ac_n))`,
      `L_PFC1 ac_bus sw1 ${acPassives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
      formatMosfetInst('XQ_PFC1', 'sw1', 'g_pfc1', '0', sk1, swModel),
      `XD_B1 sw1 v_dc ${boostDiode.subcktName}`,
      `L_PFC2 ac_n sw2 ${acPassives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
      formatMosfetInst('XQ_PFC2', 'sw2', 'g_pfc2', '0', sk2, swModel),
      `XD_B2 sw2 v_dc ${boostDiode.subcktName}`,
      `B_DUTY d_cmd 0 V=limit(1-V(v_rect)/max(50,V(v_dc))+KP_V*(VDC_REF-V(v_dc)),0.05,0.92)`,
      `V_SAW1 saw1 0 PULSE(0 1 0 {0.98*TSW_PFC} {0.02*TSW_PFC} 1n {TSW_PFC})`,
      `B_PWM1 g_pfc1 ${sk1} V=if(V(ac_bus)>=V(ac_n) & V(d_cmd)>V(saw1),12,0)`,
      `B_PWM2 g_pfc2 ${sk2} V=if(V(ac_n)>V(ac_bus) & V(d_cmd)>V(saw1),12,0)`
    );
  } else {
    const sk1 = swModel.hasKelvinPin ? 'sk_pfc1' : '0';
    lines.push(
      `XD_R1 ac_bus v_rect GBJ2510_DIODE`,
      `XD_R2 0 ac_bus GBJ2510_DIODE`,
      `XD_R3 ac_n v_rect GBJ2510_DIODE`,
      `XD_R4 0 ac_n GBJ2510_DIODE`,
      `L_PFC1 v_rect sw1 ${acPassives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
      formatMosfetInst('XQ_PFC1', 'sw1', 'g_pfc1', '0', sk1, swModel),
      `XD_B1 sw1 v_dc ${boostDiode.subcktName}`,
      `B_DUTY d_cmd 0 V=limit(1-abs(V(v_rect))/max(50,V(v_dc))+KP_V*(VDC_REF-V(v_dc)),0.05,0.92)`,
      `V_SAW1 saw1 0 PULSE(0 1 0 {0.98*TSW_PFC} {0.02*TSW_PFC} 1n {TSW_PFC})`,
      `B_PWM1 g_pfc1 ${sk1} V=if(V(d_cmd)>V(saw1),12,0)`
    );
    if (nPh === 2) {
      const sk2 = swModel.hasKelvinPin ? 'sk_pfc2' : '0';
      lines.push(
        `L_PFC2 v_rect sw2 ${acPassives.Lpfc_uH.toFixed(1)}u Rser=${pfcRser}`,
        formatMosfetInst('XQ_PFC2', 'sw2', 'g_pfc2', '0', sk2, swModel),
        `XD_B2 sw2 v_dc ${boostDiode.subcktName}`,
        `V_SAW2 saw2 0 PULSE(0 1 {0.5*TSW_PFC} {0.98*TSW_PFC} {0.02*TSW_PFC} 1n {TSW_PFC})`,
        `B_PWM2 g_pfc2 ${sk2} V=if(V(d_cmd)>V(saw2),12,0)`
      );
    }
  }

  const useKelvinPriDc = priModel.hasKelvinPin && dcdcState.kelvinSourcePri !== false;
  const skDc1 = useKelvinPriDc ? 'sk_q1' : 'sw_a';
  const skDc2 = useKelvinPriDc ? 'sk_q2' : '0';
  const skDc3 = useKelvinPriDc ? 'sk_q3' : 'sw_b';
  const skDc4 = useKelvinPriDc ? 'sk_q4' : '0';

  lines.push(
    ``,
    `* Shared Hybrid DC-Link Bus Bank (v_dc -> feeds Stage 2 Primary Bridge)`,
    ...cdcUnits.map(
      (u) => `${u.refDes} v_dc 0 ${u.cap_uF}u Rser=${u.esr_mOhm}m Lser=${u.esl_nH}n ; ${u.label}`
    ),
    sharedMcu
      ? `B_VDC_FF vdc_ff 0 V=limit(VDC_REF/max(120,V(v_dc)),0.75,1.35)`
      : `B_PG_OK pg_ok 0 V=0.5*(1+tanh(20*(V(v_dc)-${acdcState.Vdc_min_hold_V})))`,
    ``,
    `* --- STAGE 2: ISOLATED DC-DC CONVERTER (FED FROM SHARED v_dc BUS) ---`,
    formatMosfetInst('XQ1', 'v_dc', 'g_q1', 'sw_a', 'sk_q1', priModel, useKelvinPriDc),
    formatMosfetInst('XQ2', 'sw_a', 'g_q2', '0', 'sk_q2', priModel, useKelvinPriDc),
  );

  if (dcdcState.topology === 'llc-hb') {
    lines.push(`C_HB_TOP v_dc sw_b 22u`, `C_HB_BOT sw_b 0 22u`);
  } else {
    lines.push(
      formatMosfetInst('XQ3', 'v_dc', 'g_q3', 'sw_b', 'sk_q3', priModel, useKelvinPriDc),
      formatMosfetInst('XQ4', 'sw_b', 'g_q4', '0', 'sk_q4', priModel, useKelvinPriDc)
    );
  }

  lines.push(
    `V_G1 g_q1_drv ${skDc1} PULSE(0 {VGS_DC} 0 15n 15n ${tOnHalf_ns}n ${TswDc_ns}n)`,
    `R_G1 g_q1_drv g_q1 4.7`,
    `V_G2 g_q2_drv ${skDc2} PULSE(0 {VGS_DC} ${Math.round(ThalfDc * 1e9)}n 15n 15n ${tOnHalf_ns}n ${TswDc_ns}n)`,
    `R_G2 g_q2_drv g_q2 4.7`,
    `C_SWA sw_a 0 100p`,
    `C_SWB sw_b 0 100p`
  );
  if (dcdcState.topology !== 'llc-hb') {
    if (dcdcRes.isLLC) {
      lines.push(
        `V_G3 g_q3_drv ${skDc3} PULSE(0 {VGS_DC} ${Math.round(ThalfDc * 1e9)}n 15n 15n ${tOnHalf_ns}n ${TswDc_ns}n)`,
        `R_G3 g_q3_drv g_q3 4.7`,
        `V_G4 g_q4_drv ${skDc4} PULSE(0 {VGS_DC} 0 15n 15n ${tOnHalf_ns}n ${TswDc_ns}n)`,
        `R_G4 g_q4_drv g_q4 4.7`
      );
    } else {
      lines.push(
        `B_DCMD d_cmd_dc 0 V=limit(D_INIT_DC${sharedMcu ? '/max(0.75,V(vdc_ff))' : ''}+0.08*(VOUT_REF-V(v_out))/max(10,VOUT_REF)+200*idt((VOUT_REF-V(v_out))/max(10,VOUT_REF)),0.12,0.96)`,
        `B_G3 g_q3_drv ${skDc3} V={VGS_DC*0.5*(1+tanh(60*(sin(2*pi*(time/TSW_DC)-pi*V(d_cmd_dc)-pi*TDEAD_DC/TSW_DC)-sin(pi*TDEAD_DC/TSW_DC))))}`,
        `R_G3 g_q3_drv g_q3 4.7`,
        `B_G4 g_q4_drv ${skDc4} V={VGS_DC*0.5*(1+tanh(60*(-sin(2*pi*(time/TSW_DC)-pi*V(d_cmd_dc)-pi*TDEAD_DC/TSW_DC)-sin(pi*TDEAD_DC/TSW_DC))))}`,
        `R_G4 g_q4_drv g_q4 4.7`
      );
    }
  }

  lines.push(
    `L_LK sw_a pri_lk ${dcPassives.Llk_uH.toFixed(2)}u Rser=${llkRser}`,
    dcdcRes.isLLC
      ? `C_RES pri_lk pri_hot ${dcPassives.Cr_nF.toFixed(1)}n`
      : `C_BLK pri_lk pri_hot ${dcPassives.Cblk_uF.toFixed(2)}u Rser=${dcPassives.Cblk_esr_mOhm.toFixed(1)}m`
  );

  const emitSecSnubber = isSecRcSnubberActive(dcdcState);
  const emitSecRcd = isSecRcdClampActive(dcdcState);
  const combRcdLines = emitSecRcd
    ? [
        ...(dcdcState.txType === 'center-tapped' || dcdcState.txType === 'current-doubler'
          ? [
              `D_RCD1 sec_p rcd_clamp ${dcdcRes.secRcdDiode.mpn}`,
              `D_RCD2 sec_n rcd_clamp ${dcdcRes.secRcdDiode.mpn}`,
            ]
          : [`D_RCD v_rect_sec rcd_clamp ${dcdcRes.secRcdDiode.mpn}`]),
        `C_RCD rcd_clamp 0 ${dcdcRes.Crcd_nF}n`,
        `R_RCD rcd_clamp 0 ${dcdcRes.Rrcd_Ohm}`,
        dcdcRes.secRcdDiode.spiceModelLine,
      ]
    : [];

  if (dcdcState.txType === 'center-tapped') {
    lines.push(
      `L_PRI pri_hot isns_node ${Lpri_uH.toFixed(2)}u Rser=${Math.max(0.002, dcdcRes.Rpri_ac_mOhm * 1e-3).toFixed(4)}`,
      `R_ISNS isns_node sw_b ${rIsnsOhm}`,
      `L_SEC1 sec_p sec_ct ${Lsec_uH.toFixed(3)}u`,
      `L_SEC2 sec_ct sec_n ${Lsec_uH.toFixed(3)}u`,
      `K_TX L_PRI L_SEC1 L_SEC2 0.9995`,
      ...buildDcDcSrSpiceLines(dcdcState.txType, secModel, useSrMosfet, 'v_rect_sec', 'VGS_DC'),
      ...combRcdLines,
      ...(emitSecSnubber
        ? [
            `R_SNUB sec_ct snub_mid ${Math.max(2, dcdcRes.Rsnub_Ohm).toFixed(1)}`,
            `C_SNUB snub_mid 0 ${Math.max(220, Math.round(dcdcRes.Csnub_pF))}p`,
          ]
        : []),
      `L_OUT sec_ct v_out ${dcPassives.Lo_uH.toFixed(2)}u Rser=${loRser}`
    );
  } else if (dcdcState.txType === 'current-doubler') {
    lines.push(
      `L_PRI pri_hot isns_node ${Lpri_uH.toFixed(2)}u Rser=${Math.max(0.002, dcdcRes.Rpri_ac_mOhm * 1e-3).toFixed(4)}`,
      `R_ISNS isns_node sw_b ${rIsnsOhm}`,
      `L_SEC1 sec_p sec_n ${Lsec_uH.toFixed(3)}u`,
      `K_TX L_PRI L_SEC1 0.9995`,
      ...buildDcDcSrSpiceLines(dcdcState.txType, secModel, useSrMosfet, 'v_rect_sec', 'VGS_DC'),
      ...combRcdLines,
      ...(emitSecSnubber
        ? [
            `R_SNUB1 sec_p snub_p ${Math.max(2, dcdcRes.Rsnub_Ohm).toFixed(1)}`,
            `C_SNUB1 snub_p 0 ${Math.max(220, Math.round(dcdcRes.Csnub_pF))}p`,
            `R_SNUB2 sec_n snub_n ${Math.max(2, dcdcRes.Rsnub_Ohm).toFixed(1)}`,
            `C_SNUB2 snub_n 0 ${Math.max(220, Math.round(dcdcRes.Csnub_pF))}p`,
          ]
        : []),
      `L_OUT1 sec_p v_out ${dcPassives.Lo_uH.toFixed(2)}u Rser=${loRser}`,
      `L_OUT2 sec_n v_out ${dcPassives.Lo_uH.toFixed(2)}u Rser=${loRser}`
    );
  } else {
    lines.push(
      `L_PRI pri_hot isns_node ${Lpri_uH.toFixed(2)}u Rser=${Math.max(0.002, dcdcRes.Rpri_ac_mOhm * 1e-3).toFixed(4)}`,
      `R_ISNS isns_node sw_b ${rIsnsOhm}`,
      `L_SEC1 sec_p sec_n ${Lsec_uH.toFixed(3)}u`,
      `K_TX L_PRI L_SEC1 0.9995`,
      ...buildDcDcSrSpiceLines(dcdcState.txType, secModel, useSrMosfet, 'v_rect_sec', 'VGS_DC'),
      ...combRcdLines,
      ...(emitSecSnubber
        ? [
            `R_SNUB v_rect_sec snub_mid ${Math.max(2, dcdcRes.Rsnub_Ohm).toFixed(1)}`,
            `C_SNUB snub_mid 0 ${Math.max(220, Math.round(dcdcRes.Csnub_pF))}p`,
          ]
        : []),
      `L_OUT v_rect_sec v_out ${dcPassives.Lo_uH.toFixed(2)}u Rser=${loRser}`
    );
  }

  lines.push(
    ``,
    `* Hybrid Output Capacitor Bank & Load`,
    ...coutUnits.map(
      (u) => `${u.refDes} v_out 0 ${u.cap_uF}u Rser=${u.esr_mOhm}m Lser=${u.esl_nH}n ; ${u.label}`
    ),
    `R_LOAD v_out 0 ${Rload_Ohm.toFixed(3)}`,
    ``,
    `* Deduplicated Manufacturer Semiconductor .SUBCKT Models`,
    ...dedupeSpiceSubcktBlocks(
      Array.from(
        new Map<string, string>([
          [swModel.subcktName, swModel.spiceText],
          [isTotem ? lfSyncModel.subcktName : boostDiode.subcktName, isTotem ? lfSyncModel.spiceText : boostDiode.spiceText],
          [priModel.subcktName, priModel.spiceText],
          [secModel.subcktName, secModel.spiceText],
        ]).values()
      )
    ),
    ``,
    `.ic V(v_dc)=${acdcState.Vdc_bus_V.toFixed(1)} V(v_out)=${(dcdcState.Vout_V * 0.98).toFixed(2)} V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0`,
    `.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7`,
    `.tran 0 ${tStop_ms}m 0 100n`,
    `.meas TRAN Vdc_avg AVG V(v_dc) FROM ${tMeasStart_ms}m TO ${tStop_ms}m`,
    `.meas TRAN Vout_avg AVG V(v_out) FROM ${tMeasStart_ms}m TO ${tStop_ms}m`,
    `.plot V(v_dc) V(v_out) I(R_LOAD)`,
    acdcRes.nPhases === 2 || acdcState.topology === 'dual-boost-bridgeless'
      ? `.plot V(ac_in,ac_n) I(L_PFC1) I(L_PFC2)`
      : `.plot V(ac_in,ac_n) I(L_PFC1)`,
    dcdcState.txType === 'current-doubler'
      ? `.plot V(sw_a,sw_b) I(L_LK) I(L_OUT1)`
      : `.plot V(sw_a,sw_b) I(L_LK) I(L_OUT)`,
    `.backanno`,
    `.end`
  );

  return lines.join('\n');
}

/**
 * Generates an embedded C header file (powerstage_control_cfg.h) for TI C2000 / STM32G4
 * containing exact pre-warped Tustin coefficients, timing, and protection thresholds.
 */
export function generateControlFirmwareHeader(
  dcdcState: DcDcDesignState,
  dcdcRes: DcDcResults,
  acdcState: AcDcDesignState,
  acdcRes: AcDcResults,
  sharedMcu = true
): string {
  const ocpTripA = (dcdcRes.Iout_total_A * 1.35).toFixed(2);
  const ovpTripV = (dcdcState.Vout_V * 1.15).toFixed(2);
  const pfcOvpV = (acdcState.Vdc_bus_V * 1.12).toFixed(1);

  return `/**
 * @file powerstage_control_cfg.h
 * @brief Auto-generated by VoltCraft Power Electronics Studio
 * @date ${new Date().toISOString()}
 *
 * Target Architecture: ${
   sharedMcu
     ? 'Same Shared MCU (TI C2000 F2837xD / STM32G474 Dual-Stage Unified Firmware)'
     : 'Separate MCUs (MCU #1 PFC + MCU #2 DC-DC via Isolated PG_OK / Fault_Trip)'
 }
 */
#ifndef POWERSTAGE_CONTROL_CFG_H
#define POWERSTAGE_CONTROL_CFG_H

#ifdef __cplusplus
extern "C" {
#endif

/* ==================== SYSTEM MCU TOPOLOGY ==================== */
#define SYSTEM_SHARED_MCU           (${sharedMcu ? 1 : 0})
${
  sharedMcu
    ? `#define SHARED_MCU_PWM_SYNC_EN      (1)\n#define SHARED_MCU_VDC_FF_EN        (1)`
    : `#define DUAL_MCU_PG_OK_HANDSHAKE_US (100U)\n#define DUAL_MCU_ISO_LINK_BAUD      (1000000UL)`
}

/* ==================== DC-DC STAGE (${dcdcState.topology.toUpperCase()}) ==================== */
#define DCDC_VIN_NOM_V              (${dcdcState.Vin_nom_V.toFixed(2)}f)
#define DCDC_VOUT_REF_V             (${dcdcState.Vout_V.toFixed(3)}f)
#define DCDC_POUT_RATED_W           (${dcdcState.Pout_W.toFixed(1)}f)
#define DCDC_FSW_HZ                 (${(dcdcState.fsw_kHz * 1000).toFixed(0)}U)
#define DCDC_ISR_FREQ_HZ            (${(dcdcState.fs_digital_kHz * 1000).toFixed(0)}U)
#define DCDC_DEADTIME_NS            (${dcdcState.deadTime_ns.toFixed(0)}U)
#define DCDC_TURNS_RATIO_N          (${(dcdcRes.Np_actual / Math.max(1, dcdcRes.Ns_actual)).toFixed(4)}f)

/* Protection Thresholds */
#define DCDC_OVP_TRIP_V             (${ovpTripV}f)
#define DCDC_OCP_TRIP_A             (${ocpTripA}f)
#define DCDC_TJ_LIMIT_C             (${(dcdcState.Tj_max_limit_C ?? 125).toFixed(1)}f)

/* Digital Compensator (${dcdcState.controlType.toUpperCase()} — ${dcdcRes.isTwoZeroComp ? '3P3Z' : '2P2Z'}) */
#define DCDC_CTRL_IS_3P3Z           (${dcdcRes.isTwoZeroComp ? 1 : 0})
#define DCDC_CTRL_B0                (${dcdcRes.b0.toFixed(7)}f)
#define DCDC_CTRL_B1                (${dcdcRes.b1.toFixed(7)}f)
#define DCDC_CTRL_B2                (${dcdcRes.b2.toFixed(7)}f)
#define DCDC_CTRL_B3                (${dcdcRes.b3.toFixed(7)}f)
#define DCDC_CTRL_A1                (${dcdcRes.a1.toFixed(7)}f)
#define DCDC_CTRL_A2                (${dcdcRes.a2.toFixed(7)}f)
#define DCDC_CTRL_A3                (${dcdcRes.a3.toFixed(7)}f)

/* PCMC Slope Compensation & Charge Threshold */
#define DCDC_PCMC_SLOPE_V_US        (${dcdcRes.Se_ramp_V_us.toFixed(4)}f)
#define DCDC_PCMC_MC                (${dcdcState.slopeFactor_mc.toFixed(3)}f)
#define DCDC_PCMC_QP_WC             (${dcdcRes.Qp_subharmonic_wc.toFixed(3)}f)
#define DCDC_TYPE2_IS_OTA           (${dcdcRes.type2Architecture === 'ota' ? 1 : 0})
#define DCDC_TYPE2_R1_KOHM          (${(dcdcRes.type2Architecture === 'ota' ? dcdcRes.R1_ota_kOhm : dcdcRes.R1_kOhm).toFixed(2)}f)
#define DCDC_TYPE2_R2_KOHM          (${(dcdcRes.type2Architecture === 'ota' ? dcdcRes.R2_ota_kOhm : dcdcRes.R2_kOhm).toFixed(2)}f)
#define DCDC_TYPE2_C1_NF            (${(dcdcRes.type2Architecture === 'ota' ? dcdcRes.C1_ota_e24_nF : dcdcRes.C1_e24_nF).toFixed(2)}f)
#define DCDC_TYPE2_C2_PF            (${(dcdcRes.type2Architecture === 'ota' ? dcdcRes.C2_ota_e24_pF : dcdcRes.C2_e24_pF).toFixed(0)}f)
#define DCDC_CHARGE_VTH_V           (${dcdcRes.Vth_charge_V.toFixed(3)}f)

/* ==================== AC-DC PFC STAGE (${acdcState.topology.toUpperCase()}) ==================== */
#define ACDC_VAC_NOM_RMS_V          (${acdcState.Vac_rms_V.toFixed(1)}f)
#define ACDC_LINE_FREQ_HZ           (${acdcState.f_line_Hz.toFixed(1)}f)
#define ACDC_VDC_BUS_REF_V          (${acdcState.Vdc_bus_V.toFixed(1)}f)
#define ACDC_VDC_OVP_TRIP_V         (${pfcOvpV}f)
#define ACDC_FSW_HZ                 (${(acdcState.fsw_kHz * 1000).toFixed(0)}U)

/* Inner Current Loop 2P2Z Coefficients */
#define ACDC_I_B0                   (${acdcRes.b0_i.toFixed(7)}f)
#define ACDC_I_B1                   (${acdcRes.b1_i.toFixed(7)}f)
#define ACDC_I_B2                   (${acdcRes.b2_i.toFixed(7)}f)
#define ACDC_I_A1                   (${acdcRes.a1_i.toFixed(7)}f)
#define ACDC_I_A2                   (${acdcRes.a2_i.toFixed(7)}f)

/* Outer Voltage PI Gains */
#define ACDC_V_KP                   (${acdcRes.Kp_v.toFixed(6)}f)
#define ACDC_V_KI                   (${acdcRes.Ki_v.toFixed(6)}f)

#ifdef __cplusplus
}
#endif

#endif /* POWERSTAGE_CONTROL_CFG_H */
`;
}
