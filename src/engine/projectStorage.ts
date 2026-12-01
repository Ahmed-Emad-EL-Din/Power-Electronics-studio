import {
  ACDC_PRESETS,
  AcDcDesignState,
  CORE_DATABASE,
  DCDC_PRESETS,
  DcDcDesignState,
  MATERIAL_DATABASE,
  SEMICONDUCTOR_DATABASE,
} from '../data/databases';
import { PerCapConfig, PerInductorConfig } from './passiveDesignEngine';
import { ProjectOutputMode, SystemLinkConfig } from './systemCascadeEngine';

function finiteOr<T extends number>(val: unknown, fallback: T, min = -Infinity, max = Infinity): number {
  return typeof val === 'number' && Number.isFinite(val) ? Math.min(max, Math.max(min, val)) : fallback;
}

export function normalizeImportedDcDcState(raw: Partial<DcDcDesignState>): DcDcDesignState {
  const base = DCDC_PRESETS[0].state;
  const merged: DcDcDesignState = {
    ...base,
    ...raw,
  };

  if (raw.cinBank && typeof raw.cinBank === 'object' && Array.isArray(raw.cinBank.branches) && raw.cinBank.branches.length > 0) {
    merged.cinBank = raw.cinBank;
  } else if (!raw.cinBank) {
    delete merged.cinBank;
  }

  if (raw.coutBank && typeof raw.coutBank === 'object' && Array.isArray(raw.coutBank.branches) && raw.coutBank.branches.length > 0) {
    merged.coutBank = raw.coutBank;
  } else if (!raw.coutBank) {
    delete merged.coutBank;
  }

  merged.Vin_min_V = finiteOr(raw.Vin_min_V, base.Vin_min_V, 20, 1500);
  merged.Vin_nom_V = finiteOr(raw.Vin_nom_V, base.Vin_nom_V, merged.Vin_min_V, 1500);
  merged.Vin_max_V = finiteOr(raw.Vin_max_V, base.Vin_max_V, merged.Vin_nom_V, 1500);
  merged.Vout_V = finiteOr(raw.Vout_V, base.Vout_V, 3.3, 1200);
  if (raw.isBatteryCharger !== undefined) merged.isBatteryCharger = Boolean(raw.isBatteryCharger);
  if (raw.Vout_min_V !== undefined) merged.Vout_min_V = finiteOr(raw.Vout_min_V, merged.Vout_V * 0.72, 3.3, 1200);
  if (raw.Vout_max_V !== undefined) merged.Vout_max_V = finiteOr(raw.Vout_max_V, merged.Vout_V * 1.18, merged.Vout_V, 1400);
  if (raw.Iout_max_A !== undefined) merged.Iout_max_A = finiteOr(raw.Iout_max_A, 80, 0.5, 1000);
  if (raw.Iout_ripple_max_pct !== undefined) merged.Iout_ripple_max_pct = finiteOr(raw.Iout_ripple_max_pct, 30, 2, 100);
  if (raw.Vout_ripple_max_pct !== undefined) merged.Vout_ripple_max_pct = finiteOr(raw.Vout_ripple_max_pct, 0.5, 0.05, 10);
  merged.Pout_W = finiteOr(raw.Pout_W, base.Pout_W, 50, 250000);
  merged.fsw_kHz = finiteOr(raw.fsw_kHz, base.fsw_kHz, 10, 1500);
  merged.deadTime_ns = finiteOr(raw.deadTime_ns, base.deadTime_ns, 20, 2000);
  merged.Np_turns = Math.max(1, Math.round(finiteOr(raw.Np_turns, base.Np_turns, 1, 200)));
  merged.Ns_turns = Math.max(1, Math.round(finiteOr(raw.Ns_turns, base.Ns_turns, 1, 200)));
  merged.turnsRatio_n = finiteOr(
    raw.turnsRatio_n,
    merged.Np_turns / merged.Ns_turns,
    0.1,
    50
  );
  merged.Llk_uH = finiteOr(raw.Llk_uH, base.Llk_uH, 0.2, 1000);
  merged.Lm_uH = finiteOr(raw.Lm_uH, base.Lm_uH, 5, 50000);
  merged.Lo_uH = finiteOr(raw.Lo_uH, base.Lo_uH, 0.5, 5000);
  merged.Co_uF = finiteOr(raw.Co_uF, base.Co_uF, 1, 100000);
  merged.Rsense_mOhm = finiteOr(raw.Rsense_mOhm, base.Rsense_mOhm, 0.5, 200);
  merged.Vgs_drive_V = finiteOr(raw.Vgs_drive_V, base.Vgs_drive_V, 5, 22);

  if (raw.clampVariant === 'sec-rcd-clamp' && raw.secRcdClampEnabled === undefined) {
    merged.secRcdClampEnabled = true;
  }

  if (!CORE_DATABASE.some((c) => c.id === merged.coreId)) merged.coreId = base.coreId;
  if (!MATERIAL_DATABASE.some((m) => m.id === merged.materialId)) merged.materialId = base.materialId;

  const priValid = SEMICONDUCTOR_DATABASE.find((d) => d.id === merged.priDeviceId);
  if (!priValid) merged.priDeviceId = base.priDeviceId;

  const secValid = SEMICONDUCTOR_DATABASE.find((d) => d.id === merged.secDeviceId);
  if (!secValid) {
    merged.secDeviceId =
      merged.rectMode === 'schottky-diode' ? 'C4D20120D' : base.secDeviceId;
  } else if (merged.rectMode === 'sync-fet' && secValid.tech === 'SiC Schottky') {
    merged.secDeviceId = base.secDeviceId;
  } else if (merged.rectMode === 'schottky-diode' && secValid.tech !== 'SiC Schottky') {
    merged.secDeviceId = 'C4D20120D';
  }

  return merged;
}

export function normalizeImportedAcDcState(raw: Partial<AcDcDesignState>): AcDcDesignState {
  const base = ACDC_PRESETS[0].state;
  const merged: AcDcDesignState = {
    ...base,
    ...raw,
  };
  if (raw.cdcBank && typeof raw.cdcBank === 'object' && Array.isArray(raw.cdcBank.branches) && raw.cdcBank.branches.length > 0) {
    merged.cdcBank = raw.cdcBank;
  } else if (!raw.cdcBank) {
    delete merged.cdcBank;
  }
  merged.Vac_rms_V = finiteOr(raw.Vac_rms_V, base.Vac_rms_V, 48, 690);
  merged.Vac_min_V = finiteOr(raw.Vac_min_V, base.Vac_min_V, 40, merged.Vac_rms_V);
  merged.Vac_max_V = finiteOr(raw.Vac_max_V, base.Vac_max_V, merged.Vac_rms_V, 800);
  merged.Vdc_bus_V = finiteOr(raw.Vdc_bus_V, base.Vdc_bus_V, 100, 1500);
  merged.Pout_W = finiteOr(raw.Pout_W, base.Pout_W, 50, 250000);
  merged.fsw_kHz = finiteOr(raw.fsw_kHz, base.fsw_kHz, 10, 1500);
  merged.Lpfc_uH = finiteOr(raw.Lpfc_uH, base.Lpfc_uH, 5, 5000);
  merged.Cdc_uF = finiteOr(raw.Cdc_uF, base.Cdc_uF, 10, 100000);
  if (!SEMICONDUCTOR_DATABASE.some((d) => d.id === merged.fastSwitchId)) {
    merged.fastSwitchId = base.fastSwitchId;
  }
  return merged;
}

export interface PowerStudioProjectFile {
  schemaVersion: 2;
  name: string;
  savedAt: string;
  systemLink: SystemLinkConfig & { outputMode: ProjectOutputMode };
  dcdcState: DcDcDesignState;
  acdcState: AcDcDesignState;
  inductorConfigs: Record<string, PerInductorConfig>;
  capacitorConfigs: Record<string, PerCapConfig>;
}

export interface SavedProjectEntry {
  id: string;
  name: string;
  savedAt: string;
  project: PowerStudioProjectFile;
}

export interface StudioWorkspaceSnapshot {
  dcdcState: DcDcDesignState;
  acdcState: AcDcDesignState;
  inductorConfigs: Record<string, PerInductorConfig>;
  capacitorConfigs: Record<string, PerCapConfig>;
  systemLink: SystemLinkConfig;
  label?: string;
}

export interface HistoryStack<T> {
  past: T[];
  present: T;
  future: T[];
  maxSize: number;
}

const PROJECTS_STORAGE_KEY = 'voltcraft_saved_projects_v2';
const AUTOSAVE_STORAGE_KEY = 'voltcraft_autosave_v2';

export function buildProjectFile(
  name: string,
  snapshot: StudioWorkspaceSnapshot
): PowerStudioProjectFile {
  const inferredMode: ProjectOutputMode =
    snapshot.systemLink.outputMode ??
    (snapshot.systemLink.linkBusVoltage || snapshot.systemLink.linkLoadPower ? 'combined' : 'dcdc-only');
  return {
    schemaVersion: 2,
    name: name.trim() || 'Untitled Power Stage',
    savedAt: new Date().toISOString(),
    systemLink: {
      ...snapshot.systemLink,
      outputMode: inferredMode,
      sharedMcu: snapshot.systemLink.sharedMcu ?? true,
    },
    dcdcState: { ...snapshot.dcdcState },
    acdcState: { ...snapshot.acdcState },
    inductorConfigs: structuredCloneSafe(snapshot.inductorConfigs),
    capacitorConfigs: structuredCloneSafe(snapshot.capacitorConfigs),
  };
}

function structuredCloneSafe<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

export function parseImportedProjectJson(
  rawText: string,
  fallback: StudioWorkspaceSnapshot
): { ok: true; project: PowerStudioProjectFile; importKind: string } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? `Invalid JSON: ${err.message}` : 'Invalid JSON file.',
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'JSON root must be an object.' };
  }

  const obj = parsed as Record<string, unknown>;

  // Case 1: Full v2 Studio Project File
  if (obj.schemaVersion === 2 && obj.dcdcState && obj.acdcState) {
    const dcdcRaw = obj.dcdcState as Partial<DcDcDesignState>;
    const acdcRaw = obj.acdcState as Partial<AcDcDesignState>;
    const linkRaw = (obj.systemLink as Partial<SystemLinkConfig>) || {};
    return {
      ok: true,
      importKind: 'Full Studio Project (v2)',
      project: {
        schemaVersion: 2,
        name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Imported Studio Project',
        savedAt: typeof obj.savedAt === 'string' ? obj.savedAt : new Date().toISOString(),
        systemLink: {
          outputMode:
            linkRaw.outputMode === 'dcdc-only' || linkRaw.outputMode === 'acdc-only' || linkRaw.outputMode === 'combined'
              ? linkRaw.outputMode
              : linkRaw.linkBusVoltage || linkRaw.linkLoadPower
              ? 'combined'
              : 'dcdc-only',
          linkBusVoltage: Boolean(linkRaw.linkBusVoltage),
          linkLoadPower: Boolean(linkRaw.linkLoadPower),
          sharedMcu: linkRaw.sharedMcu === undefined ? true : Boolean(linkRaw.sharedMcu),
          ...(typeof linkRaw.dcdcSimTime_us === 'number' && Number.isFinite(linkRaw.dcdcSimTime_us)
            ? { dcdcSimTime_us: Math.max(50, Math.round(linkRaw.dcdcSimTime_us)) }
            : {}),
          ...(typeof linkRaw.acdcSimTime_ms === 'number' && Number.isFinite(linkRaw.acdcSimTime_ms)
            ? { acdcSimTime_ms: Math.max(1, Number(linkRaw.acdcSimTime_ms.toFixed(1))) }
            : {}),
          ...(typeof linkRaw.combinedSimTime_ms === 'number' && Number.isFinite(linkRaw.combinedSimTime_ms)
            ? { combinedSimTime_ms: Math.max(1, Number(linkRaw.combinedSimTime_ms.toFixed(1))) }
            : {}),
        },
        dcdcState: normalizeImportedDcDcState(dcdcRaw),
        acdcState: normalizeImportedAcDcState(acdcRaw),
        inductorConfigs:
          obj.inductorConfigs && typeof obj.inductorConfigs === 'object'
            ? (obj.inductorConfigs as Record<string, PerInductorConfig>)
            : {},
        capacitorConfigs:
          obj.capacitorConfigs && typeof obj.capacitorConfigs === 'object'
            ? (obj.capacitorConfigs as Record<string, PerCapConfig>)
            : {},
      },
    };
  }

  // Case 2: v1 Single-Domain Export ({ domain: 'dc-dc-isolated' | 'ac-dc-pfc', state })
  if (obj.domain === 'dc-dc-isolated' && obj.state && typeof obj.state === 'object') {
    const dcdcRaw = obj.state as Partial<DcDcDesignState>;
    return {
      ok: true,
      importKind: 'DC-DC Design Export (v1)',
      project: buildProjectFile(dcdcRaw.presetName || 'Imported DC-DC Design', {
        ...fallback,
        dcdcState: normalizeImportedDcDcState(dcdcRaw),
      }),
    };
  }

  if (obj.domain === 'ac-dc-pfc' && obj.state && typeof obj.state === 'object') {
    const acdcRaw = obj.state as Partial<AcDcDesignState>;
    return {
      ok: true,
      importKind: 'AC-DC PFC Design Export (v1)',
      project: buildProjectFile(acdcRaw.presetName || 'Imported AC-DC Design', {
        ...fallback,
        acdcState: normalizeImportedAcDcState(acdcRaw),
      }),
    };
  }

  // Case 3: Raw DcDcDesignState or AcDcDesignState object
  if (typeof obj.Vin_nom_V === 'number' && typeof obj.Vout_V === 'number') {
    return {
      ok: true,
      importKind: 'Raw DC-DC State JSON',
      project: buildProjectFile('Imported DC-DC State', {
        ...fallback,
        dcdcState: normalizeImportedDcDcState(obj as Partial<DcDcDesignState>),
      }),
    };
  }

  if (typeof obj.Vac_rms_V === 'number' && typeof obj.Vdc_bus_V === 'number') {
    return {
      ok: true,
      importKind: 'Raw AC-DC State JSON',
      project: buildProjectFile('Imported AC-DC State', {
        ...fallback,
        acdcState: normalizeImportedAcDcState(obj as Partial<AcDcDesignState>),
      }),
    };
  }

  return {
    ok: false,
    error: 'Unrecognized JSON structure. Expected VoltCraft Studio v2 project or v1 domain export.',
  };
}

export function loadSavedProjects(): SavedProjectEntry[] {
  try {
    const raw = localStorage.getItem(PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedProjectEntry =>
        Boolean(item && typeof item.id === 'string' && item.project?.dcdcState && item.project?.acdcState)
    );
  } catch {
    return [];
  }
}

export function saveNamedProject(
  name: string,
  snapshot: StudioWorkspaceSnapshot
): SavedProjectEntry[] {
  const existing = loadSavedProjects();
  const entry: SavedProjectEntry = {
    id: `proj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim() || 'Untitled Power Stage',
    savedAt: new Date().toISOString(),
    project: buildProjectFile(name, snapshot),
  };
  const next = [entry, ...existing].slice(0, 25);
  try {
    localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
  return next;
}

export function deleteSavedProject(id: string): SavedProjectEntry[] {
  const next = loadSavedProjects().filter((p) => p.id !== id);
  try {
    localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function saveAutosaveProject(snapshot: StudioWorkspaceSnapshot): void {
  try {
    const file = buildProjectFile('Autosave Session', snapshot);
    localStorage.setItem(AUTOSAVE_STORAGE_KEY, JSON.stringify(file));
  } catch {
    // ignore storage errors
  }
}

export function loadAutosaveProject(): PowerStudioProjectFile | null {
  try {
    const raw = localStorage.getItem(AUTOSAVE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PowerStudioProjectFile;
    if (parsed?.schemaVersion === 2 && parsed.dcdcState && parsed.acdcState) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function createHistory<T>(initial: T, maxSize = 40): HistoryStack<T> {
  return {
    past: [],
    present: initial,
    future: [],
    maxSize,
  };
}

export function pushHistoryState<T>(
  stack: HistoryStack<T>,
  nextPresent: T,
  isEqual?: (a: T, b: T) => boolean
): HistoryStack<T> {
  if (isEqual ? isEqual(stack.present, nextPresent) : JSON.stringify(stack.present) === JSON.stringify(nextPresent)) {
    return stack;
  }
  const past = [...stack.past, stack.present].slice(-stack.maxSize);
  return {
    ...stack,
    past,
    present: nextPresent,
    future: [],
  };
}

export function undoHistory<T>(stack: HistoryStack<T>): HistoryStack<T> {
  if (stack.past.length === 0) return stack;
  const previous = stack.past[stack.past.length - 1];
  const past = stack.past.slice(0, -1);
  return {
    ...stack,
    past,
    present: previous,
    future: [stack.present, ...stack.future].slice(0, stack.maxSize),
  };
}

export function redoHistory<T>(stack: HistoryStack<T>): HistoryStack<T> {
  if (stack.future.length === 0) return stack;
  const next = stack.future[0];
  const future = stack.future.slice(1);
  return {
    ...stack,
    past: [...stack.past, stack.present].slice(-stack.maxSize),
    present: next,
    future,
  };
}
