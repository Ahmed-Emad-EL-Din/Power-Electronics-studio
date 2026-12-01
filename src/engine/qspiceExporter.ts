// ============================================================================
// QSPICE FULL SIMULATION SUITE EXPORTER (.zip)
// Aligned with QSPICE64 native file & C++ DLL specifications:
//  - <base>.qsch       : Ready-to-run primary QSPICE schematic (\xff\xd8\xff\xdb +
//                        Latin-1 CRLF), native PULSE gate drives + manufacturer
//                        .SUBCKT FETs/diodes + L2/K_TX + Type-II compensator.
//                        Press Run (F5) immediately with zero DLL compilation.
//  - <base>_cblock.qsch: Optional C++ Ø(.DLL) closed-loop schematic matching
//                        QSPICE Ø(.DLL) tag syntax («symbol / «type: Ø(.DLL)»).
//  - symbols/*.qsym    : 4-byte header (\xff\xd8\xff\xdb) + Latin-1 CRLF symbols
//  - voltcraft_models.lib : Standalone manufacturer .SUBCKT library
//  - <base>_ctrl.cpp   : C++98 / DMC (dmc -mn -WD) & MSVC Ø(.DLL) controller
//  - <base>.cir        : Standalone SPICE/QSPICE ASCII netlist
//  - <base>.qraw       : QSPICE64 binary waveform file (Flags: real + <f8 IEEE-754)
// ============================================================================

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
import {
  generateAcDcSpiceNetlist,
  generateCombinedSystemSpiceNetlist,
  generateDcDcSpiceNetlist,
} from './spiceNetlistExporter';
import { runTransientLoadStep } from './transientOdeSolver';
import { buildQspiceBinaryFile, buildZipArchive, encodeLatin1, ZipEntry } from './zipBuilder';

export interface QspiceDesignOverrides {
  inductorConfigs?: Record<string, PerInductorConfig>;
  capacitorConfigs?: Record<string, PerCapConfig>;
}

export interface QspiceSimulationBundle {
  baseName: string;
  qschFileName: string;
  qschContent: string;
  cblockQschFileName: string;
  cblockQschContent: string;
  qsymFiles: { path: string; content: string }[];
  libFileName: string;
  libContent: string;
  qrawFileName: string;
  qrawContent: string;
  qrawBytes: Uint8Array;
  cirFileName: string;
  cirContent: string;
  cppFileName: string;
  cppContent: string;
  readmeContent: string;
  zipBytes: Uint8Array;
}

function sanitizeBase(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'voltcraft_design';
}

function toCrlf(s: string): string {
  return s.replace(/\r?\n/g, '\r\n');
}

// Inline UTF-8 BOM prefix required inside top-level QSPICE «text» directive strings
const QSPICE_UTF8_BOM = '\xef\xbb\xbf';

function toQspiceLatin1Text(s: string): string {
  return s
    .replace(/[—–]/g, '--')
    .replace(/·/g, '|')
    .replace(/Ω/g, 'Ohm')
    .replace(/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff]/g, '');
}

// ============================================================================
// 1. AUTHENTIC QSPICE BUILT-IN SYMBOL TEMPLATES WITH HORIZONTAL TEXT ALIGNMENT
//    Rotation text flags (verified against QSPICE64 Flyback_sim.qsch):
//      rot=0  : 7 = left-aligned right of symbol; 11 = right-aligned left of symbol
//      rot=2  : 110 = horizontal centered ABOVE; 109 = horizontal centered BELOW
//      rot=6  : 46 = horizontal centered ABOVE; 45 = horizontal centered BELOW
//      rot=12 : 75 = mirror-X left-aligned right of symbol
// ============================================================================

function qsymV(
  ref: string,
  value: string,
  x: number,
  y: number,
  rot = 0,
  valueBelow = false
): string[] {
  const valLine = valueBelow
    ? `      «text (-120,-520) 0.85 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`
    : `      «text (160,-100) 0.95 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`;

  return [
    `  «component (${x},${y}) ${rot} 0`,
    `    «symbol V`,
    `      «type: V»`,
    `      «description: Independent Voltage Source»`,
    `      «shorted pins: false»`,
    `      «line (0,-130) (0,-200) 0 0 0x1000000 -1 -1»`,
    `      «line (0,200) (0,130) 0 0 0x1000000 -1 -1»`,
    `      «rect (-25,77) (25,73) 0 0 0 0x1000000 0x3000000 -1 0 -1»`,
    `      «rect (-2,50) (2,100) 0 0 0 0x1000000 0x3000000 -1 0 -1»`,
    `      «rect (-25,-73) (25,-77) 0 0 0 0x1000000 0x3000000 -1 0 -1»`,
    `      «ellipse (-130,130) (130,-130) 0 0 0 0x1000000 0x1000000 -1 -1»`,
    `      «text (160,110) 1 7 0 0x1000000 -1 -1 "${ref}"»`,
    valLine,
    `      «pin (0,200) (0,0) 1 0 0 0x0 -1 "+"»`,
    `      «pin (0,-200) (0,0) 1 0 0 0x0 -1 "-"»`,
    `    »`,
    `  »`,
  ];
}

function qsymR(ref: string, value: string, x: number, y: number, rot = 0): string[] {
  const textLines =
    rot === 2
      ? [
          `      «text (110,0) 1 110 0 0x1000000 -1 -1 "${ref}"»`,
          `      «text (-110,0) 0.95 109 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`,
        ]
      : [
          `      «text (130,110) 1 7 0 0x1000000 -1 -1 "${ref}"»`,
          `      «text (130,-110) 0.95 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`,
        ];

  return [
    `  «component (${x},${y}) ${rot} 0`,
    `    «symbol R`,
    `      «type: R»`,
    `      «description: Resistor(USA Style Symbol)»`,
    `      «shorted pins: false»`,
    `      «line (0,200) (0,180) 0 0 0x1000000 -1 -1»`,
    `      «line (0,-180) (0,-200) 0 0 0x1000000 -1 -1»`,
    `      «zigzag (-80,180) (80,-180) 0 0 0 0x1000000 -1 -1»`,
    ...textLines,
    `      «pin (0,200) (0,0) 1 0 0 0x0 -1 "1"»`,
    `      «pin (0,-200) (0,0) 1 0 0 0x0 -1 "2"»`,
    `    »`,
    `  »`,
  ];
}

function qsymC(
  ref: string,
  value: string,
  x: number,
  y: number,
  rot = 0,
  spiceLine?: string
): string[] {
  const textLines =
    rot === 2
      ? [
          `      «text (140,0) 1 110 0 0x1000000 -1 -1 "${ref}"»`,
          `      «text (-140,0) 0.95 109 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`,
          ...(spiceLine
            ? [`      «text (-270,0) 0.78 109 0 0x1000000 -1 -1 "${toQspiceLatin1Text(spiceLine)}"»`]
            : []),
        ]
      : [
          `      «text (160,120) 1 7 0 0x1000000 -1 -1 "${ref}"»`,
          `      «text (160,-80) 0.95 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`,
          ...(spiceLine
            ? [`      «text (160,-230) 0.78 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(spiceLine)}"»`]
            : []),
        ];

  return [
    `  «component (${x},${y}) ${rot} 0`,
    `    «symbol C`,
    `      «type: C»`,
    `      «description: Capacitor»`,
    `      «shorted pins: false»`,
    `      «line (0,200) (0,40) 0 0 0x1000000 -1 -1»`,
    `      «line (0,-40) (0,-200) 0 0 0x1000000 -1 -1»`,
    `      «rect (-130,-40) (130,-30) 0 0 0 0x1000000 0x3000000 -1 0 -1»`,
    `      «rect (-130,30) (130,40) 0 0 0 0x1000000 0x3000000 -1 0 -1»`,
    ...textLines,
    `      «pin (0,200) (0,0) 1 0 0 0x0 -1 "+"»`,
    `      «pin (0,-200) (0,0) 1 0 0 0x0 -1 "-"»`,
    `    »`,
    `  »`,
  ];
}

function qsymL(
  ref: string,
  value: string,
  x: number,
  y: number,
  rot = 2,
  withDot = false,
  spiceLine?: string,
  textSide: 'auto' | 'left' | 'right' = 'auto'
): string[] {
  const symName = withDot ? 'L2' : 'L';
  const dotLines = withDot
    ? [`      «ellipse (-60,160) (-30,130) 0 0 0 0x1000000 0x3000000 -1 -1»`]
    : [];

  let textLines: string[];
  if (rot === 2) {
    textLines = [
      `      «text (110,0) 1 110 0 0x1000000 -1 -1 "${ref}"»`,
      `      «text (-110,0) 0.95 109 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`,
      ...(spiceLine
        ? [`      «text (-240,0) 0.85 109 0 0x1000000 -1 -1 "${toQspiceLatin1Text(spiceLine)}"»`]
        : []),
    ];
  } else if (rot === 12) {
    textLines = [
      `      «text (150,120) 1 75 0 0x1000000 -1 -1 "${ref}"»`,
      `      «text (150,-60) 0.95 75 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`,
      ...(spiceLine
        ? [`      «text (150,-220) 0.85 75 0 0x1000000 -1 -1 "${toQspiceLatin1Text(spiceLine)}"»`]
        : []),
    ];
  } else if (textSide === 'left') {
    textLines = [
      `      «text (-160,120) 1 11 0 0x1000000 -1 -1 "${ref}"»`,
      `      «text (-160,-60) 0.95 11 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`,
      ...(spiceLine
        ? [`      «text (-160,-220) 0.85 11 0 0x1000000 -1 -1 "${toQspiceLatin1Text(spiceLine)}"»`]
        : []),
    ];
  } else {
    textLines = [
      `      «text (150,120) 1 7 0 0x1000000 -1 -1 "${ref}"»`,
      `      «text (150,-60) 0.95 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(value)}"»`,
      ...(spiceLine
        ? [`      «text (150,-220) 0.85 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(spiceLine)}"»`]
        : []),
    ];
  }

  return [
    `  «component (${x},${y}) ${rot} 0`,
    `    «symbol ${symName}`,
    `      «type: L»`,
    `      «description: ${withDot ? 'Inductor Showing Phasing Dot' : 'Inductor'}»`,
    `      «shorted pins: false»`,
    `      «line (0,200) (0,180) 0 0 0x1000000 -1 -1»`,
    `      «line (0,-200) (0,-180) 0 0 0x1000000 -1 -1»`,
    ...dotLines,
    `      «coil (-80,180) (80,-180) 0 0 0 0x1000000 -1 -1»`,
    ...textLines,
    `      «pin (0,200) (0,0) 1 0 0 0x0 -1 "1"»`,
    `      «pin (0,-200) (0,0) 1 0 0 0x0 -1 "2"»`,
    `    »`,
    `  »`,
  ];
}

/**
 * QSPICE NMOS symbol bound to a manufacturer .SUBCKT («type: X»).
 * Pins at rot=0:
 * - 3-pin: D=(x+100, y+200), G=(x-200, y), S=(x+100, y-200).
 * - 4-pin Kelvin: D=(x+100, y+200), G=(x-200, y), S=(x+100, y-200), SK=(x-100, y-200).
 * Library is loaded once globally via `.lib voltcraft_models.lib`.
 */
function qsymNmosSubckt(
  ref: string,
  subcktName: string,
  x: number,
  y: number,
  hasKelvinPin = false
): string[] {
  return [
    `  «component (${x},${y}) 0 0`,
    `    «symbol ${hasKelvinPin ? 'NMOS_KELVIN' : 'NMOS'}`,
    `      «type: X»`,
    `      «description: N-Channel Power Switch (.SUBCKT ${subcktName}${hasKelvinPin ? ' 4-pin Kelvin' : ''})»`,
    `      «shorted pins: false»`,
    `      «line (100,200) (100,150) 0 0 0x1000000 -1 -1»`,
    `      «line (100,-150) (100,-200) 0 0 0x1000000 -1 -1»`,
    ...(hasKelvinPin
      ? [
          `      «line (-50,-150) (-100,-150) 0 0 0x1000000 -1 -1»`,
          `      «line (-100,-150) (-100,-200) 0 0 0x1000000 -1 -1»`,
        ]
      : []),
    `      «line (-100,150) (-100,-150) 0 0 0x1000000 -1 -1»`,
    `      «line (-100,0) (-200,0) 0 0 0x1000000 -1 -1»`,
    `      «line (100,-150) (-50,-150) 0 0 0x1000000 -1 -1»`,
    `      «line (100,150) (-50,150) 0 0 0x1000000 -1 -1»`,
    `      «line (-50,150) (-50,-150) 0 0 0x1000000 -1 -1»`,
    `      «triangle (70,-150) (-25,-125) (-25,-175) 0 0 0x1000000 0x3000000 -1 -1»`,
    `      «text (160,110) 1 7 0 0x1000000 -1 -1 "${ref}"»`,
    `      «text (160,-110) 0.85 7 0 0x1000000 -1 -1 "${subcktName}"»`,
    `      «pin (100,200) (0,0) 1 0 0 0x0 -1 "D"»`,
    `      «pin (-200,0) (0,0) 1 0 0 0x0 -1 "G"»`,
    `      «pin (100,-200) (0,0) 1 0 0 0x0 -1 "S"»`,
    ...(hasKelvinPin ? [`      «pin (-100,-200) (0,0) 1 0 0 0x0 -1 "SK"»`] : []),
    `    »`,
    `  »`,
  ];
}

/**
 * QSPICE Diode symbol bound to a manufacturer .SUBCKT («type: X»).
 * Pins at rot=0: A=(x, y-200), K=(x, y+200).
 * Pins at rot=6 (270° CCW): A=(x-200, y), K=(x+200, y).
 */
function qsymDiodeSubckt(ref: string, subcktName: string, x: number, y: number, rot = 0): string[] {
  const textLines =
    rot === 6
      ? [
          `      «text (-130,0) 1 46 0 0x1000000 -1 -1 "${ref}"»`,
          `      «text (130,0) 0.85 45 0 0x1000000 -1 -1 "${subcktName}"»`,
        ]
      : rot === 2
        ? [
            `      «text (130,0) 1 110 0 0x1000000 -1 -1 "${ref}"»`,
            `      «text (-130,0) 0.85 109 0 0x1000000 -1 -1 "${subcktName}"»`,
          ]
        : [
            `      «text (150,90) 1 7 0 0x1000000 -1 -1 "${ref}"»`,
            `      «text (150,-90) 0.85 7 0 0x1000000 -1 -1 "${subcktName}"»`,
          ];

  return [
    `  «component (${x},${y}) ${rot} 0`,
    `    «symbol D`,
    `      «type: X»`,
    `      «description: Power Diode / SR Rectifier (.SUBCKT ${subcktName})»`,
    `      «shorted pins: false»`,
    `      «line (100,80) (-100,80) 0 0 0x1000000 -1 -1»`,
    `      «line (0,200) (0,80) 0 0 0x1000000 -1 -1»`,
    `      «line (0,-200) (0,-70) 0 0 0x1000000 -1 -1»`,
    `      «triangle (0,80) (100,-70) (-100,-70) 0 0 0x1000000 0x2000000 -1 -1»`,
    ...textLines,
      `      «pin (0,-200) (0,0) 1 0 0 0x0 -1 "A"»`,
      `      «pin (0,200) (0,0) 1 0 0 0x0 -1 "K"»`,
    `    »`,
    `  »`,
  ];
}

/** Native SPICE Diode («type: D») bound to a .MODEL card (e.g. D_CLMP_FAST). */
function qsymDiodeNative(
  ref: string,
  modelName: string,
  x: number,
  y: number,
  rot = 0,
  textSide: 'right' | 'left' = 'right'
): string[] {
  const textLines =
    textSide === 'left'
      ? [
          `      «text (-150,90) 1 11 0 0x1000000 -1 -1 "${ref}"»`,
          `      «text (-150,-90) 0.85 11 0 0x1000000 -1 -1 "${modelName}"»`,
        ]
      : [
          `      «text (150,90) 1 7 0 0x1000000 -1 -1 "${ref}"»`,
          `      «text (150,-90) 0.85 7 0 0x1000000 -1 -1 "${modelName}"»`,
        ];
  return [
    `  «component (${x},${y}) ${rot} 0`,
    `    «symbol D`,
    `      «type: D»`,
    `      «description: Fast Clamp Diode (${modelName})»`,
    `      «shorted pins: false»`,
    `      «line (100,80) (-100,80) 0 0 0x1000000 -1 -1»`,
    `      «line (0,200) (0,80) 0 0 0x1000000 -1 -1»`,
    `      «line (0,-200) (0,-70) 0 0 0x1000000 -1 -1»`,
    `      «triangle (0,80) (100,-70) (-100,-70) 0 0 0x1000000 0x2000000 -1 -1»`,
    ...textLines,
    `      «pin (0,-200) (0,0) 1 0 0 0x0 -1 "A"»`,
    `      «pin (0,200) (0,0) 1 0 0 0x0 -1 "K"»`,
    `    »`,
    `  »`,
  ];
}

/** QSPICE Behavioral Voltage Source (B1). */
function qsymBv(
  ref: string,
  expr: string,
  x: number,
  y: number,
  exprBelow = false
): string[] {
  const exprLine = exprBelow
    ? `      «text (-120,-520) 0.85 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(expr)}"»`
    : `      «text (160,-100) 0.85 7 0 0x1000000 -1 -1 "${toQspiceLatin1Text(expr)}"»`;
  return [
    `  «component (${x},${y}) 0 0`,
    `    «symbol B1`,
    `      «type: B»`,
    `      «description: Behavioral Voltage Source»`,
    `      «shorted pins: false»`,
    `      «line (0,-130) (0,-200) 0 0 0x1000000 -1 -1»`,
    `      «line (0,200) (0,130) 0 0 0x1000000 -1 -1»`,
    `      «rect (-25,77) (25,73) 0 0 0 0x1000000 0x3000000 -1 0 -1»`,
    `      «rect (-2,50) (2,100) 0 0 0 0x1000000 0x3000000 -1 0 -1»`,
    `      «rect (-25,-73) (25,-77) 0 0 0 0x1000000 0x3000000 -1 0 -1»`,
    `      «ellipse (-130,130) (130,-130) 0 0 0 0x1000000 0x1000000 -1 -1»`,
    `      «text (160,100) 1 7 0 0x1000000 -1 -1 "${ref}"»`,
    exprLine,
    `      «pin (0,200) (0,0) 1 0 0 0x0 -1 "+"»`,
    `      «pin (0,-200) (0,0) 1 0 0 0x0 -1 "-"»`,
    `    »`,
    `  »`,
  ];
}

interface DllPinDef {
  name: string;
  side: 'left' | 'right';
  yOffset: number;
}

/**
 * Matches QSPICE native Ø(.DLL) block structure (Flyback_sim.qsch / digital_pwm_cblock.qsch):
 * unnamed «symbol, «type: Ø(.DLL)», no «library file:», and dllBaseName as the 2nd text tag.
 */
function buildDllComponentBlock(
  ref: string,
  dllBaseName: string,
  description: string,
  x: number,
  y: number,
  pins: DllPinDef[]
): string[] {
  const ys = pins.map((p) => p.yOffset);
  const topY = Math.max(...ys) + 200;
  const botY = Math.min(...ys) - 200;
  const pinLines = pins.map((p) => {
    if (p.side === 'left') {
      return `      «pin (-400,${p.yOffset}) (150,-50) 0.681 14 145 0x0 -1 "${p.name}"»`;
    }
    return `      «pin (400,${p.yOffset}) (-150,-50) 0.681 14 146 0x0 -1 "${p.name}"»`;
  });

  return [
    `  «component (${x},${y}) 0 0`,
    `    «symbol`,
    `      «type: Ø(.DLL)»`,
    `      «description: ${toQspiceLatin1Text(description)}»`,
    `      «shorted pins: false»`,
    `      «rect (-400,${topY}) (400,${botY}) 0 0 0 0x4000000 0x4000000 -1 1 -1»`,
    `      «text (0,${topY + 140}) 1 12 0 0x1000000 -1 -1 "${ref}"»`,
    `      «text (0,${botY - 140}) 0.68781 13 0 0x1000000 -1 -1 "${dllBaseName}"»`,
    ...pinLines,
    `    »`,
    `  »`,
  ];
}

function wire(x1: number, y1: number, x2: number, y2: number, net: string): string {
  return `  «wire (${x1},${y1}) (${x2},${y2}) "${net}"»`;
}

function netLabel(x: number, y: number, name: string): string {
  if (name === 'GND' || name === '0') {
    return `  «net (${x},${y}) 1 13 0 "GND"»`;
  }
  return `  «net (${x},${y}) 1 14 0 "${name}"»`;
}

function directiveText(x: number, y: number, text: string, scale = 1): string {
  return `  «text (${x},${y}) ${scale} 7 0 0x1000000 -1 -1 "${QSPICE_UTF8_BOM}${toQspiceLatin1Text(text)}"»`;
}

// ============================================================================
// 2. QSPICE STANDALONE SYMBOL (.qsym) GENERATORS (LATIN-1 CRLF + HEADER)
// ============================================================================

function buildDllStandaloneQsym(
  dllBaseName: string,
  description: string,
  pins: DllPinDef[]
): string {
  const ys = pins.map((p) => p.yOffset);
  const topY = Math.max(...ys) + 200;
  const botY = Math.min(...ys) - 200;
  const pinLines = pins.map((p) => {
    if (p.side === 'left') {
      return `  «pin (-400,${p.yOffset}) (150,-50) 0.681 14 145 0x0 -1 "${p.name}"»`;
    }
    return `  «pin (400,${p.yOffset}) (-150,-50) 0.681 14 146 0x0 -1 "${p.name}"»`;
  });

  return toCrlf(
    [
      `«symbol`,
      `  «type: Ø(.DLL)»`,
      `  «description: ${toQspiceLatin1Text(description)}»`,
      `  «shorted pins: false»`,
      `  «rect (-400,${topY}) (400,${botY}) 0 0 0 0x4000000 0x4000000 -1 1 -1»`,
      `  «text (0,${topY + 140}) 1 12 0 0x1000000 -1 -1 "X1"»`,
      `  «text (0,${botY - 140}) 0.68781 13 0 0x1000000 -1 -1 "${dllBaseName}"»`,
      ...pinLines,
      `»`,
      ``,
    ].join('\n')
  );
}

function buildCoupledTransformerQsym(state: DcDcDesignState, res: DcDcResults): string {
  return toCrlf(
    [
      `«symbol xfmr_coupled`,
      `  «type: K»`,
      `  «description: Coupled HF Power Transformer (${res.core.name}, ${res.Np_actual}:${res.Ns_actual}T)»`,
      `  «shorted pins: false»`,
      `  «rect (-300,300) (300,-300) 0 0 0 0x4000000 0x4000000 -1 1 -1»`,
      `  «line (-40,220) (-40,-220) 0 0 0x1000000 -1 -1»`,
      `  «line (40,220) (40,-220) 0 0 0x1000000 -1 -1»`,
      `  «text (0,420) 1 12 0 0x1000000 -1 -1 "${res.core.name} (${res.Np_actual}:${res.Ns_actual}T)"»`,
      `  «text (0,-420) 0.8 13 0 0x1000000 -1 -1 "Lm=${state.Lm_uH}uH Llk=${state.Llk_uH}uH"»`,
      `  «pin (-300,200) (150,-50) 0.681 14 145 0x0 -1 "PRI_P"»`,
      `  «pin (-300,-200) (150,-50) 0.681 14 145 0x0 -1 "PRI_N"»`,
      `  «pin (300,200) (-150,-50) 0.681 14 146 0x0 -1 "SEC_P"»`,
      `  «pin (300,0) (-150,-50) 0.681 14 146 0x0 -1 "SEC_CT"»`,
      `  «pin (300,-200) (-150,-50) 0.681 14 146 0x0 -1 "SEC_N"»`,
      `»`,
      ``,
    ].join('\n')
  );
}

// ============================================================================
// 3. QSPICE C++98 / DMC & MSVC COMPATIBLE Ø(.DLL) CONTROLLER GENERATORS
// ============================================================================

function buildDcDcControllerCpp(fnName: string, state: DcDcDesignState, res: DcDcResults): string {
  const { b0, b1, b2, b3, a1, a2, a3 } = res;
  const fsHz = state.fs_digital_kHz * 1e3;
  const Ts = 1 / Math.max(1e3, fsHz);
  const fswHz = state.fsw_kHz * 1e3;
  const tDead = Math.max(20e-9, state.deadTime_ns * 1e-9);
  const isPcmc = state.controlType === 'pcmc';
  const isAcmc = state.controlType === 'acmc';
  const isCharge = state.controlType === 'charge-control';
  const isHb = state.topology === 'llc-hb';
  const vgsDrv = Math.max(5, Math.min(20, state.Vgs_drive_V || 12));
  const rSenseOhm = Math.max(0.0005, state.Rsense_mOhm * 1e-3);
  const dInit = res.isLLC
    ? 0.5
    : Math.max(0.15, Math.min(0.94, res.D_applied_nom + tDead * fswHz * 2));
  const structName = `s${fnName.toUpperCase()}`;

  return `// ============================================================================
// QSPICE C++ Behavioral Controller DLL -- ${state.topology.toUpperCase()} (${state.presetName})
// Control Method: ${state.controlType.toUpperCase()} (${res.isLLC ? 'Variable-Freq PFM Resonant' : 'Phase-Shift PWM'}) | fs=${state.fs_digital_kHz}kHz | Vgs=${vgsDrv}V
// Generated by VoltCraft Power Electronics Studio
// Compatible with QSPICE bundled Digital Mars C++ (dmc.exe) & MSVC:
//   dmc -mn -WD ${fnName}.cpp kernel32.lib
//   cl /LD /EHsc ${fnName}.cpp
// ============================================================================
#include <math.h>
#include <stdlib.h>

extern "C" {
  int __stdcall DllMain(void *hinstDLL, unsigned long fdwReason, void *lpvReserved) {
    (void)hinstDLL;
    (void)fdwReason;
    (void)lpvReserved;
    return 1;
  }
}

union uData {
  bool b;
  char c;
  unsigned char uc;
  short s;
  unsigned short us;
  int i;
  unsigned int ui;
  float f;
  double d;
  long long int i64;
  unsigned long long int ui64;
  char *str;
  unsigned char *bytes;
};

struct ${structName} {
  double theta_ref;
  double t_theta_ref;
  long long last_sample_idx;
  long long last_half_idx;
  double e_z1;
  double e_z2;
  double e_z3;
  double u_z1;
  double u_z2;
  double u_z3;
  double duty;
  double comp_v;
  double phase_shift_latched;
  double fsw_cmd_hz;
};

static double clampd(double x, double lo, double hi) {
  return x < lo ? lo : (x > hi ? hi : x);
}

static double pwm_trapezoid(
  double t_cyc,
  double t_start,
  double t_width,
  double tr,
  double tf,
  double vhi,
  double tsw
) {
  double dt = fmod(t_cyc - t_start + tsw, tsw);
  if (dt < 0.0) dt += tsw;
  if (dt < tr) return vhi * (dt / tr);
  if (dt < t_width) return vhi;
  if (dt < t_width + tf) return vhi * (1.0 - (dt - t_width) / tf);
  return 0.0;
}

#undef VOUT_FB
#undef VREF
#undef ISNS
#undef PWM_A_HI
#undef PWM_A_LO
#undef PWM_B_HI
#undef PWM_B_LO
#undef COMP

extern "C" __declspec(dllexport) void ${fnName}(
  struct ${structName} **opaque,
  double t,
  union uData *data
) {
  double VOUT_FB = data[0].d;
  double VREF    = (data[1].d > 0.05) ? data[1].d : ${state.Vout_V.toFixed(4)};
  double ISNS    = data[2].d;

  double &PWM_A_HI = data[3].d;
  double &PWM_A_LO = data[4].d;
  double &PWM_B_HI = data[5].d;
  double &PWM_B_LO = data[6].d;
  double &COMP     = data[7].d;

  const double Ts_ctrl = ${Ts.toExponential(8)};
  const double B0 = ${b0.toExponential(8)};
  const double B1 = ${b1.toExponential(8)};
  const double B2 = ${b2.toExponential(8)};
  const double B3 = ${b3.toExponential(8)};
  const double A1 = ${a1.toExponential(8)};
  const double A2 = ${a2.toExponential(8)};
  const double A3 = ${a3.toExponential(8)};
  const double FSW_HZ = ${fswHz.toFixed(1)};
  const double TSW = 1.0 / FSW_HZ;
  const double TDEAD = ${tDead.toExponential(4)};
  const double VGS_DRV = ${vgsDrv.toFixed(2)};
  const double RSENSE_OHM = ${rSenseOhm.toExponential(4)};
  const double SE_V_S = ${(res.Se_ramp_V_us * 1e6).toExponential(5)};
  const double VTH_CHARGE = ${res.Vth_charge_V.toFixed(3)};
  (void)RSENSE_OHM;
  (void)SE_V_S;
  (void)VTH_CHARGE;
  const double TR_EDGE = 1.5e-8;
  const double TF_EDGE = 1.5e-8;
  const double t_half = 0.5 * TSW;

  struct ${structName} *inst = *opaque;
  if (!inst) {
    inst = (struct ${structName} *)calloc(1, sizeof(struct ${structName}));
    *opaque = inst;
    inst->last_sample_idx = -1;
    inst->last_half_idx = -1;
    inst->duty = ${dInit.toFixed(4)};
    inst->comp_v = 0.5 + 4.0 * ${dInit.toFixed(4)};
    inst->phase_shift_latched = inst->duty * t_half;
    inst->fsw_cmd_hz = ${fswHz.toFixed(1)};
    inst->t_theta_ref = t;
    inst->theta_ref = 0.0;
  }

  const long long sample_idx = (long long)floor(t / Ts_ctrl + 1e-12);
  if (sample_idx > inst->last_sample_idx) {
    const double e0 = VREF - VOUT_FB;
    double u0 = B0 * e0 + B1 * inst->e_z1 + B2 * inst->e_z2 + B3 * inst->e_z3
              - A1 * inst->u_z1 - A2 * inst->u_z2 - A3 * inst->u_z3;
    u0 = clampd(u0, 0.08, 0.92);

    inst->e_z3 = inst->e_z2;
    inst->e_z2 = inst->e_z1;
    inst->e_z1 = e0;
    inst->u_z3 = inst->u_z2;
    inst->u_z2 = inst->u_z1;
    inst->u_z1 = u0;
    inst->duty = u0;
    inst->comp_v = 0.5 + 4.0 * u0;
    inst->fsw_cmd_hz = clampd(FSW_HZ * (1.45 - 0.9 * u0), 0.55 * FSW_HZ, 1.85 * FSW_HZ);
    inst->last_sample_idx = sample_idx;
  }

  if (${res.isLLC ? 1 : 0}) {
    // LLC Variable-Frequency PFM Resonant Control (smooth linear deadtime ramps, rejected-step safe)
    const double f_eff = ${isCharge ? 'clampd(inst->fsw_cmd_hz * (1.0 + 0.05 * (ISNS - VTH_CHARGE)), 0.55 * FSW_HZ, 1.85 * FSW_HZ)' : 'inst->fsw_cmd_hz'};
    const double dt_ref = (t > inst->t_theta_ref) ? (t - inst->t_theta_ref) : 0.0;
    const double theta_now = fmod(inst->theta_ref + 6.283185307179586 * f_eff * dt_ref, 6.283185307179586);
    if (dt_ref >= 0.1 * TSW) {
      inst->theta_ref = theta_now;
      inst->t_theta_ref = t;
    }
    const double dead_rad = 6.283185307179586 * f_eff * TDEAD;
    const double edge_rad = 6.283185307179586 * f_eff * TR_EDGE;
    const double s_val = sin(theta_now);
    const double dead_sin = sin(0.5 * dead_rad);
    const double ramp_sin = (edge_rad > 1e-4) ? edge_rad : 1e-4;

    PWM_A_HI = clampd((s_val - dead_sin) / ramp_sin, 0.0, 1.0) * VGS_DRV;
    PWM_A_LO = clampd((-s_val - dead_sin) / ramp_sin, 0.0, 1.0) * VGS_DRV;
    PWM_B_HI = ${isHb ? '0.0' : 'PWM_A_LO'};
    PWM_B_LO = ${isHb ? '0.0' : 'PWM_A_HI'};
    COMP     = inst->comp_v;
    return;
  }

  // PSFB Phase-Shift PWM (${state.controlType.toUpperCase()}) -- latched once per half-cycle + smooth 15ns ramps
  const long long half_idx = (long long)floor(t / t_half + 1e-12);
  if (half_idx > inst->last_half_idx) {
    const double i_pk_v = fabs(ISNS) * 5.0 * RSENSE_OHM;
    (void)i_pk_v;
    const double eff_cmd = ${
      isPcmc
        ? 'clampd(inst->duty - 0.15 * i_pk_v + 0.02 * (SE_V_S * t_half > 0.1 ? 1.0 : 0.0), 0.08, 0.92)'
        : isAcmc
        ? 'clampd(inst->duty + 0.04 * (inst->comp_v * 2.0 - ISNS), 0.08, 0.92)'
        : 'inst->duty'
    };
    inst->phase_shift_latched = eff_cmd * t_half;
    inst->last_half_idx = half_idx;
  }

  double t_cyc = fmod(t, TSW);
  if (t_cyc < 0.0) t_cyc += TSW;
  const double active_w = (t_half - TDEAD - TF_EDGE > 20e-9) ? (t_half - TDEAD - TF_EDGE) : (0.5 * t_half);
  const double ps = inst->phase_shift_latched;
  const double t_b_hi_start = ps;
  const double t_b_lo_start = fmod(ps + t_half, TSW);

  PWM_A_HI = pwm_trapezoid(t_cyc, 0.0, active_w, TR_EDGE, TF_EDGE, VGS_DRV, TSW);
  PWM_A_LO = pwm_trapezoid(t_cyc, t_half, active_w, TR_EDGE, TF_EDGE, VGS_DRV, TSW);
  PWM_B_HI = pwm_trapezoid(t_cyc, t_b_hi_start, active_w, TR_EDGE, TF_EDGE, VGS_DRV, TSW);
  PWM_B_LO = pwm_trapezoid(t_cyc, t_b_lo_start, active_w, TR_EDGE, TF_EDGE, VGS_DRV, TSW);
  COMP     = inst->comp_v;
}

extern "C" __declspec(dllexport) double MaxExtStepSize(struct ${structName} *inst, double t) {
  (void)inst;
  (void)t;
  return ${(Math.min(1 / (fswHz * 25), 150e-9)).toExponential(3)};
}

extern "C" __declspec(dllexport) void Trunc(
  struct ${structName} *inst,
  double t,
  union uData *data,
  double *timestep
) {
  (void)data;
  const double FSW_HZ = ${fswHz.toFixed(1)};
  const double TSW = 1.0 / FSW_HZ;
  const double TDEAD = ${tDead.toExponential(4)};
  const double t_half = 0.5 * TSW;
  const double active_w = (t_half - TDEAD - 1.5e-8 > 20e-9) ? (t_half - TDEAD - 1.5e-8) : (0.5 * t_half);
  const double ps = inst ? inst->phase_shift_latched : (${dInit.toFixed(4)} * t_half);
  double t_cyc = fmod(t, TSW);
  if (t_cyc < 0.0) t_cyc += TSW;
  const double edges[8] = {
    0.0, active_w, t_half, t_half + active_w,
    fmod(ps, TSW), fmod(ps + active_w, TSW),
    fmod(ps + t_half, TSW), fmod(ps + t_half + active_w, TSW)
  };
  for (int i = 0; i < 8; i++) {
    double dist = fmod(edges[i] - t_cyc + TSW, TSW);
    if (dist < 25e-9 && *timestep > 5e-9) {
      *timestep = 5e-9;
      return;
    }
    if (dist > 3e-9 && dist < *timestep) {
      *timestep = dist;
    }
  }
}

extern "C" __declspec(dllexport) void Destroy(struct ${structName} *inst) {
  free(inst);
}
`;
}

function buildAcDcControllerCpp(fnName: string, state: AcDcDesignState, res: AcDcResults): string {
  const fswHz = state.fsw_kHz * 1e3;
  const fsCtrlHz = Math.max(10e3, (state.fs_ctrl_kHz || state.fsw_kHz) * 1e3);
  const isTotem = state.topology === '2ph-interleaved-totem' || state.topology === '1ph-totem-pfc';
  const isMpc = state.controlType === 'mpc';
  const mpcLFactor = 1 + (state.mpcL_mismatch_pct || 0) * 0.01;
  const structName = `s${fnName.toUpperCase()}`;

  return `// ============================================================================
// QSPICE C++ Behavioral Controller DLL -- AC-DC PFC (${state.topology} | ${state.controlType.toUpperCase()})
// Inner 2P2Z: fc_i=${res.fc_i_actual_kHz.toFixed(1)}kHz, PM=${res.pm_i_actual_deg.toFixed(0)}deg | Outer V: fc_v=${res.fc_v_actual_Hz.toFixed(1)}Hz, Kp_v=${res.Kp_v.toFixed(5)}, Ki_v=${res.Ki_v.toFixed(3)}
// Generated by VoltCraft Power Electronics Studio
// Compatible with QSPICE bundled Digital Mars C++ (dmc.exe) & MSVC:
//   dmc -mn -WD ${fnName}.cpp kernel32.lib
// ============================================================================
#include <math.h>
#include <stdlib.h>

extern "C" {
  int __stdcall DllMain(void *hinstDLL, unsigned long fdwReason, void *lpvReserved) {
    (void)hinstDLL;
    (void)fdwReason;
    (void)lpvReserved;
    return 1;
  }
}

union uData {
  bool b;
  char c;
  unsigned char uc;
  short s;
  unsigned short us;
  int i;
  unsigned int ui;
  float f;
  double d;
  long long int i64;
  unsigned long long int ui64;
  char *str;
  unsigned char *bytes;
};

struct ${structName} {
  long long last_sample_idx;
  double v_int;
  double ei_z1;
  double ei_z2;
  double ui_z1;
  double ui_z2;
  double duty;
};

static double clampd(double x, double lo, double hi) {
  return x < lo ? lo : (x > hi ? hi : x);
}

static double pfc_pwm_trapezoid(double t_cyc, double d_val, double tsw) {
  const double tr = 2.0e-8;
  const double tf = 2.0e-8;
  const double ton = clampd(d_val * tsw, 4.0e-8, tsw - 4.0e-8);
  if (t_cyc < tr) return 12.0 * (t_cyc / tr);
  if (t_cyc < ton) return 12.0;
  if (t_cyc < ton + tf) return 12.0 * (1.0 - (t_cyc - ton) / tf);
  return 0.0;
}

#undef VAC_RECT
#undef VDC_FB
#undef IL_SNS
#undef PWM_PH1
#undef PWM_PH2

extern "C" __declspec(dllexport) void ${fnName}(
  struct ${structName} **opaque,
  double t,
  union uData *data
) {
  double VAC_RECT = fabs(data[0].d);
  double VDC_FB   = data[1].d;
  double IL_SNS   = data[2].d;

  double &PWM_PH1 = data[3].d;
  double &PWM_PH2 = data[4].d;

  struct ${structName} *inst = *opaque;
  if (!inst) {
    inst = (struct ${structName} *)calloc(1, sizeof(struct ${structName}));
    *opaque = inst;
    inst->last_sample_idx = -1;
    inst->duty = 0.45;
  }

  const double VDC_REF = ${state.Vdc_bus_V.toFixed(2)};
  const double FSW_HZ  = ${fswHz.toFixed(1)};
  const double TSW     = 1.0 / FSW_HZ;
  const double TS_CTRL = ${(1 / fsCtrlHz).toExponential(8)};
  const double KP_V    = ${res.Kp_v.toExponential(6)};
  const double KI_V    = ${res.Ki_v.toExponential(6)};
  const double B0_I    = ${res.b0_i.toExponential(8)};
  const double B1_I    = ${res.b1_i.toExponential(8)};
  const double B2_I    = ${res.b2_i.toExponential(8)};
  const double A1_I    = ${res.a1_i.toExponential(8)};
  const double A2_I    = ${res.a2_i.toExponential(8)};
  const double LPFC_H  = ${(state.Lpfc_uH * 1e-6 * mpcLFactor).toExponential(6)};

  const long long sample_idx = (long long)floor(t / TS_CTRL + 1e-12);
  if (sample_idx > inst->last_sample_idx) {
    const double ev = VDC_REF - VDC_FB;
    inst->v_int = clampd(inst->v_int + ev * TS_CTRL * KI_V, -50.0, 50.0);
    const double g_cmd = clampd(KP_V * ev + inst->v_int, 0.001, 0.35);
    const double i_ref = g_cmd * VAC_RECT;
    const double ei = i_ref - IL_SNS;
    const double d_ff = clampd(1.0 - VAC_RECT / (VDC_REF > 50.0 ? VDC_REF : 400.0), 0.04, 0.94);

    if (${isMpc ? 1 : 0}) {
      // Model Predictive Control (deadbeat inductor current trajectory)
      const double v_L = LPFC_H * (i_ref - IL_SNS) / TS_CTRL;
      inst->duty = clampd(1.0 - (VAC_RECT - v_L) / (VDC_FB > 50.0 ? VDC_FB : VDC_REF), 0.04, 0.94);
    } else {
      double u_i = B0_I * ei + B1_I * inst->ei_z1 + B2_I * inst->ei_z2
                 - A1_I * inst->ui_z1 - A2_I * inst->ui_z2;
      u_i = clampd(u_i, -0.45, 0.45);
      inst->ei_z2 = inst->ei_z1;
      inst->ei_z1 = ei;
      inst->ui_z2 = inst->ui_z1;
      inst->ui_z1 = u_i;
      inst->duty = clampd(d_ff + u_i, 0.04, 0.94);
    }
    inst->last_sample_idx = sample_idx;
  }

  double t_cyc1 = fmod(t, TSW);
  if (t_cyc1 < 0.0) t_cyc1 += TSW;
  double t_cyc2 = fmod(t + 0.5 * TSW, TSW);
  if (t_cyc2 < 0.0) t_cyc2 += TSW;
  // Topology: ${isTotem ? 'Totem-Pole Bridgeless' : state.topology}
  PWM_PH1 = pfc_pwm_trapezoid(t_cyc1, inst->duty, TSW);
  PWM_PH2 = (${res.nPhases} >= 2) ? pfc_pwm_trapezoid(t_cyc2, inst->duty, TSW) : 0.0;
}

extern "C" __declspec(dllexport) double MaxExtStepSize(struct ${structName} *inst, double t) {
  (void)inst;
  (void)t;
  return ${(Math.min(1 / (fswHz * 15), 250e-9)).toExponential(3)};
}

extern "C" __declspec(dllexport) void Destroy(struct ${structName} *inst) {
  free(inst);
}
`;
}

// ============================================================================
// 4. QSPICE SCHEMATIC (.qsch) GENERATORS -- SPACIOUS, ZERO-OVERLAP LAYOUT
// ============================================================================

const DCDC_DLL_PINS: DllPinDef[] = [
  { name: 'VOUT_FB', side: 'left', yOffset: 200 },
  { name: 'VREF', side: 'left', yOffset: 0 },
  { name: 'ISNS', side: 'left', yOffset: -200 },
  { name: 'PWM_A_HI', side: 'right', yOffset: 400 },
  { name: 'PWM_A_LO', side: 'right', yOffset: 200 },
  { name: 'PWM_B_HI', side: 'right', yOffset: 0 },
  { name: 'PWM_B_LO', side: 'right', yOffset: -200 },
  { name: 'COMP', side: 'right', yOffset: -400 },
];

const ACDC_DLL_PINS: DllPinDef[] = [
  { name: 'VAC_RECT', side: 'left', yOffset: 200 },
  { name: 'VDC_FB', side: 'left', yOffset: 0 },
  { name: 'IL_SNS', side: 'left', yOffset: -200 },
  { name: 'PWM_PH1', side: 'right', yOffset: 100 },
  { name: 'PWM_PH2', side: 'right', yOffset: -100 },
];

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

function qsymGateDriverOut(
  rRef: string,
  rVal: string,
  drvNet: string,
  gateNet: string,
  x: number,
  y: number
): string[] {
  return [
    wire(x, y + 200, x, y + 400, drvNet),
    wire(x, y + 400, x + 700, y + 400, drvNet),
    netLabel(x + 300, y + 400, drvNet),
    ...qsymR(rRef, rVal, x + 900, y + 400, 2),
    wire(x + 1100, y + 400, x + 1500, y + 400, gateNet),
    netLabel(x + 1500, y + 400, gateNet),
  ];
}

function resolveDcDcClampModelLines(
  hasPriDiodeClamp: boolean,
  hasSecRcdClamp: boolean,
  res: DcDcResults
): string[] {
  const models = new Map<string, string>();
  if (hasPriDiodeClamp) {
    models.set(res.priClampDiode.mpn, res.priClampDiode.spiceModelLine);
  }
  if (hasSecRcdClamp) {
    models.set(res.secRcdDiode.mpn, res.secRcdDiode.spiceModelLine);
  }
  return Array.from(models.values());
}

function buildDcDcSrGateDriveQschLines(
  txType: DcDcDesignState['txType'],
  useSrMosfet: boolean,
  yRow: number,
  suffix = '',
  secHasKelvin = false,
  srVgsDrv = 10
): string[] {
  if (!useSrMosfet) return [];
  const secP = `sec_p${suffix}`;
  const secN = `sec_n${suffix}`;
  const vRectSec = `v_rect_sec${suffix}`;
  const secPs = `sec_p_s${suffix}`;
  const secNs = `sec_n_s${suffix}`;
  const vRectSecs = `v_rect_sec_s${suffix}`;
  const gsr1 = `gsr1${suffix}`;
  const gsr2 = `gsr2${suffix}`;
  const gsr3 = `gsr3${suffix}`;
  const gsr4 = `gsr4${suffix}`;
  const sk1 = secHasKelvin ? `sk_sr1${suffix}` : 'GND';
  const sk2 = secHasKelvin ? `sk_sr2${suffix}` : 'GND';
  const sk1Fb = secHasKelvin ? `sk_sr1${suffix}` : secP;
  const sk3Fb = secHasKelvin ? `sk_sr3${suffix}` : secN;
  const sk4Fb = secHasKelvin ? `sk_sr4${suffix}` : 'GND';

  const emitSenseRc = (
    idx: number,
    srcNet: string,
    fltNet: string,
    xBase: number,
    tag: string
  ): string[] => [
    netLabel(xBase - 700, yRow, srcNet),
    wire(xBase - 700, yRow, xBase - 200, yRow, srcNet),
    ...qsymR(`R_SENSE_${tag}${suffix}`, '100', xBase, yRow, 2),
    wire(xBase + 200, yRow, xBase + 500, yRow, fltNet),
    wire(xBase + 500, yRow, xBase + 900, yRow, fltNet),
    netLabel(xBase + 900, yRow, fltNet),
    ...qsymC(`C_SENSE_${tag}${suffix}`, '220p', xBase + 500, yRow - 300, 0),
    wire(xBase + 500, yRow, xBase + 500, yRow - 100, fltNet),
    wire(xBase + 500, yRow - 500, xBase + 500, yRow - 700, 'GND'),
    netLabel(xBase + 500, yRow - 700, 'GND'),
    ...(idx < 0 ? [] : []),
  ];

  // Crisp threshold centered at V_SD = 10 mV with k=120 (<0.85 V at V_SD=0 V, full gate by 25 mV)
  // fed via 22 ns RC sense filters (100 Ohm + 220 pF) to eliminate GHz algebraic feedback loops.
  if (txType === 'center-tapped' || txType === 'current-doubler') {
    return [
      ...qsymBv(
        `B_GSR1${suffix}`,
        `V=${srVgsDrv}*0.5*(1+tanh(120*(-V(${secPs})-0.010)))`,
        -10600,
        yRow,
        false
      ),
      ...qsymGateDriverOut(`R_GSR1${suffix}`, '4.7', `${gsr1}_drv`, gsr1, -10600, yRow),
      wire(-10600, yRow - 200, -10600, yRow - 400, sk1),
      netLabel(-10600, yRow - 400, sk1),

      ...qsymBv(
        `B_GSR2${suffix}`,
        `V=${srVgsDrv}*0.5*(1+tanh(120*(-V(${secNs})-0.010)))`,
        -5800,
        yRow,
        false
      ),
      ...qsymGateDriverOut(`R_GSR2${suffix}`, '4.7', `${gsr2}_drv`, gsr2, -5800, yRow),
      wire(-5800, yRow - 200, -5800, yRow - 400, sk2),
      netLabel(-5800, yRow - 400, sk2),

      ...emitSenseRc(0, secP, secPs, 6400, 'P'),
      ...emitSenseRc(1, secN, secNs, 9000, 'N'),
    ];
  }

  return [
    ...qsymBv(
      `B_GSR1${suffix}`,
      `V=${srVgsDrv}*0.5*(1+tanh(120*(V(${secPs})-V(${vRectSecs})-0.010)))`,
      -10600,
      yRow,
      false
    ),
    ...qsymGateDriverOut(`R_GSR1${suffix}`, '4.7', `${gsr1}_drv`, gsr1, -10600, yRow),
    wire(-10600, yRow - 200, -10600, yRow - 400, sk1Fb),
    netLabel(-10600, yRow - 400, sk1Fb),

    ...qsymBv(
      `B_GSR2${suffix}`,
      `V=${srVgsDrv}*0.5*(1+tanh(120*(-V(${secPs})-0.010)))`,
      -6000,
      yRow,
      false
    ),
    ...qsymGateDriverOut(`R_GSR2${suffix}`, '4.7', `${gsr2}_drv`, gsr2, -6000, yRow),
    wire(-6000, yRow - 200, -6000, yRow - 400, sk2),
    netLabel(-6000, yRow - 400, sk2),

    ...qsymBv(
      `B_GSR3${suffix}`,
      `V=${srVgsDrv}*0.5*(1+tanh(120*(V(${secNs})-V(${vRectSecs})-0.010)))`,
      -1400,
      yRow,
      false
    ),
    ...qsymGateDriverOut(`R_GSR3${suffix}`, '4.7', `${gsr3}_drv`, gsr3, -1400, yRow),
    wire(-1400, yRow - 200, -1400, yRow - 400, sk3Fb),
    netLabel(-1400, yRow - 400, sk3Fb),

    ...qsymBv(
      `B_GSR4${suffix}`,
      `V=${srVgsDrv}*0.5*(1+tanh(120*(-V(${secNs})-0.010)))`,
      3200,
      yRow,
      false
    ),
    ...qsymGateDriverOut(`R_GSR4${suffix}`, '4.7', `${gsr4}_drv`, gsr4, 3200, yRow),
    wire(3200, yRow - 200, 3200, yRow - 400, sk4Fb),
    netLabel(3200, yRow - 400, sk4Fb),

    ...emitSenseRc(0, secP, secPs, 6400, 'P'),
    ...emitSenseRc(1, secN, secNs, 9000, 'N'),
    ...emitSenseRc(2, vRectSec, vRectSecs, 11600, 'R'),
  ];
}

function buildDcDcPowerStageLines(
  state: DcDcDesignState,
  res: DcDcResults,
  priModel: ReturnType<typeof generateManufacturerMosfetSubckt>,
  secModel: ReturnType<typeof generateManufacturerMosfetSubckt>,
  useSrMosfet: boolean,
  overrides?: QspiceDesignOverrides
): { lines: string[]; vinX: number; cinStartX: number; topY: number } {
  const passives = resolveEffectiveDcDcPassives(
    state,
    res,
    overrides?.inductorConfigs,
    overrides?.capacitorConfigs
  );
  const n = Math.max(0.2, res.Np_actual / Math.max(1, res.Ns_actual));
  const Lpri_uH = Math.max(50, state.Lm_uH);
  const Lsec_uH = Lpri_uH / (n * n);
  const Rload = (state.Vout_V * state.Vout_V) / Math.max(1, state.Pout_W);
  const { cinUnits, coutUnits } = passives;
  const llkRser = `${Math.max(1, passives.Llk_esr_mOhm).toFixed(1)}m`;
  const loRser = `${Math.max(0.5, passives.Lo_esr_mOhm).toFixed(1)}m`;
  const rIsnsStr = `${Math.max(0.5, state.Rsense_mOhm).toFixed(1)}m`;

  // Anchor Cin dynamically to the LEFT of Q1/Q2 (gate netlabels at x=-2800) so NO capacitor ever
  // approaches or intersects Q1/Q2 gate pins regardless of branch count.
  // Use 1700-unit pitch (multiple of QSPICE's 100-unit snap grid and >=1500 cap-band clearance).
  const capPitch = 1700;
  const lastCinTargetX = -4800;
  const cinStartX = lastCinTargetX - Math.max(0, cinUnits.length - 1) * capPitch;
  const vinX = cinStartX - capPitch;

  const lines: string[] = [
    // --- ZONE 1: INPUT BUS & HYBRID PARALLEL CAPACITOR BANK (Cin, 1700-unit pitch) ---
    ...qsymV('V_IN', `{VIN}`, vinX, 900, 0),
    wire(vinX, 1100, vinX, 1800, 'vin_pos'),
    wire(vinX, 700, vinX, 0, 'GND'),
    netLabel(vinX, 0, 'GND'),
    netLabel(vinX + 600, 1800, 'vin_pos'),
  ];

  let prevCinX = vinX;
  cinUnits.forEach((u, idx) => {
    const cx = cinStartX + idx * capPitch;
    lines.push(
      ...qsymC(u.refDes, `${u.cap_uF}u`, cx, 900, 0, `Rser=${u.esr_mOhm}m Lser=${u.esl_nH}n`),
      wire(prevCinX, 1800, cx, 1800, 'vin_pos'),
      wire(cx, 1800, cx, 1100, 'vin_pos'),
      wire(prevCinX, 0, cx, 0, 'GND'),
      wire(cx, 700, cx, 0, 'GND')
    );
    prevCinX = cx;
  });

  const emitSinglePhaseBlock = (
    suffix: string,
    dy: number,
    includeSharedBuses: boolean,
    coutStartX: number
  ): string[] => {
    const out: string[] = [];
    const g1 = suffix ? `g1${suffix}` : 'g1';
    const g2 = suffix ? `g2${suffix}` : 'g2';
    const g3 = suffix ? `g3${suffix}` : 'g3';
    const g4 = suffix ? `g4${suffix}` : 'g4';
    const swa = suffix ? `sw_a${suffix}` : 'sw_a';
    const swb = suffix ? `sw_b${suffix}` : 'sw_b';
    const priHasKelvin = priModel.hasKelvinPin;
    const useKelvinPri = priHasKelvin && state.kelvinSourcePri !== false;
    const sk1 = useKelvinPri ? (suffix ? `sk1${suffix}` : 'sk1') : swa;
    const sk2 = useKelvinPri ? (suffix ? `sk2${suffix}` : 'sk2') : 'GND';
    const sk3 = useKelvinPri ? (suffix ? `sk3${suffix}` : 'sk3') : swb;
    const sk4 = useKelvinPri ? (suffix ? `sk4${suffix}` : 'sk4') : 'GND';
    const secHasKelvin = useSrMosfet && secModel.hasKelvinPin;
    const skSr1 = suffix ? `sk_sr1${suffix}` : 'sk_sr1';
    const skSr2 = suffix ? `sk_sr2${suffix}` : 'sk_sr2';
    const skSr3 = suffix ? `sk_sr3${suffix}` : 'sk_sr3';
    const skSr4 = suffix ? `sk_sr4${suffix}` : 'sk_sr4';
    const priLk = suffix ? `pri_lk${suffix}` : 'pri_lk';
    const priHot = suffix ? `pri_hot${suffix}` : 'pri_hot';
    const isnsNode = suffix ? `isns_node${suffix}` : 'isns_node';
    const secP = suffix ? `sec_p${suffix}` : 'sec_p';
    const secN = suffix ? `sec_n${suffix}` : 'sec_n';
    const secCt = suffix ? `sec_ct${suffix}` : 'sec_ct';
    const vRectSec = suffix ? `v_rect_sec${suffix}` : 'v_rect_sec';
    const snubMid = suffix ? `snub_mid${suffix}` : 'snub_mid';
    const snubMid2 = suffix ? `snub_mid2${suffix}` : 'snub_mid2';
    const kTx = suffix ? `K_TX${suffix}` : 'K_TX';
    const lPri = `L_PRI${suffix}`;
    const lSec1 = `L_SEC1${suffix}`;
    const lSec2 = `L_SEC2${suffix}`;

    out.push(
      // --- ZONE 2: PRIMARY BRIDGE LEGS ---
      ...qsymNmosSubckt(`Q1${suffix}`, priModel.subcktName, -2400, 1400 + dy, priHasKelvin),
      ...qsymNmosSubckt(`Q2${suffix}`, priModel.subcktName, -2400, 400 + dy, priHasKelvin),
      wire(-2300, 1800 + dy, -2300, 1600 + dy, 'vin_pos'),
      wire(-2300, 1200 + dy, -2300, 900 + dy, swa),
      wire(-2300, 900 + dy, -2300, 600 + dy, swa),
      wire(-2300, 200 + dy, -2300, 0 + dy, 'GND'),
      wire(-2600, 1400 + dy, -2800, 1400 + dy, g1),
      netLabel(-2800, 1400 + dy, g1),
      wire(-2600, 400 + dy, -2800, 400 + dy, g2),
      netLabel(-2800, 400 + dy, g2),
      ...(priHasKelvin
        ? [
            wire(-2500, 1200 + dy, -2800, 1200 + dy, sk1),
            netLabel(-2800, 1200 + dy, sk1),
            wire(-2500, 200 + dy, -2800, 200 + dy, sk2),
            netLabel(-2800, 200 + dy, sk2),
          ]
        : []),
      netLabel(-2300, 900 + dy, swa)
    );

    if (includeSharedBuses) {
      out.push(
        wire(prevCinX, 1800 + dy, -2300, 1800 + dy, 'vin_pos'),
        wire(prevCinX, 0 + dy, -2300, 0 + dy, 'GND')
      );
    } else {
      out.push(
        netLabel(-2300, 1800 + dy, 'vin_pos'),
        netLabel(-2300, 0 + dy, 'GND')
      );
    }

    if (state.topology === 'llc-hb') {
      out.push(
        ...qsymC(`C_HB_TOP${suffix}`, '22u', -500, 1400 + dy, 0, 'Rser=5m'),
        ...qsymC(`C_HB_BOT${suffix}`, '22u', -500, 400 + dy, 0, 'Rser=5m'),
        wire(-2300, 1800 + dy, -500, 1800 + dy, 'vin_pos'),
        wire(-500, 1800 + dy, -500, 1600 + dy, 'vin_pos'),
        wire(-500, 1200 + dy, -500, 600 + dy, swb),
        wire(-500, 200 + dy, -500, 0 + dy, 'GND'),
        wire(-2300, 0 + dy, -500, 0 + dy, 'GND'),
        netLabel(-500, 900 + dy, swb)
      );
    } else {
      out.push(
        ...qsymNmosSubckt(`Q3${suffix}`, priModel.subcktName, -600, 1400 + dy, priHasKelvin),
        ...qsymNmosSubckt(`Q4${suffix}`, priModel.subcktName, -600, 400 + dy, priHasKelvin),
        wire(-2300, 1800 + dy, -500, 1800 + dy, 'vin_pos'),
        wire(-500, 1800 + dy, -500, 1600 + dy, 'vin_pos'),
        wire(-500, 1200 + dy, -500, 900 + dy, swb),
        wire(-500, 900 + dy, -500, 600 + dy, swb),
        wire(-500, 200 + dy, -500, 0 + dy, 'GND'),
        wire(-2300, 0 + dy, -500, 0 + dy, 'GND'),
        wire(-800, 1400 + dy, -1000, 1400 + dy, g3),
        netLabel(-1000, 1400 + dy, g3),
        wire(-800, 400 + dy, -1000, 400 + dy, g4),
        netLabel(-1000, 400 + dy, g4),
        ...(priHasKelvin
          ? [
              wire(-700, 1200 + dy, -1000, 1200 + dy, sk3),
              netLabel(-1000, 1200 + dy, sk3),
              wire(-700, 200 + dy, -1000, 200 + dy, sk4),
              netLabel(-1000, 200 + dy, sk4),
            ]
          : []),
        netLabel(-500, 900 + dy, swb)
      );
    }

    // Physical switch-node parasitic capacitance (damps GHz dv/dt without touching internal MOSFET DIBL nodes)
    out.push(
      ...qsymC(`C_SWA${suffix}`, '100p', -1800, 900 + dy, 0),
      wire(-1800, 1100 + dy, -1800, 1300 + dy, swa),
      netLabel(-1800, 1300 + dy, swa),
      wire(-1800, 700 + dy, -1800, 0 + dy, 'GND'),
      ...qsymC(`C_SWB${suffix}`, '100p', 200, 900 + dy, 0),
      wire(200, 1100 + dy, 200, 1300 + dy, swb),
      netLabel(200, 1300 + dy, swb),
      wire(200, 700 + dy, 200, 0 + dy, 'GND'),
      netLabel(200, 0 + dy, 'GND')
    );

    // --- ZONE 3: RESONANT / LEAKAGE TANK, CLAMP & COUPLED HF TRANSFORMER ---
    out.push(
      netLabel(800, 1400 + dy, swa),
      wire(800, 1400 + dy, 1000, 1400 + dy, swa),
      ...qsymL(`L_LK${suffix}`, `${passives.Llk_uH.toFixed(2)}u`, 1200, 1400 + dy, 2, false, `Rser=${llkRser}`),
      wire(1400, 1400 + dy, 1700, 1400 + dy, priLk),
      wire(1700, 1400 + dy, 2100, 1400 + dy, priLk),
      wire(2100, 1400 + dy, 2700, 1400 + dy, priLk),
      netLabel(2300, 1400 + dy, priLk),
      ...qsymC(
        res.isLLC ? `C_RES${suffix}` : `C_BLK${suffix}`,
        res.isLLC ? `${passives.Cr_nF.toFixed(1)}n` : `${passives.Cblk_uF.toFixed(2)}u`,
        2900,
        1400 + dy,
        2,
        res.isLLC ? undefined : `Rser=${passives.Cblk_esr_mOhm.toFixed(1)}m`
      ),
      wire(3100, 1400 + dy, 3900, 1400 + dy, priHot),
      netLabel(3500, 1400 + dy, priHot),
      wire(3900, 1400 + dy, 3900, 1100 + dy, priHot),
      ...qsymL(
        lPri,
        `${Lpri_uH.toFixed(2)}u`,
        3900,
        900 + dy,
        0,
        true,
        `Rser=${Math.max(0.002, res.Rpri_ac_mOhm * 1e-3).toFixed(4)}`,
        'left'
      ),
      wire(3900, 700 + dy, 3900, 400 + dy, isnsNode),
      wire(3900, 400 + dy, 2900, 400 + dy, isnsNode),
      ...qsymR(`R_ISNS${suffix}`, rIsnsStr, 2700, 400 + dy, 2),
      wire(2500, 400 + dy, 2200, 400 + dy, swb),
      netLabel(2200, 400 + dy, swb),
      netLabel(3500, 400 + dy, isnsNode)
    );

    // Primary Clamp Variant (pri-diode-clamp vs active-clamp vs rc-snubber)
    if (!res.isLLC && state.clampVariant === 'pri-diode-clamp') {
      out.push(
        ...qsymDiodeNative(`D_CLMP1${suffix}`, res.priClampDiode.mpn, 1700, 2200 + dy, 0, 'left'),
        wire(1700, 1400 + dy, 1700, 2000 + dy, priLk),
        wire(1700, 2400 + dy, 1700, 2600 + dy, 'vin_pos'),
        netLabel(1700, 2600 + dy, 'vin_pos'),
        ...qsymDiodeNative(`D_CLMP2${suffix}`, res.priClampDiode.mpn, 1700, 400 + dy, 0, 'left'),
        wire(1700, 600 + dy, 1700, 1400 + dy, priLk),
        wire(1700, 200 + dy, 1700, 0 + dy, 'GND'),
        netLabel(1700, 0 + dy, 'GND')
      );
    } else if (!res.isLLC && state.clampVariant === 'active-clamp') {
      const clmpMid = suffix ? `clmp_mid${suffix}` : 'clmp_mid';
      out.push(
        ...qsymC(`C_CLAMP${suffix}`, `${Math.max(10, Math.round(res.Cclamp_nF))}n`, 2100, 2200 + dy, 0, 'Rser=5m'),
        wire(2100, 1400 + dy, 2100, 2000 + dy, priLk),
        ...qsymNmosSubckt(`Q_CLAMP${suffix}`, priModel.subcktName, 3300, 2200 + dy, priHasKelvin),
        wire(2100, 2400 + dy, 2600, 2400 + dy, clmpMid),
        wire(2600, 2400 + dy, 2600, 2700 + dy, clmpMid),
        netLabel(2600, 2700 + dy, clmpMid),
        wire(2600, 2400 + dy, 2600, 1900 + dy, clmpMid),
        wire(2600, 1900 + dy, 3400, 1900 + dy, clmpMid),
        wire(3400, 1900 + dy, 3400, 2000 + dy, clmpMid),
        ...(priHasKelvin
          ? [
              wire(3200, 2000 + dy, 3000, 2000 + dy, clmpMid),
              netLabel(3000, 2000 + dy, clmpMid),
            ]
          : []),
        wire(3400, 2400 + dy, 4500, 2400 + dy, 'vin_pos'),
        netLabel(4500, 2400 + dy, 'vin_pos'),
        wire(3100, 2200 + dy, 3000, 2200 + dy, g2),
        netLabel(3000, 2200 + dy, g2)
      );
    }

    const rSnubStr = Math.max(2, res.Rsnub_Ohm).toFixed(1);
    const cSnubStr = `${Math.max(220, Math.round(res.Csnub_pF))}p`;
    const emitSecSnubber = isSecRcSnubberActive(state);
    const emitSecRcd = isSecRcdClampActive(state);
    const rcdClamp = suffix ? `rcd_clamp${suffix}` : 'rcd_clamp';
    const rRcdStr = `${Math.max(10, Math.round(res.Rrcd_Ohm))}`;
    const cRcdStr = `${Math.max(10, Math.round(res.Crcd_nF))}n`;
    const gsr1 = suffix ? `gsr1${suffix}` : 'gsr1';
    const gsr2 = suffix ? `gsr2${suffix}` : 'gsr2';
    const gsr3 = suffix ? `gsr3${suffix}` : 'gsr3';
    const gsr4 = suffix ? `gsr4${suffix}` : 'gsr4';

    if (state.txType === 'center-tapped') {
      const sx = useSrMosfet ? 6100 : 6000;
      out.push(
        ...qsymL(lSec1, `${Lsec_uH.toFixed(3)}u`, 4400, 1300 + dy, 12, true),
        ...qsymL(lSec2, `${Lsec_uH.toFixed(3)}u`, 4400, 500 + dy, 12, true),
        wire(4400, 1100 + dy, 4400, 900 + dy, secCt),
        wire(4400, 900 + dy, 4400, 700 + dy, secCt),
        wire(4400, 900 + dy, 4900, 900 + dy, secCt),
        netLabel(4900, 900 + dy, secCt),
        directiveText(3700, -250 + dy, `${kTx} ${lPri} ${lSec1} ${lSec2} 0.9995`, 1),

        ...(useSrMosfet
          ? [
              ...qsymNmosSubckt(`Q_SR1${suffix}`, secModel.subcktName, 6000, 1400 + dy, secHasKelvin),
              ...qsymNmosSubckt(`Q_SR2${suffix}`, secModel.subcktName, 6000, 400 + dy, secHasKelvin),
              wire(5800, 1400 + dy, 5500, 1400 + dy, gsr1),
              netLabel(5500, 1400 + dy, gsr1),
              wire(5800, 400 + dy, 5500, 400 + dy, gsr2),
              netLabel(5500, 400 + dy, gsr2),
              ...(secHasKelvin
                ? [
                    wire(5900, 1200 + dy, 5500, 1200 + dy, skSr1),
                    netLabel(5500, 1200 + dy, skSr1),
                    wire(5900, 200 + dy, 5500, 200 + dy, skSr2),
                    netLabel(5500, 200 + dy, skSr2),
                  ]
                : []),
            ]
          : [
              ...qsymDiodeSubckt(`D_SR1${suffix}`, secModel.subcktName, 6000, 1400 + dy, 0),
              ...qsymDiodeSubckt(`D_SR2${suffix}`, secModel.subcktName, 6000, 400 + dy, 0),
            ]),

        wire(4400, 1500 + dy, sx, 1500 + dy, secP),
        wire(sx, 1500 + dy, sx, 1600 + dy, secP),
        netLabel(5200, 1500 + dy, secP),
        wire(4400, 300 + dy, 5400, 300 + dy, secN),
        wire(5400, 300 + dy, 5400, 600 + dy, secN),
        wire(5400, 600 + dy, sx, 600 + dy, secN),
        netLabel(5200, 300 + dy, secN),

        wire(sx, 1200 + dy, sx, 900 + dy, 'GND'),
        wire(sx, 200 + dy, sx, 0 + dy, 'GND'),
        wire(sx, 900 + dy, 6700, 900 + dy, 'GND'),
        wire(6700, 900 + dy, 6700, 0 + dy, 'GND'),
        wire(sx, 0 + dy, coutStartX, 0 + dy, 'GND'),
        netLabel(sx, 0 + dy, 'GND'),

        netLabel(8800, 1600 + dy, secCt),
        wire(8800, 1600 + dy, 8900, 1600 + dy, secCt),
        wire(8900, 1600 + dy, 9800, 1600 + dy, secCt),
        ...(emitSecRcd
          ? [
              ...qsymDiodeNative(`D_RCD1${suffix}`, res.secRcdDiode.mpn, 6900, 1100 + dy, 0),
              ...qsymDiodeNative(`D_RCD2${suffix}`, res.secRcdDiode.mpn, 7400, 1100 + dy, 0),
              netLabel(6900, 900 + dy, secP),
              netLabel(7400, 900 + dy, secN),
              ...qsymC(`C_RCD${suffix}`, cRcdStr, 7900, 500 + dy, 0),
              ...qsymR(`R_RCD${suffix}`, rRcdStr, 8400, 500 + dy, 0),
              wire(6900, 1300 + dy, 7400, 1300 + dy, rcdClamp),
              wire(7400, 1300 + dy, 7900, 1300 + dy, rcdClamp),
              wire(7900, 1300 + dy, 8400, 1300 + dy, rcdClamp),
              wire(7900, 700 + dy, 7900, 1300 + dy, rcdClamp),
              wire(8400, 700 + dy, 8400, 1300 + dy, rcdClamp),
              netLabel(7600, 1300 + dy, rcdClamp),
              wire(7900, 300 + dy, 7900, 0 + dy, 'GND'),
              wire(8400, 300 + dy, 8400, 0 + dy, 'GND'),
            ]
          : []),
        ...(emitSecSnubber
          ? [
              ...qsymR(`R_SNUB${suffix}`, rSnubStr, 8900, 1100 + dy, 0),
              ...qsymC(`C_SNUB${suffix}`, cSnubStr, 8900, 500 + dy, 0),
              wire(8900, 1600 + dy, 8900, 1300 + dy, secCt),
              wire(8900, 900 + dy, 8900, 700 + dy, snubMid),
              wire(8900, 800 + dy, 9800, 800 + dy, snubMid),
              netLabel(9800, 800 + dy, snubMid),
              wire(8900, 300 + dy, 8900, 0 + dy, 'GND'),
            ]
          : []),
        ...qsymL(`L_OUT${suffix}`, `${passives.Lo_uH.toFixed(2)}u`, 10000, 1600 + dy, 2, false, `Rser=${loRser}`),
        ...(res.isLLC
          ? [
              wire(10200, 1600 + dy, coutStartX, 1600 + dy, 'v_out'),
              ...(includeSharedBuses ? [] : [netLabel(coutStartX, 1600 + dy, 'v_out')]),
            ]
          : includeSharedBuses
          ? [
              wire(10200, 1600 + dy, coutStartX - 700, 1600 + dy, 'v_out_l'),
              netLabel(coutStartX - 700, 1600 + dy, 'v_out_l'),
              ...qsymR('R_IOUT_SNS', '1m', coutStartX - 500, 1600 + dy, 2),
              wire(coutStartX - 300, 1600 + dy, coutStartX, 1600 + dy, 'v_out'),
            ]
          : [
              wire(10200, 1600 + dy, coutStartX - 700, 1600 + dy, 'v_out_l'),
              netLabel(coutStartX - 700, 1600 + dy, 'v_out_l'),
            ])
      );
    } else if (state.txType === 'current-doubler') {
      const sx1 = useSrMosfet ? 6100 : 6000;
      const sx2 = useSrMosfet ? 8100 : 8000;
      out.push(
        ...qsymL(lSec1, `${Lsec_uH.toFixed(3)}u`, 4400, 900 + dy, 12, true),
        directiveText(3700, -150 + dy, `${kTx} ${lPri} ${lSec1} 0.9995`, 1),

        ...(useSrMosfet
          ? [
              ...qsymNmosSubckt(`Q_SR1${suffix}`, secModel.subcktName, 6000, 400 + dy, secHasKelvin),
              ...qsymNmosSubckt(`Q_SR2${suffix}`, secModel.subcktName, 8000, 400 + dy, secHasKelvin),
              wire(5800, 400 + dy, 5500, 400 + dy, gsr1),
              netLabel(5500, 400 + dy, gsr1),
              wire(7800, 400 + dy, 7500, 400 + dy, gsr2),
              netLabel(7500, 400 + dy, gsr2),
              ...(secHasKelvin
                ? [
                    wire(5900, 200 + dy, 5500, 200 + dy, skSr1),
                    netLabel(5500, 200 + dy, skSr1),
                    wire(7900, 200 + dy, 7400, 200 + dy, skSr2),
                    netLabel(7400, 200 + dy, skSr2),
                  ]
                : []),
            ]
          : [
              ...qsymDiodeSubckt(`D_SR1${suffix}`, secModel.subcktName, 6000, 400 + dy, 0),
              ...qsymDiodeSubckt(`D_SR2${suffix}`, secModel.subcktName, 8000, 400 + dy, 0),
            ]),

        wire(4400, 1100 + dy, sx1, 1100 + dy, secP),
        wire(sx1, 1100 + dy, sx1, 600 + dy, secP),
        wire(sx1, 1100 + dy, sx1, 1400 + dy, secP),
        wire(sx1, 1400 + dy, 9000, 1400 + dy, secP),
        wire(9000, 1400 + dy, 9800, 1400 + dy, secP),
        netLabel(5200, 1100 + dy, secP),

        wire(4400, 700 + dy, 5000, 700 + dy, secN),
        wire(5000, 700 + dy, 5000, -300 + dy, secN),
        wire(5000, -300 + dy, 7100, -300 + dy, secN),
        wire(7100, -300 + dy, 7100, 600 + dy, secN),
        wire(7100, 600 + dy, sx2, 600 + dy, secN),
        wire(sx2, 600 + dy, 9800, 600 + dy, secN),
        netLabel(7100, 600 + dy, secN),

        wire(sx1, 200 + dy, sx1, 0 + dy, 'GND'),
        wire(sx2, 200 + dy, sx2, 0 + dy, 'GND'),
        wire(sx1, 0 + dy, coutStartX, 0 + dy, 'GND'),
        netLabel(sx1, 0 + dy, 'GND'),

        // Current-Doubler Snubbers, Optional Secondary RCD Clamp & Dual Output Inductors L_OUT1 / L_OUT2
        ...(emitSecRcd
          ? [
              ...qsymDiodeNative(`D_RCD1${suffix}`, res.secRcdDiode.mpn, 8200, 2000 + dy, 0),
              ...qsymDiodeNative(`D_RCD2${suffix}`, res.secRcdDiode.mpn, 8700, 2000 + dy, 0),
              netLabel(8200, 1800 + dy, secP),
              netLabel(8700, 1800 + dy, secN),
              ...qsymC(`C_RCD${suffix}`, cRcdStr, 9300, 2000 + dy, 0),
              ...qsymR(`R_RCD${suffix}`, rRcdStr, 9900, 2000 + dy, 0),
              wire(8200, 2200 + dy, 8700, 2200 + dy, rcdClamp),
              wire(8700, 2200 + dy, 9300, 2200 + dy, rcdClamp),
              wire(9300, 2200 + dy, 9900, 2200 + dy, rcdClamp),
              netLabel(9000, 2200 + dy, rcdClamp),
              netLabel(9300, 1800 + dy, 'GND'),
              netLabel(9900, 1800 + dy, 'GND'),
            ]
          : []),
        ...(emitSecSnubber
          ? [
              ...qsymR(`R_SNUB${suffix}`, rSnubStr, 9000, 1100 + dy, 0),
              ...qsymC(`C_SNUB${suffix}`, cSnubStr, 9000, 500 + dy, 0),
              wire(9000, 1400 + dy, 9000, 1300 + dy, secP),
              wire(9000, 900 + dy, 9000, 700 + dy, snubMid),
              wire(9000, 800 + dy, 8500, 800 + dy, snubMid),
              netLabel(8500, 800 + dy, snubMid),
              wire(9000, 300 + dy, 9000, 0 + dy, 'GND'),
            ]
          : []),

        ...qsymL(`L_OUT1${suffix}`, `${passives.Lo_uH.toFixed(2)}u`, 10000, 1400 + dy, 2, false, `Rser=${loRser}`),
        ...qsymL(`L_OUT2${suffix}`, `${passives.Lo_uH.toFixed(2)}u`, 10000, 600 + dy, 2, false, `Rser=${loRser}`),

        ...(emitSecSnubber
          ? [
              ...qsymR(`R_SNUB2${suffix}`, rSnubStr, 11000, 1100 + dy, 0),
              ...qsymC(`C_SNUB2${suffix}`, cSnubStr, 11000, 500 + dy, 0),
              wire(11000, 1300 + dy, 11000, 1600 + dy, secN),
              netLabel(11000, 1600 + dy, secN),
              wire(11000, 900 + dy, 11000, 700 + dy, snubMid2),
              wire(11000, 800 + dy, 12200, 800 + dy, snubMid2),
              netLabel(12200, 800 + dy, snubMid2),
              wire(11000, 300 + dy, 11000, 0 + dy, 'GND'),
            ]
          : []),

        wire(10200, 1400 + dy, 11800, 1400 + dy, res.isLLC ? 'v_out' : 'v_out_l'),
        wire(10200, 600 + dy, 11800, 600 + dy, res.isLLC ? 'v_out' : 'v_out_l'),
        wire(11800, 600 + dy, 11800, 1600 + dy, res.isLLC ? 'v_out' : 'v_out_l'),
        ...(res.isLLC
          ? [
              wire(11800, 1600 + dy, coutStartX, 1600 + dy, 'v_out'),
              ...(includeSharedBuses ? [] : [netLabel(coutStartX, 1600 + dy, 'v_out')]),
            ]
          : includeSharedBuses
          ? [
              wire(11800, 1600 + dy, coutStartX - 700, 1600 + dy, 'v_out_l'),
              netLabel(11800, 1600 + dy, 'v_out_l'),
              ...qsymR('R_IOUT_SNS', '1m', coutStartX - 500, 1600 + dy, 2),
              wire(coutStartX - 300, 1600 + dy, coutStartX, 1600 + dy, 'v_out'),
            ]
          : [
              wire(11800, 1600 + dy, coutStartX - 700, 1600 + dy, 'v_out_l'),
              netLabel(coutStartX - 700, 1600 + dy, 'v_out_l'),
            ])
      );
    } else {
      const sx1 = useSrMosfet ? 6100 : 6000;
      const sx2 = useSrMosfet ? 8100 : 8000;
      out.push(
        ...qsymL(lSec1, `${Lsec_uH.toFixed(3)}u`, 4400, 900 + dy, 12, true),
        directiveText(3700, -150 + dy, `${kTx} ${lPri} ${lSec1} 0.9995`, 1),

        ...(useSrMosfet
          ? [
              ...qsymNmosSubckt(`Q_SR1${suffix}`, secModel.subcktName, 6000, 1400 + dy, secHasKelvin),
              ...qsymNmosSubckt(`Q_SR2${suffix}`, secModel.subcktName, 6000, 400 + dy, secHasKelvin),
              ...qsymNmosSubckt(`Q_SR3${suffix}`, secModel.subcktName, 8000, 1400 + dy, secHasKelvin),
              ...qsymNmosSubckt(`Q_SR4${suffix}`, secModel.subcktName, 8000, 400 + dy, secHasKelvin),
              wire(5800, 1400 + dy, 5500, 1400 + dy, gsr1),
              netLabel(5500, 1400 + dy, gsr1),
              wire(5800, 400 + dy, 5500, 400 + dy, gsr2),
              netLabel(5500, 400 + dy, gsr2),
              wire(7800, 1400 + dy, 7500, 1400 + dy, gsr3),
              netLabel(7500, 1400 + dy, gsr3),
              wire(7800, 400 + dy, 7500, 400 + dy, gsr4),
              netLabel(7500, 400 + dy, gsr4),
              ...(secHasKelvin
                ? [
                    wire(5900, 1200 + dy, 5500, 1200 + dy, skSr1),
                    netLabel(5500, 1200 + dy, skSr1),
                    wire(5900, 200 + dy, 5500, 200 + dy, skSr2),
                    netLabel(5500, 200 + dy, skSr2),
                    wire(7900, 1200 + dy, 7500, 1200 + dy, skSr3),
                    netLabel(7500, 1200 + dy, skSr3),
                    wire(7900, 200 + dy, 7500, 200 + dy, skSr4),
                    netLabel(7500, 200 + dy, skSr4),
                  ]
                : []),
            ]
          : [
              ...qsymDiodeSubckt(`D_SR1${suffix}`, secModel.subcktName, 6000, 1400 + dy, 0),
              ...qsymDiodeSubckt(`D_SR2${suffix}`, secModel.subcktName, 6000, 400 + dy, 0),
              ...qsymDiodeSubckt(`D_SR3${suffix}`, secModel.subcktName, 8000, 1400 + dy, 0),
              ...qsymDiodeSubckt(`D_SR4${suffix}`, secModel.subcktName, 8000, 400 + dy, 0),
            ]),

        wire(4400, 1100 + dy, 5200, 1100 + dy, secP),
        wire(5200, 1100 + dy, 5200, 900 + dy, secP),
        wire(5200, 900 + dy, sx1, 900 + dy, secP),
        wire(4400, 700 + dy, 5000, 700 + dy, secN),
        wire(5000, 700 + dy, 5000, -300 + dy, secN),
        wire(5000, -300 + dy, 7000, -300 + dy, secN),
        wire(7000, -300 + dy, 7000, 900 + dy, secN),
        wire(7000, 900 + dy, sx2, 900 + dy, secN),

        wire(sx1, 1600 + dy, sx2, 1600 + dy, vRectSec),
        wire(sx2, 1600 + dy, 9000, 1600 + dy, vRectSec),
        wire(9000, 1600 + dy, 10100, 1600 + dy, vRectSec),
        wire(9000, 1600 + dy, 9000, 1800 + dy, vRectSec),
        netLabel(9000, 1800 + dy, vRectSec),
        wire(sx1, 1200 + dy, sx1, 600 + dy, secP),
        netLabel(sx1, 900 + dy, secP),
        wire(sx2, 1200 + dy, sx2, 600 + dy, secN),
        netLabel(sx2, 900 + dy, secN),
        wire(sx1, 200 + dy, sx1, 0 + dy, 'GND'),
        wire(sx2, 200 + dy, sx2, 0 + dy, 'GND'),
        wire(sx1, 0 + dy, coutStartX, 0 + dy, 'GND'),
        netLabel(sx1, 0 + dy, 'GND'),

        // Optional Secondary Coil RCD Clamp (D_RCD + C_RCD || R_RCD)
        ...(emitSecRcd
          ? [
              ...qsymDiodeNative(`D_RCD${suffix}`, res.secRcdDiode.mpn, 8500, 2300 + dy, 0),
              wire(8500, 1600 + dy, 8500, 2100 + dy, vRectSec),
              ...qsymC(`C_RCD${suffix}`, cRcdStr, 9000, 2700 + dy, 0),
              ...qsymR(`R_RCD${suffix}`, rRcdStr, 9700, 2700 + dy, 0),
              wire(8500, 2500 + dy, 8500, 2900 + dy, rcdClamp),
              wire(8500, 2900 + dy, 9000, 2900 + dy, rcdClamp),
              wire(9000, 2900 + dy, 9700, 2900 + dy, rcdClamp),
              netLabel(8700, 2900 + dy, rcdClamp),
              netLabel(9000, 2500 + dy, 'GND'),
              netLabel(9700, 2500 + dy, 'GND'),
            ]
          : []),

        // Secondary RC snubber damps L_lk-C_oss rectifier commutation ringing
        ...(emitSecSnubber
          ? [
              ...qsymR(`R_SNUB${suffix}`, rSnubStr, 9300, 1100 + dy, 0),
              ...qsymC(`C_SNUB${suffix}`, cSnubStr, 9300, 500 + dy, 0),
              wire(9300, 1600 + dy, 9300, 1300 + dy, vRectSec),
              wire(9300, 900 + dy, 9300, 700 + dy, snubMid),
              wire(9300, 800 + dy, 8800, 800 + dy, snubMid),
              netLabel(8800, 800 + dy, snubMid),
              wire(9300, 300 + dy, 9300, 0 + dy, 'GND'),
            ]
          : []),

        ...qsymL(`L_OUT${suffix}`, `${passives.Lo_uH.toFixed(2)}u`, 10300, 1600 + dy, 2, false, `Rser=${loRser}`),
        ...(res.isLLC
          ? [
              wire(10500, 1600 + dy, coutStartX, 1600 + dy, 'v_out'),
              ...(includeSharedBuses ? [] : [netLabel(coutStartX, 1600 + dy, 'v_out')]),
            ]
          : includeSharedBuses
          ? [
              wire(10500, 1600 + dy, coutStartX - 700, 1600 + dy, 'v_out_l'),
              netLabel(coutStartX - 700, 1600 + dy, 'v_out_l'),
              ...qsymR('R_IOUT_SNS', '1m', coutStartX - 500, 1600 + dy, 2),
              wire(coutStartX - 300, 1600 + dy, coutStartX, 1600 + dy, 'v_out'),
            ]
          : [
              wire(10500, 1600 + dy, coutStartX - 700, 1600 + dy, 'v_out_l'),
              netLabel(coutStartX - 700, 1600 + dy, 'v_out_l'),
            ])
      );
    }

    return out;
  };

  const coutStartX = state.txType === 'current-doubler' ? 12600 : 11600;
  lines.push(...emitSinglePhaseBlock('', 0, true, coutStartX));

  const isTwoPhase = state.topology === 'psfb-2ph';
  if (isTwoPhase) {
    lines.push(...emitSinglePhaseBlock('_2', 3600, false, coutStartX));
  }

  // --- ZONE 4: HYBRID OUTPUT CAPACITOR BANK & LOAD (x=coutStartX.., 1700-unit pitch) ---
  let prevCoutX = coutStartX;
  coutUnits.forEach((u, idx) => {
    const cx = coutStartX + idx * capPitch;
    lines.push(
      ...qsymC(u.refDes, `${u.cap_uF}u`, cx, 800, 0, `Rser=${u.esr_mOhm}m Lser=${u.esl_nH}n`),
      wire(cx, 1600, cx, 1000, 'v_out'),
      wire(cx, 600, cx, 0, 'GND')
    );
    if (idx > 0) {
      lines.push(wire(prevCoutX, 1600, cx, 1600, 'v_out'), wire(prevCoutX, 0, cx, 0, 'GND'));
    }
    prevCoutX = cx;
  });
  const rloadX = prevCoutX + capPitch;
  lines.push(
    ...qsymR('R_LOAD', `${Rload.toFixed(3)}`, rloadX, 800, 0),
    wire(prevCoutX, 1600, rloadX, 1600, 'v_out'),
    wire(rloadX, 1600, rloadX, 1000, 'v_out'),
    wire(rloadX, 600, rloadX, 0, 'GND'),
    wire(prevCoutX, 0, rloadX, 0, 'GND'),
    netLabel(coutStartX, 0, 'GND'),
    netLabel(prevCoutX + 700, 1600, 'v_out')
  );

  return { lines, vinX, cinStartX, topY: isTwoPhase ? 6200 : 2600 };
}

/**
 * Primary DC-DC Schematic: 100% Native SPICE (immediately runnable on F5 in QSPICE).
 */
function buildDcDcPlotDirectives(
  state: DcDcDesignState,
  res: DcDcResults,
  isCblock: boolean,
  x: number,
  yStart: number
): string[] {
  const isTwoPhase = state.topology === 'psfb-2ph';
  const tankPlot = isTwoPhase
    ? '.plot V(sw_a,sw_b) I(L_LK) I(L_LK_2)'
    : '.plot V(sw_a,sw_b) I(L_LK)';
  const outIndPlot =
    state.txType === 'current-doubler'
      ? isTwoPhase
        ? '.plot I(L_OUT1) I(L_OUT2) I(L_OUT1_2) I(L_OUT2_2)'
        : '.plot I(L_OUT1) I(L_OUT2) V(sec_p) V(sec_n)'
      : state.txType === 'center-tapped'
        ? isTwoPhase
          ? '.plot I(L_OUT) I(L_OUT_2) V(sec_ct)'
          : '.plot I(L_OUT) V(sec_ct)'
        : isTwoPhase
          ? '.plot I(L_OUT) I(L_OUT_2) V(v_rect_sec)'
          : '.plot I(L_OUT) V(v_rect_sec)';
  const ctrlPlot = isCblock
    ? state.topology === 'llc-hb'
      ? '.plot V(comp_node) V(g1) V(g2)'
      : '.plot V(comp_node) V(g1) V(g3)'
    : res.isLLC
      ? state.topology === 'llc-hb'
        ? '.plot V(comp_node) V(g1) V(g2)'
        : '.plot V(comp_node) V(g1) V(g3)'
      : '.plot V(comp_node) V(d_cmd_dc) V(g1) V(g3)';

  return [
    directiveText(x, yStart, '.plot V(v_out) I(R_LOAD)', 1),
    directiveText(x, yStart - 300, tankPlot, 1),
    directiveText(x, yStart - 600, outIndPlot, 1),
    directiveText(x, yStart - 900, ctrlPlot, 1),
  ];
}

function buildAcDcPlotDirectives(
  state: AcDcDesignState,
  res: AcDcResults,
  isCblock: boolean,
  x: number,
  yStart: number
): string[] {
  const hasTwoPhases = res.nPhases === 2 || state.topology === 'dual-boost-bridgeless';
  const boostPlot = hasTwoPhases ? '.plot I(L_PFC1) I(L_PFC2)' : '.plot I(L_PFC1)';
  const ctrlPlot = isCblock
    ? hasTwoPhases
      ? '.plot V(il_sns) V(gpfc1) V(gpfc2)'
      : '.plot V(il_sns) V(gpfc1)'
    : '.plot V(i_ref) V(d_cmd) V(gpfc1)';

  return [
    directiveText(x, yStart, '.plot V(v_dc) I(R_LOAD)', 1),
    directiveText(x, yStart - 300, '.plot V(ac_in,ac_n) I(L_DM)', 1),
    directiveText(x, yStart - 600, boostPlot, 1),
    directiveText(x, yStart - 900, ctrlPlot, 1),
  ];
}

function buildCombinedPlotDirectives(
  acdcState: AcDcDesignState,
  acdcRes: AcDcResults,
  dcdcState: DcDcDesignState,
  x: number,
  yStart: number
): string[] {
  const pfcHasTwoPhases =
    acdcRes.nPhases === 2 || acdcState.topology === 'dual-boost-bridgeless';
  const dcIsTwoPhase = dcdcState.topology === 'psfb-2ph';
  const pfcPlot = pfcHasTwoPhases ? '.plot I(L_PFC1) I(L_PFC2)' : '.plot I(L_PFC1)';
  const dcTankPlot =
    dcdcState.txType === 'current-doubler'
      ? '.plot V(sw_a,sw_b) I(L_LK) I(L_OUT1) I(L_OUT2)'
      : dcIsTwoPhase
        ? '.plot V(sw_a,sw_b) I(L_LK) I(L_OUT) I(L_OUT_2)'
        : '.plot V(sw_a,sw_b) I(L_LK) I(L_OUT)';

  return [
    directiveText(x, yStart, '.plot V(v_dc) V(v_out) I(R_LOAD)', 1),
    directiveText(x, yStart - 300, '.plot V(ac_in,ac_n) I(L_DM)', 1),
    directiveText(x, yStart - 600, pfcPlot, 1),
    directiveText(x, yStart - 900, dcTankPlot, 1),
  ];
}

function resolveDcDcSimStopUs(fswHz: number, simStopTime_us?: number): {
  tStop_us: number;
  tMeasStart_us: number;
  maxStep: string;
} {
  const tStop_us =
    typeof simStopTime_us === 'number' && Number.isFinite(simStopTime_us) && simStopTime_us > 0
      ? Math.max(50, Math.round(simStopTime_us))
      : Math.round(Math.max(250, (1e6 / fswHz) * 30));
  const tMeasStart_us = Math.round(tStop_us * 0.72);
  const maxStep = tStop_us <= 10000 ? '50n' : '100n';
  return { tStop_us, tMeasStart_us, maxStep };
}

function buildDcDcQsch(
  baseName: string,
  ctrlFn: string,
  state: DcDcDesignState,
  res: DcDcResults,
  simStopTime_us?: number,
  overrides?: QspiceDesignOverrides
): string {
  const fswHz = state.fsw_kHz * 1e3;
  const tDead_ns = Math.max(40, state.deadTime_ns);
  const { tStop_us, tMeasStart_us, maxStep } = resolveDcDcSimStopUs(fswHz, simStopTime_us);
  const vgsDrv = Math.max(5, Math.min(20, state.Vgs_drive_V || 12));
  const dInit = res.isLLC
    ? 0.5
    : Math.max(0.15, Math.min(0.94, res.D_applied_nom + (tDead_ns * 1e-9) * fswHz * 2));

  const priModel = generateManufacturerMosfetSubckt(res.priDevice, state.nParallelPri);
  const { model: secModel, isMosfet: useSrMosfet } = resolveDcDcSecModel(state, res);
  const stage = buildDcDcPowerStageLines(state, res, priModel, secModel, useSrMosfet, overrides);
  const hasPriDiodeClamp = !res.isLLC && state.clampVariant === 'pri-diode-clamp';
  const hasSecRcdClamp = isSecRcdClampActive(state);
  const rSenseOhm = Math.max(0.0005, state.Rsense_mOhm * 1e-3);
  const seTsw = res.Se_ramp_V_us * 1e6 * (0.5 / fswHz);

  const lines: string[] = [
    '«schematic',
    directiveText(
      stage.vinX,
      stage.topY + 400,
      `; VoltCraft Power Electronics Studio -- QSPICE (${state.topology.toUpperCase()} | ${state.txType} | ${state.controlType.toUpperCase()} | ${state.presetName})`,
      1.25
    ),
    directiveText(
      stage.vinX,
      stage.topY + 100,
      `; Pri: ${priModel.manufacturer} ${res.priDevice.id} (Vgs=${vgsDrv}V, .SUBCKT ${priModel.subcktName}) | Sec: ${secModel.manufacturer} ${res.secDevice.id} (.SUBCKT ${secModel.subcktName})`,
      1.0
    ),
    ...stage.lines,
  ];

  const useKelvinPri = priModel.hasKelvinPin && state.kelvinSourcePri !== false;
  const sk1 = useKelvinPri ? 'sk1' : 'sw_a';
  const sk2 = useKelvinPri ? 'sk2' : 'GND';
  const sk3 = useKelvinPri ? 'sk3' : 'sw_b';
  const sk4 = useKelvinPri ? 'sk4' : 'GND';
  const secHasKelvin = useSrMosfet && secModel.hasKelvinPin;

  // --- ZONE 5A: ISOLATED GATE DRIVERS & TOPOLOGY-EXACT CONTROL MODULATOR ---
  if (res.isLLC) {
    // LLC Resonant: Variable-Frequency PFM VCO (50% duty complementary legs, NOT PSFB phase shift)
    const fCmdExpr =
      state.controlType === 'charge-control'
        ? `V=limit(FSW*(1.35-0.35*(V(comp_node)/4.0)+0.04*(abs(I(R_ISNS))*10-${res.Vth_charge_V.toFixed(3)})),0.55*FSW,1.85*FSW)`
        : `V=limit(FSW*(1.35-0.35*(V(comp_node)/4.0)),0.55*FSW,1.85*FSW)`;
    lines.push(
      ...qsymBv('B_FCMD', fCmdExpr, -10600, -1400, false),
      wire(-10600, -1200, -10600, -1000, 'f_cmd'),
      netLabel(-10600, -1000, 'f_cmd'),
      wire(-10600, -1600, -10600, -1800, 'GND'),
      netLabel(-10600, -1800, 'GND'),

      ...qsymBv(
        'B_G1',
        'V=VGS_DRV*0.5*(1+tanh(60*(sin(2*PI*idt(V(f_cmd)))-sin(PI*TDEAD*V(f_cmd)))))',
        -4200,
        -1400,
        false
      ),
      ...qsymGateDriverOut('R_G1', '4.7', 'g1_drv', 'g1', -4200, -1400),
      wire(-4200, -1600, -4200, -1800, sk1),
      netLabel(-4200, -1800, sk1),

      ...qsymBv(
        'B_G2',
        'V=VGS_DRV*0.5*(1+tanh(60*(-sin(2*PI*idt(V(f_cmd)))-sin(PI*TDEAD*V(f_cmd)))))',
        -10600,
        -2800,
        false
      ),
      ...qsymGateDriverOut('R_G2', '4.7', 'g2_drv', 'g2', -10600, -2800),
      wire(-10600, -3000, -10600, -3200, sk2),
      netLabel(-10600, -3200, sk2)
    );

    if (state.topology === 'llc-fb') {
      lines.push(
        ...qsymBv(
          'B_G3',
          'V=VGS_DRV*0.5*(1+tanh(60*(-sin(2*PI*idt(V(f_cmd)))-sin(PI*TDEAD*V(f_cmd)))))',
          -4200,
          -2800,
          false
        ),
        ...qsymGateDriverOut('R_G3', '4.7', 'g3_drv', 'g3', -4200, -2800),
        wire(-4200, -3000, -4200, -3200, sk3),
        netLabel(-4200, -3200, sk3),

        ...qsymBv(
          'B_G4',
          'V=VGS_DRV*0.5*(1+tanh(60*(sin(2*PI*idt(V(f_cmd)))-sin(PI*TDEAD*V(f_cmd)))))',
          -10600,
          -4200,
          false
        ),
        ...qsymGateDriverOut('R_G4', '4.7', 'g4_drv', 'g4', -10600, -4200),
        wire(-10600, -4400, -10600, -4600, sk4),
        netLabel(-10600, -4600, sk4)
      );
    }
    lines.push(...buildDcDcSrGateDriveQschLines(state.txType, useSrMosfet, -5600, '', secHasKelvin, res.secDevice.tech.includes('SiC') ? 15 : 10));
  } else {
    // PSFB Phase-Shift PWM (1-Phase & 2-Phase Interleaved): continuous time/TSW carrier with sharp tanh(60*...) edges
    const srVgsDrv = res.secDevice.tech.includes('SiC') ? 15 : 10;
    const isCurrentMode = state.controlType !== '2p2z' && state.controlType !== 'type-iii';
    const nPhases = state.topology === 'psfb-2ph' ? 2 : 1;
    const isCdr = state.txType === 'current-doubler';
    const loEffuH = resolveEffectiveDcDcPassives(
      state,
      res,
      overrides?.inductorConfigs,
      overrides?.capacitorConfigs
    ).Lo_uH;
    const loEffH = Math.max(0.5e-6, (loEffuH * 1e-6) / (nPhases * (isCdr ? 2 : 1)));
    const nTurns = Math.max(0.2, res.Np_actual / Math.max(1, res.Ns_actual));
    const vRectDrive = Math.max(10, state.Vin_nom_V / nTurns);
    const fCiHz = Math.min(fswHz * 0.35, Math.max(5e3, fswHz * 0.25));
    const kiInner = (2 * Math.PI * fCiHz * loEffH) / vRectDrive;
    const kRefl = isCdr ? 1 / (2 * nTurns) : 1 / nTurns;
    const rSenseEff = Math.max(0.005, (state.Rsense_mOhm * 1e-3) / kRefl);
    const gCs = 1 / rSenseEff;
    const iOutNom = state.Pout_W / Math.max(1, state.Vout_V);
    const dCmdExpr = isCurrentMode
      ? `V=limit(D_INIT*(VOUT_REF/${state.Vout_V.toFixed(2)})+${kiInner.toFixed(5)}*((V(comp_node)-D_INIT*4.0)*${gCs.toFixed(3)}+${iOutNom.toFixed(2)}*(VOUT_REF/${state.Vout_V.toFixed(2)})-(V(v_out_l)-V(v_out))*1000.0),0.08,0.92)`
      : `V=limit(V(comp_node)*0.25,0.08,0.92)`;

    lines.push(
      ...qsymV('V_G1', `PULSE(0 ${vgsDrv} 0 15n 15n {TON} {TSW})`, -10600, -1400, 0, false),
      ...qsymGateDriverOut('R_G1', '4.7', 'g1_drv', 'g1', -10600, -1400),
      wire(-10600, -1600, -10600, -1800, sk1),
      netLabel(-10600, -1800, sk1),

      ...qsymV('V_G2', `PULSE(0 ${vgsDrv} {THALF} 15n 15n {TON} {TSW})`, -5600, -1400, 0, false),
      ...qsymGateDriverOut('R_G2', '4.7', 'g2_drv', 'g2', -5600, -1400),
      wire(-5600, -1600, -5600, -1800, sk2),
      netLabel(-5600, -1800, sk2),

      ...qsymBv('B_DCMD', dCmdExpr, -10600, -2800, false),
      wire(-10600, -2600, -10600, -2400, 'd_cmd_dc'),
      netLabel(-10600, -2400, 'd_cmd_dc'),
      wire(-10600, -3000, -10600, -3200, 'GND'),
      netLabel(-10600, -3200, 'GND'),

      ...qsymBv(
        'B_G3',
        'V=VGS_DRV*0.5*(1+tanh(60*(sin(2*PI*(time/TSW)-PI*V(d_cmd_dc)-PI*TDEAD/TSW)-sin(PI*TDEAD/TSW))))',
        -3400,
        -2800,
        false
      ),
      ...qsymGateDriverOut('R_G3', '4.7', 'g3_drv', 'g3', -3400, -2800),
      wire(-3400, -3000, -3400, -3200, sk3),
      netLabel(-3400, -3200, sk3),

      ...qsymBv(
        'B_G4',
        'V=VGS_DRV*0.5*(1+tanh(60*(-sin(2*PI*(time/TSW)-PI*V(d_cmd_dc)-PI*TDEAD/TSW)-sin(PI*TDEAD/TSW))))',
        -10600,
        -4200,
        false
      ),
      ...qsymGateDriverOut('R_G4', '4.7', 'g4_drv', 'g4', -10600, -4200),
      wire(-10600, -4400, -10600, -4600, sk4),
      netLabel(-10600, -4600, sk4),
      ...buildDcDcSrGateDriveQschLines(state.txType, useSrMosfet, -5600, '', secHasKelvin, srVgsDrv)
    );

    if (state.topology === 'psfb-2ph') {
      const sk1_2 = useKelvinPri ? 'sk1_2' : 'sw_a_2';
      const sk2_2 = useKelvinPri ? 'sk2_2' : 'GND';
      const sk3_2 = useKelvinPri ? 'sk3_2' : 'sw_b_2';
      const sk4_2 = useKelvinPri ? 'sk4_2' : 'GND';
      // Phase-2 90-deg interleaved gate drivers
      lines.push(
        ...qsymV('V_G1_2', `PULSE(0 ${vgsDrv} {0.25*TSW} 15n 15n {TON} {TSW})`, -10600, -7000, 0, false),
        ...qsymGateDriverOut('R_G1_2', '4.7', 'g1_2_drv', 'g1_2', -10600, -7000),
        wire(-10600, -7200, -10600, -7400, sk1_2),
        netLabel(-10600, -7400, sk1_2),

        ...qsymV('V_G2_2', `PULSE(0 ${vgsDrv} {0.75*TSW} 15n 15n {TON} {TSW})`, -5600, -7000, 0, false),
        ...qsymGateDriverOut('R_G2_2', '4.7', 'g2_2_drv', 'g2_2', -5600, -7000),
        wire(-5600, -7200, -5600, -7400, sk2_2),
        netLabel(-5600, -7400, sk2_2),

        ...qsymBv(
          'B_G3_2',
          'V=VGS_DRV*0.5*(1+tanh(60*(sin(2*PI*(time/TSW-0.25)-PI*V(d_cmd_dc)-PI*TDEAD/TSW)-sin(PI*TDEAD/TSW))))',
          -10600,
          -8400,
          false
        ),
        ...qsymGateDriverOut('R_G3_2', '4.7', 'g3_2_drv', 'g3_2', -10600, -8400),
        wire(-10600, -8600, -10600, -8800, sk3_2),
        netLabel(-10600, -8800, sk3_2),

        ...qsymBv(
          'B_G4_2',
          'V=VGS_DRV*0.5*(1+tanh(60*(-sin(2*PI*(time/TSW-0.25)-PI*V(d_cmd_dc)-PI*TDEAD/TSW)-sin(PI*TDEAD/TSW))))',
          -2800,
          -8400,
          false
        ),
        ...qsymGateDriverOut('R_G4_2', '4.7', 'g4_2_drv', 'g4_2', -2800, -8400),
        wire(-2800, -8600, -2800, -8800, sk4_2),
        netLabel(-2800, -8800, sk4_2),
        ...buildDcDcSrGateDriveQschLines(state.txType, useSrMosfet, -9800, '_2', secHasKelvin, srVgsDrv)
      );
    }
  }

  // --- ZONE 5B: EXACT DESIGNED COMPENSATOR NETWORK (REAL TYPE-II OP-AMP / OTA OR TYPE-III) ---
  const isOta = !res.isTwoZeroComp && res.type2Architecture === 'ota';
  const isPureVmc = !res.isLLC && (state.controlType === '2p2z' || state.controlType === 'type-iii');
  const vmcScale = isPureVmc ? 0.25 : 1.0;
  const vrefStr = isOta ? '1.25' : '2.5';
  const r1ScaledK = res.R1_kOhm * vmcScale;
  const rFbBotK = isOta
    ? res.R4_ota_kOhm
    : Math.max(0.2, (r1ScaledK * 2.5) / Math.max(0.5, state.Vout_V - 2.5));
  const rFbTopK = isOta ? res.R1_ota_kOhm : r1ScaledK;

  lines.push(
    ...qsymV('V_REF', vrefStr, 2800, -1600, 0),
    wire(2800, -1400, 2800, -1200, 'ref_node'),
    netLabel(2800, -1200, 'ref_node'),
    wire(2800, -1800, 2800, -2000, 'GND'),
    netLabel(2800, -2000, 'GND'),

    ...qsymR('R_FB_TOP', `${rFbTopK.toFixed(2)}k`, 4300, -1300, 2),
    wire(3800, -1300, 4100, -1300, 'v_out'),
    netLabel(3800, -1300, 'v_out'),
    wire(4500, -1300, 5100, -1300, 'fb_node'),
    ...qsymR('R_FB_BOT', '{R_FB_BOT_VAL}', 5100, -1700, 0),
    wire(5100, -1300, 5100, -1500, 'fb_node'),
    wire(5100, -1900, 5100, -2100, 'GND'),
    netLabel(5100, -2100, 'GND'),
    netLabel(5100, -1300, 'fb_node')
  );

  if (isOta) {
    const gmS = (res.ota_gm_mS * 1e-3).toFixed(5);
    lines.push(
      ...qsymBv(
        'B_OTA',
        `V=limit(V(comp_node)+100e3*${gmS}*(V(ref_node)-V(fb_node)),0.25,3.85)`,
        6400,
        -1600,
        true
      ),
      wire(6400, -1400, 6400, -1200, 'ea_int'),
      netLabel(6400, -1200, 'ea_int'),
      wire(6400, -1800, 6400, -2000, 'GND'),
      netLabel(6400, -2000, 'GND'),

      ...qsymR('R_OTA_G', '100k', 8000, -1200, 2),
      wire(6400, -1200, 7800, -1200, 'ea_int'),
      wire(8200, -1200, 9800, -1200, 'comp_node'),
      wire(9800, -1200, 10800, -1200, 'comp_node'),
      netLabel(9000, -1200, 'comp_node'),

      ...qsymR('R_OTA_Z', `${res.R2_ota_kOhm.toFixed(2)}k`, 9800, -1600, 0),
      wire(9800, -1200, 9800, -1400, 'comp_node'),
      wire(9800, -1800, 9800, -2000, 'comp_z'),
      netLabel(9800, -1900, 'comp_z'),
      ...qsymC('C_OTA_1', `${res.C1_ota_e24_nF.toFixed(2)}n`, 9800, -2400, 0),
      wire(9800, -2000, 9800, -2200, 'comp_z'),
      wire(9800, -2600, 9800, -2800, 'GND'),
      netLabel(9800, -2800, 'GND'),

      ...qsymC('C_OTA_2', `${res.C2_ota_e24_pF.toFixed(0)}p`, 10800, -1600, 0),
      wire(10800, -1200, 10800, -1400, 'comp_node'),
      wire(10800, -1800, 10800, -2000, 'GND'),
      netLabel(10800, -2000, 'GND')
    );
  } else {
    lines.push(
      ...qsymBv(
        'B_EA',
        'V=limit(D_INIT*4.0+5000.0*(V(ref_node)-V(fb_node)),0.25,3.85)',
        6400,
        -1600,
        true
      ),
      wire(6400, -1400, 6400, -1200, 'ea_raw'),
      netLabel(6400, -1200, 'ea_raw'),
      wire(6400, -1800, 6400, -2000, 'GND'),
      netLabel(6400, -2000, 'GND'),

      ...qsymR('R_EA_P', '100', 7200, -1200, 2),
      wire(6400, -1200, 7000, -1200, 'ea_raw'),
      wire(7400, -1200, 7800, -1200, 'ea_int'),
      netLabel(7600, -1200, 'ea_int'),

      ...qsymC('C_EA_P', '1n', 7800, -1600, 0),
      wire(7800, -1200, 7800, -1400, 'ea_int'),
      wire(7800, -1800, 7800, -2000, 'GND'),
      netLabel(7800, -2000, 'GND'),

      ...qsymR('R_EA_OUT', '50', 8400, -1200, 2),
      wire(7800, -1200, 8200, -1200, 'ea_int'),
      wire(8600, -1200, 9400, -1200, 'comp_node'),
      netLabel(9400, -1200, 'comp_node'),

      // Real Type-II / Type-III Op-Amp Feedback Network (fb_node <-> comp_node)
      ...qsymR('R_COMP_2', `${res.R2_kOhm.toFixed(2)}k`, 9600, -3400, 2),
      wire(9000, -3400, 9400, -3400, 'fb_node'),
      netLabel(9000, -3400, 'fb_node'),
      wire(9800, -3400, 10200, -3400, 'comp_z'),
      netLabel(10000, -3400, 'comp_z'),
      ...qsymC('C_COMP_1', `${res.C1_e24_nF.toFixed(2)}n`, 10400, -3400, 2),
      wire(10600, -3400, 11000, -3400, 'comp_node'),
      netLabel(11000, -3400, 'comp_node'),

      ...qsymC('C_COMP_2', `${res.C2_e24_pF.toFixed(0)}p`, 9800, -4000, 2),
      wire(9200, -4000, 9600, -4000, 'fb_node'),
      netLabel(9200, -4000, 'fb_node'),
      wire(10000, -4000, 10500, -4000, 'comp_node'),
      netLabel(10500, -4000, 'comp_node')
    );
  }

  if (res.isTwoZeroComp) {
    lines.push(
      ...qsymR('R_LEAD', `${(res.R3_kOhm * vmcScale).toFixed(2)}k`, 4300, -2600, 2),
      ...qsymC('C_LEAD', `${(res.C3_e24_nF / vmcScale).toFixed(2)}n`, 5400, -2600, 2),
      wire(3900, -2600, 4100, -2600, 'v_out'),
      netLabel(3900, -2600, 'v_out'),
      wire(4500, -2600, 5200, -2600, 'lead_mid'),
      netLabel(4900, -2600, 'lead_mid'),
      wire(5600, -2600, 5900, -2600, 'fb_node'),
      netLabel(5900, -2600, 'fb_node')
    );
  }

  // --- ZONE 6: QSPICE SIMULATION DIRECTIVES (x=+13400, y=-1100..-4900) ---
  const clampModels = resolveDcDcClampModelLines(hasPriDiodeClamp, hasSecRcdClamp, res);
  const tankIcStr =
    state.topology === 'psfb-2ph'
      ? 'V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0 V(sw_a_2)=0 V(pri_lk_2)=0 V(pri_hot_2)=0 V(sw_b_2)=0'
      : 'V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0';
  const compIcStr = isOta
    ? `V(comp_node)={D_INIT*4.0} V(comp_z)={D_INIT*4.0} V(fb_node)=1.25`
    : `V(comp_node)={D_INIT*4.0} V(ea_int)={D_INIT*4.0} V(comp_z)=2.5 V(fb_node)=2.5${res.isTwoZeroComp ? ' V(lead_mid)={VOUT_REF*0.98}' : ''}`;
  const voutLIcStr = res.isLLC ? '' : ' V(v_out_l)={VOUT_REF*0.98}';
  const rFbBotParam = `R_FB_BOT_VAL={${(rFbTopK * 1000).toFixed(1)}/max(0.1,VOUT_REF/${vrefStr}-1)}`;
  lines.push(
    directiveText(13400, -1100, '.lib voltcraft_models.lib', 1),
    ...clampModels.map((mdl, idx) => directiveText(13400, -800 + idx * 300, mdl, 0.9)),
    directiveText(
      13400,
      -1400,
      `.param FSW=${fswHz} VIN=${state.Vin_nom_V} VOUT_REF=${state.Vout_V} D_INIT=${dInit.toFixed(4)} VGS_DRV=${vgsDrv} ${rFbBotParam}`,
      1
    ),
    directiveText(
      13400,
      -1700,
      `.param TSW={1/FSW} THALF={0.5*TSW} TDEAD=${tDead_ns}n TON={THALF-TDEAD}`,
      1
    ),
    directiveText(13400, -2000, `.ic V(v_out)={VOUT_REF*0.98}${voutLIcStr} ${compIcStr} ${tankIcStr}`, 1),
    directiveText(13400, -2300, '.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7', 1),
    directiveText(13400, -2600, `.tran 0 ${tStop_us}u 0 ${maxStep}`, 1),
    directiveText(
      13400,
      -2900,
      `.meas TRAN Vout_avg AVG V(v_out) FROM ${tMeasStart_us}u TO ${tStop_us}u`,
      1
    ),
    directiveText(
      13400,
      -3200,
      `.meas TRAN Ipri_rms RMS I(L_LK) FROM ${tMeasStart_us}u TO ${tStop_us}u`,
      1
    ),
    ...buildDcDcPlotDirectives(state, res, false, 13400, -3500),
    directiveText(
      13400,
      -4700,
      `; C++ DLL closed-loop variant: ${baseName}_cblock.qsch (${ctrlFn}.cpp) | Pre-sim: ${baseName}.qraw`,
      0.9
    ),
    '»',
    ''
  );

  return toCrlf(lines.join('\n'));
}

/**
 * Optional C++ Ø(.DLL) Closed-Loop Schematic (<baseName>_cblock.qsch).
 */
function buildDcDcCblockQsch(
  baseName: string,
  ctrlFn: string,
  state: DcDcDesignState,
  res: DcDcResults,
  simStopTime_us?: number,
  overrides?: QspiceDesignOverrides
): string {
  const fswHz = state.fsw_kHz * 1e3;
  const { tStop_us, tMeasStart_us, maxStep } = resolveDcDcSimStopUs(fswHz, simStopTime_us);

  const vgsDrv = Math.max(5, Math.min(20, state.Vgs_drive_V || 12));
  const priModel = generateManufacturerMosfetSubckt(res.priDevice, state.nParallelPri);
  const { model: secModel, isMosfet: useSrMosfet } = resolveDcDcSecModel(state, res);
  const stage = buildDcDcPowerStageLines(state, res, priModel, secModel, useSrMosfet, overrides);
  const hasPriDiodeClamp = !res.isLLC && state.clampVariant === 'pri-diode-clamp';
  const hasSecRcdClamp = isSecRcdClampActive(state);
  const useKelvinPri = priModel.hasKelvinPin && state.kelvinSourcePri !== false;
  const sk1 = useKelvinPri ? 'sk1' : 'sw_a';
  const sk2 = useKelvinPri ? 'sk2' : 'GND';
  const sk3 = useKelvinPri ? 'sk3' : 'sw_b';
  const sk4 = useKelvinPri ? 'sk4' : 'GND';
  const secHasKelvin = useSrMosfet && secModel.hasKelvinPin;

  const lines: string[] = [
    '«schematic',
    directiveText(
      stage.vinX,
      stage.topY + 400,
      `; VoltCraft C++ DLL Closed-Loop Schematic -- ${state.topology.toUpperCase()} (${state.controlType.toUpperCase()} | ${state.presetName})`,
      1.25
    ),
    directiveText(
      stage.vinX,
      stage.topY + 100,
      `; Compile ${ctrlFn}.cpp first (Right-click X_CTRL -> Compile C++ DLL or: dmc -mn -WD ${ctrlFn}.cpp kernel32.lib)`,
      1.0
    ),
    ...stage.lines,

    // --- ZONE 5: SPACIOUS Ø(.DLL) CONTROLLER, CT SENSE & ISOLATED GATE DRIVERS ---
    ...qsymBv('B_ISNS', 'V=abs(I(L_LK))*0.2', -6200, -1800, false),
    wire(-6200, -1600, -6200, -1400, 'isns_ct'),
    netLabel(-6200, -1400, 'isns_ct'),
    wire(-6200, -2000, -6200, -2200, 'GND'),
    netLabel(-6200, -2200, 'GND'),

    ...qsymV('V_REF', `{VOUT_REF}`, -4600, -1800, 0),
    wire(-4600, -1600, -4600, -1400, 'ref_node'),
    netLabel(-4600, -1400, 'ref_node'),
    wire(-4600, -2000, -4600, -2200, 'GND'),
    netLabel(-4600, -2200, 'GND'),

    ...buildDllComponentBlock(
      'X_CTRL',
      ctrlFn,
      `VoltCraft ${state.controlType.toUpperCase()} Digital Controller`,
      -2600,
      -1800,
      DCDC_DLL_PINS
    ),
    // Left inputs (-400 relative to -2600 => -3000)
    wire(-3500, -1600, -3000, -1600, 'v_out'),
    netLabel(-3500, -1600, 'v_out'),
    wire(-3500, -1800, -3000, -1800, 'ref_node'),
    netLabel(-3500, -1800, 'ref_node'),
    wire(-3500, -2000, -3000, -2000, 'isns_ct'),
    netLabel(-3500, -2000, 'isns_ct'),
    // Right outputs (+400 relative to -2600 => -2200)
    wire(-2200, -1400, -1700, -1400, 'pwm_a_hi'),
    netLabel(-1700, -1400, 'pwm_a_hi'),
    wire(-2200, -1600, -1700, -1600, 'pwm_a_lo'),
    netLabel(-1700, -1600, 'pwm_a_lo'),
    wire(-2200, -1800, -1700, -1800, 'pwm_b_hi'),
    netLabel(-1700, -1800, 'pwm_b_hi'),
    wire(-2200, -2000, -1700, -2000, 'pwm_b_lo'),
    netLabel(-1700, -2000, 'pwm_b_lo'),
    wire(-2200, -2200, -1700, -2200, 'comp_node'),
    netLabel(-1700, -2200, 'comp_node'),
    ...qsymR('R_COMP_PD', '10k', -1300, -2500, 0),
    wire(-1700, -2200, -1300, -2200, 'comp_node'),
    wire(-1300, -2200, -1300, -2300, 'comp_node'),
    wire(-1300, -2700, -1300, -2900, 'GND'),
    netLabel(-1300, -2900, 'GND'),

    // Isolated gate driver buffers (1400-unit spacing, clean horizontal labels)
    ...qsymBv('B_G1', 'V=V(pwm_a_hi)', 200, -1500),
    ...qsymGateDriverOut('R_G1', '4.7', 'g1_drv', 'g1', 200, -1500),
    wire(200, -1700, 200, -1900, sk1),
    netLabel(200, -1900, sk1),

    ...qsymBv('B_G2', 'V=V(pwm_a_lo)', 200, -2600),
    ...qsymGateDriverOut('R_G2', '4.7', 'g2_drv', 'g2', 200, -2600),
    wire(200, -2800, 200, -3000, sk2),
    netLabel(200, -3000, sk2),
  ];

  if (state.topology !== 'llc-hb') {
    lines.push(
      ...qsymBv('B_G3', 'V=V(pwm_b_hi)', 1800, -1500),
      ...qsymGateDriverOut('R_G3', '4.7', 'g3_drv', 'g3', 1800, -1500),
      wire(1800, -1700, 1800, -1900, sk3),
      netLabel(1800, -1900, sk3),

      ...qsymBv('B_G4', 'V=V(pwm_b_lo)', 1800, -2600),
      ...qsymGateDriverOut('R_G4', '4.7', 'g4_drv', 'g4', 1800, -2600),
      wire(1800, -2800, 1800, -3000, sk4),
      netLabel(1800, -3000, sk4)
    );
  }

  lines.push(
    ...buildDcDcSrGateDriveQschLines(state.txType, useSrMosfet, -4100, '', secHasKelvin, res.secDevice.tech.includes('SiC') ? 15 : 10),
    ...(state.topology === 'psfb-2ph'
      ? [
          ...buildDcDcSrGateDriveQschLines(state.txType, useSrMosfet, -5600, '_2', secHasKelvin, res.secDevice.tech.includes('SiC') ? 15 : 10),
          ...qsymBv('B_G1_2', 'V=V(pwm_a_hi)', 1200, -7000),
          ...qsymGateDriverOut('R_G1_2', '4.7', 'g1_2_drv', 'g1_2', 1200, -7000),
          wire(1200, -7200, 1200, -7400, useKelvinPri ? 'sk1_2' : 'sw_a_2'),
          netLabel(1200, -7400, useKelvinPri ? 'sk1_2' : 'sw_a_2'),

          ...qsymBv('B_G2_2', 'V=V(pwm_a_lo)', 1200, -8300),
          ...qsymGateDriverOut('R_G2_2', '4.7', 'g2_2_drv', 'g2_2', 1200, -8300),
          wire(1200, -8500, 1200, -8700, useKelvinPri ? 'sk2_2' : 'GND'),
          netLabel(1200, -8700, useKelvinPri ? 'sk2_2' : 'GND'),

          ...qsymBv('B_G3_2', 'V=V(pwm_b_hi)', 3400, -7000),
          ...qsymGateDriverOut('R_G3_2', '4.7', 'g3_2_drv', 'g3_2', 3400, -7000),
          wire(3400, -7200, 3400, -7400, useKelvinPri ? 'sk3_2' : 'sw_b_2'),
          netLabel(3400, -7400, useKelvinPri ? 'sk3_2' : 'sw_b_2'),

          ...qsymBv('B_G4_2', 'V=V(pwm_b_lo)', 3400, -8300),
          ...qsymGateDriverOut('R_G4_2', '4.7', 'g4_2_drv', 'g4_2', 3400, -8300),
          wire(3400, -8500, 3400, -8700, useKelvinPri ? 'sk4_2' : 'GND'),
          netLabel(3400, -8700, useKelvinPri ? 'sk4_2' : 'GND'),
        ]
      : []),
    directiveText(5200, -1200, '.lib voltcraft_models.lib', 1),
    ...resolveDcDcClampModelLines(hasPriDiodeClamp, hasSecRcdClamp, res).map((mdl, idx) =>
      directiveText(5200, -900 + idx * 300, mdl, 0.9)
    ),
    directiveText(
      5200,
      -1500,
      `.param FSW=${fswHz} VIN=${state.Vin_nom_V} VOUT_REF=${state.Vout_V} VGS_DRV=${vgsDrv}`,
      1
    ),
    directiveText(
      5200,
      -1800,
      state.topology === 'psfb-2ph'
        ? `.ic V(v_out)={VOUT_REF*0.98} V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0 V(sw_a_2)=0 V(pri_lk_2)=0 V(pri_hot_2)=0 V(sw_b_2)=0`
        : `.ic V(v_out)={VOUT_REF*0.98} V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0`,
      1
    ),
    directiveText(5200, -2100, '.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7', 1),
    directiveText(5200, -2400, `.tran 0 ${tStop_us}u 0 ${maxStep}`, 1),
    directiveText(
      5200,
      -2700,
      `.meas TRAN Vout_avg AVG V(v_out) FROM ${tMeasStart_us}u TO ${tStop_us}u`,
      1
    ),
    directiveText(
      5200,
      -3000,
      `.meas TRAN Ipri_rms RMS I(L_LK) FROM ${tMeasStart_us}u TO ${tStop_us}u`,
      1
    ),
    ...buildDcDcPlotDirectives(state, res, true, 5200, -3300),
    directiveText(
      5200,
      -4500,
      `; Native instant-run version: ${baseName}.qsch | Netlist: ${baseName}.cir`,
      0.9
    ),
    '»',
    ''
  );

  return toCrlf(lines.join('\n'));
}

function buildAcDcPowerStageLines(
  state: AcDcDesignState,
  res: AcDcResults,
  swModel: ReturnType<typeof generateManufacturerMosfetSubckt>,
  boostDiode: ReturnType<typeof generatePfcBoostDiodeSubckt>,
  lfSyncModel?: ReturnType<typeof generatePfcLfSyncMosfetSubckt>,
  overrides?: QspiceDesignOverrides,
  dedicatedLowSideKelvin = true
): { lines: string[]; lastCdcX: number; rloadX: number; topY: number } {
  const passives = resolveEffectiveAcDcPassives(
    state,
    res,
    overrides?.inductorConfigs,
    overrides?.capacitorConfigs
  );
  const Rload = (state.Vdc_bus_V * state.Vdc_bus_V) / Math.max(10, state.Pout_W);
  const lpfcRser = `${Math.max(1, passives.Lpfc_esr_mOhm).toFixed(1)}m`;
  const ldmRser = `${Math.max(1, passives.Ldm_esr_mOhm).toFixed(1)}m`;
  const prechargeR_Ohm = state.prechargeR_Ohm ?? 22;
  const isTotemPole = state.topology === '1ph-totem-pfc' || state.topology === '2ph-interleaved-totem';
  const isDualBoost = state.topology === 'dual-boost-bridgeless';
  const swHasKelvin = swModel.hasKelvinPin;
  const lfHasKelvin = lfSyncModel ? lfSyncModel.hasKelvinPin : swModel.hasKelvinPin;
  const lowSideSk1 = dedicatedLowSideKelvin ? 'sk_pfc1' : 'GND';
  const lowSideSk2 = dedicatedLowSideKelvin ? 'sk_pfc2' : 'GND';

  const lines: string[] = [
    // --- ZONE 1: AC MAINS & FULL EMI FILTER (L_DM, C_X, L_CM, C_Y1, C_Y2, R_PRE) ---
    ...qsymV(
      'V_AC',
      `SIN(0 ${(state.Vac_rms_V * Math.SQRT2).toFixed(2)} ${state.f_line_Hz})`,
      -6000,
      800,
      0,
      true
    ),
    ...qsymL('L_DM', `${passives.Ldm_uH.toFixed(1)}u`, -4800, 1200, 2, false, `Rser=${ldmRser}`),
    ...qsymC('C_X', `${passives.Cx_uF.toFixed(2)}u`, -3800, 800, 0),
    ...qsymL('L_CM', `${passives.Lcm_mH.toFixed(2)}m`, -3200, 1200, 2, false, 'Rser=6m'),
    ...qsymC('C_Y1', `${passives.Cy_nF.toFixed(1)}n`, -2600, 1600, 0),
    ...qsymC('C_Y2', `${passives.Cy_nF.toFixed(1)}n`, -2600, 0, 0),
    ...qsymR('R_PRE', `${prechargeR_Ohm}`, -2000, 1200, 2),

    wire(-6000, 1000, -6000, 1200, 'ac_in'),
    wire(-6000, 1200, -5000, 1200, 'ac_in'),
    netLabel(-5500, 1200, 'ac_in'),
    wire(-4600, 1200, -3800, 1200, 'ac_dm'),
    netLabel(-4200, 1200, 'ac_dm'),
    wire(-3800, 1200, -3800, 1000, 'ac_dm'),
    wire(-3800, 1200, -3400, 1200, 'ac_dm'),
    wire(-3000, 1200, -2600, 1200, 'ac_cm'),
    wire(-2600, 1200, -2600, 1000, 'ac_cm'),
    netLabel(-2600, 1000, 'ac_cm'),
    wire(-2600, 1200, -2600, 1400, 'ac_cm'),
    wire(-2600, 1800, -2600, 2000, 'GND'),
    netLabel(-2600, 2000, 'GND'),
    wire(-2600, 1200, -2200, 1200, 'ac_cm'),
    wire(-1800, 1200, -1400, 1200, 'ac_bus'),
    netLabel(-1400, 1200, 'ac_bus'),

    wire(-6000, 600, -6000, 400, 'ac_n'),
    wire(-6000, 400, -3800, 400, 'ac_n'),
    wire(-3800, 600, -3800, 400, 'ac_n'),
    wire(-3800, 400, -2600, 400, 'ac_n'),
    wire(-2600, 400, -2600, 200, 'ac_n'),
    wire(-2600, -200, -2600, -300, 'GND'),
    netLabel(-2600, -300, 'GND'),
    netLabel(-5000, 400, 'ac_n'),
  ];

  let topY = 2600;

  if (isTotemPole) {
    // --- ZONE 2 & 3A: BRIDGELESS TOTEM-POLE PFC (LF SYNC LEG + FAST HF HALF-BRIDGE LEGS) ---
    const lfSub = lfSyncModel?.subcktName ?? swModel.subcktName;
    lines.push(
      wire(-2600, 400, -500, 400, 'ac_n'),
      ...qsymNmosSubckt('Q_LF_HI', lfSub, -600, 1500, lfHasKelvin),
      ...qsymNmosSubckt('Q_LF_LO', lfSub, -600, 300, lfHasKelvin),
      wire(-800, 1500, -1000, 1500, 'glf_hi'),
      netLabel(-1000, 1500, 'glf_hi'),
      wire(-800, 300, -1000, 300, 'glf_lo'),
      netLabel(-1000, 300, 'glf_lo'),
      ...(lfHasKelvin
        ? [
            wire(-700, 1300, -1000, 1300, 'sk_lf_hi'),
            netLabel(-1000, 1300, 'sk_lf_hi'),
            wire(-700, 100, -1000, 100, 'sk_lf_lo'),
            netLabel(-1000, 100, 'sk_lf_lo'),
          ]
        : []),
      wire(-500, 1700, -500, 1900, 'v_dc'),
      netLabel(-500, 1900, 'v_dc'),
      wire(-500, 1300, -500, 500, 'ac_n'),
      wire(-500, 100, -500, 0, 'GND'),
      wire(-500, 0, 5200, 0, 'GND'),
      netLabel(400, 0, 'GND'),

      // Phase 1 Totem-Pole HF Leg (Q_PFC1_HS + Q_PFC1)
      netLabel(600, 1700, 'ac_bus'),
      wire(600, 1700, 800, 1700, 'ac_bus'),
      ...qsymL('L_PFC1', `${passives.Lpfc_uH.toFixed(1)}u`, 1000, 1700, 2, false, `Rser=${lpfcRser}`),
      ...qsymNmosSubckt('Q_PFC1_HS', swModel.subcktName, 1700, 2200, swHasKelvin),
      ...qsymNmosSubckt('Q_PFC1', swModel.subcktName, 1700, 800, swHasKelvin),
      wire(1200, 1700, 1800, 1700, 'sw1'),
      wire(1800, 2000, 1800, 1000, 'sw1'),
      netLabel(1500, 1700, 'sw1'),
      wire(1500, 2200, 1300, 2200, 'gpfc1_hs'),
      netLabel(1300, 2200, 'gpfc1_hs'),
      wire(1500, 800, 1300, 800, 'gpfc1'),
      netLabel(1300, 800, 'gpfc1'),
      ...(swHasKelvin
        ? [
            wire(1600, 2000, 1300, 2000, 'sk_pfc1_hs'),
            netLabel(1300, 2000, 'sk_pfc1_hs'),
            wire(1600, 600, 1300, 600, lowSideSk1),
            netLabel(1300, 600, lowSideSk1),
          ]
        : []),
      wire(1800, 600, 1800, 0, 'GND'),
      wire(1800, 2400, 1800, 2600, 'v_dc'),
      wire(1800, 2600, 5200, 2600, 'v_dc'),
      wire(5200, 2600, 5200, 1700, 'v_dc')
    );

    if (res.nPhases === 2) {
      lines.push(
        netLabel(2600, 1700, 'ac_bus'),
        wire(2600, 1700, 2900, 1700, 'ac_bus'),
        ...qsymL('L_PFC2', `${passives.Lpfc_uH.toFixed(1)}u`, 3100, 1700, 2, false, `Rser=${lpfcRser}`),
        ...qsymNmosSubckt('Q_PFC2_HS', swModel.subcktName, 3700, 2200, swHasKelvin),
        ...qsymNmosSubckt('Q_PFC2', swModel.subcktName, 3700, 800, swHasKelvin),
        wire(3300, 1700, 3800, 1700, 'sw2'),
        wire(3800, 2000, 3800, 1000, 'sw2'),
        netLabel(3800, 1500, 'sw2'),
        wire(3500, 2200, 3300, 2200, 'gpfc2_hs'),
        netLabel(3300, 2200, 'gpfc2_hs'),
        wire(3500, 800, 3300, 800, 'gpfc2'),
        netLabel(3300, 800, 'gpfc2'),
        ...(swHasKelvin
          ? [
              wire(3600, 2000, 3300, 2000, 'sk_pfc2_hs'),
              netLabel(3300, 2000, 'sk_pfc2_hs'),
              wire(3600, 600, 3300, 600, lowSideSk2),
              netLabel(3300, 600, lowSideSk2),
            ]
          : []),
        wire(3800, 600, 3800, 0, 'GND'),
        wire(3800, 2400, 3800, 2600, 'v_dc')
      );
    }
    topY = 3000;
  } else if (isDualBoost) {
    // --- ZONE 2 & 3B: DUAL-BOOST SEMI-BRIDGELESS PFC (2 RETURN DIODES + 2 INDEPENDENT BOOST LEGS) ---
    lines.push(
      wire(-2600, 400, 0, 400, 'ac_n'),
      wire(-1400, 1200, -1000, 1200, 'ac_bus'),
      wire(-1000, 1200, -1000, 500, 'ac_bus'),
      ...qsymDiodeSubckt('D_R1', 'GBJ2510_DIODE', -1000, 300, 0),
      ...qsymDiodeSubckt('D_R2', 'GBJ2510_DIODE', 0, 300, 0),
      wire(0, 500, 0, 400, 'ac_n'),
      wire(-1000, 100, -1000, 0, 'GND'),
      wire(0, 100, 0, 0, 'GND'),
      wire(-1000, 0, 5200, 0, 'GND'),
      netLabel(-500, 0, 'GND'),

      // Positive/Line-A Boost Leg fed from ac_bus
      wire(-1000, 1200, -1000, 1700, 'ac_bus'),
      wire(-1000, 1700, 800, 1700, 'ac_bus'),
      ...qsymL('L_PFC1', `${passives.Lpfc_uH.toFixed(1)}u`, 1000, 1700, 2, false, `Rser=${lpfcRser}`),
      ...qsymNmosSubckt('Q_PFC1', swModel.subcktName, 1700, 800, swHasKelvin),
      ...qsymDiodeSubckt('D_B1', boostDiode.subcktName, 2700, 1700, 6),
      wire(1200, 1700, 1800, 1700, 'sw1'),
      wire(1800, 1700, 1800, 1000, 'sw1'),
      wire(1800, 1700, 2500, 1700, 'sw1'),
      netLabel(2200, 1700, 'sw1'),
      wire(1800, 600, 1800, 0, 'GND'),
      wire(1500, 800, 1300, 800, 'gpfc1'),
      netLabel(1300, 800, 'gpfc1'),
      ...(swHasKelvin
        ? [
            wire(1600, 600, 1300, 600, lowSideSk1),
            netLabel(1300, 600, lowSideSk1),
          ]
        : []),
      wire(2900, 1700, 5200, 1700, 'v_dc'),

      // Negative/Line-B Boost Leg fed from ac_n
      netLabel(2600, 2300, 'ac_n'),
      wire(2600, 2300, 2900, 2300, 'ac_n'),
      ...qsymL('L_PFC2', `${passives.Lpfc_uH.toFixed(1)}u`, 3100, 2300, 2, false, `Rser=${lpfcRser}`),
      ...qsymNmosSubckt('Q_PFC2', swModel.subcktName, 3700, 800, swHasKelvin),
      ...qsymDiodeSubckt('D_B2', boostDiode.subcktName, 4500, 2300, 6),
      wire(3300, 2300, 3800, 2300, 'sw2'),
      wire(3800, 2300, 3800, 1000, 'sw2'),
      wire(3800, 2300, 4300, 2300, 'sw2'),
      netLabel(4100, 2300, 'sw2'),
      wire(3800, 600, 3800, 0, 'GND'),
      wire(3500, 800, 3300, 800, 'gpfc2'),
      netLabel(3300, 800, 'gpfc2'),
      ...(swHasKelvin
        ? [
            wire(3600, 600, 3300, 600, lowSideSk2),
            netLabel(3300, 600, lowSideSk2),
          ]
        : []),
      wire(4700, 2300, 5200, 2300, 'v_dc'),
      wire(5200, 2300, 5200, 1700, 'v_dc')
    );
    topY = 2700;
  } else {
    // --- ZONE 2 & 3C: FULL-WAVE DIODE BRIDGE + 1-PHASE / 2-PHASE INTERLEAVED BOOST ---
    lines.push(
      wire(-2600, 400, 0, 400, 'ac_n'),
      wire(-1400, 1200, -1200, 1200, 'ac_bus'),
      ...qsymDiodeSubckt('D_R1', 'GBJ2510_DIODE', -1200, 1500, 0),
      ...qsymDiodeSubckt('D_R2', 'GBJ2510_DIODE', -1200, 300, 0),
      ...qsymDiodeSubckt('D_R3', 'GBJ2510_DIODE', 0, 1500, 0),
      ...qsymDiodeSubckt('D_R4', 'GBJ2510_DIODE', 0, 300, 0),
      wire(-1200, 1700, 0, 1700, 'v_rect'),
      wire(0, 1700, 1100, 1700, 'v_rect'),
      wire(-1200, 1300, -1200, 500, 'ac_bus'),
      wire(0, 1300, 0, 500, 'ac_n'),
      wire(-1200, 100, -1200, 0, 'GND'),
      wire(0, 100, 0, 0, 'GND'),
      wire(-1200, 0, 5200, 0, 'GND'),
      netLabel(-600, 0, 'GND'),
      netLabel(800, 1700, 'v_rect'),

      ...qsymL('L_PFC1', `${passives.Lpfc_uH.toFixed(1)}u`, 1300, 1700, 2, false, `Rser=${lpfcRser}`),
      ...qsymNmosSubckt('Q_PFC1', swModel.subcktName, 1700, 800, swHasKelvin),
      ...qsymDiodeSubckt('D_B1', boostDiode.subcktName, 2700, 1700, 6),
      wire(1500, 1700, 1800, 1700, 'sw1'),
      wire(1800, 1700, 1800, 1000, 'sw1'),
      wire(1800, 1700, 2500, 1700, 'sw1'),
      netLabel(2200, 1700, 'sw1'),
      wire(1800, 600, 1800, 0, 'GND'),
      wire(1500, 800, 1300, 800, 'gpfc1'),
      netLabel(1300, 800, 'gpfc1'),
      ...(swHasKelvin
        ? [
            wire(1600, 600, 1300, 600, lowSideSk1),
            netLabel(1300, 600, lowSideSk1),
          ]
        : []),
      wire(2900, 1700, 5200, 1700, 'v_dc')
    );

    if (res.nPhases === 2) {
      lines.push(
        netLabel(2600, 2300, 'v_rect'),
        wire(2600, 2300, 2900, 2300, 'v_rect'),
        ...qsymL('L_PFC2', `${passives.Lpfc_uH.toFixed(1)}u`, 3100, 2300, 2, false, `Rser=${lpfcRser}`),
        ...qsymNmosSubckt('Q_PFC2', swModel.subcktName, 3700, 800, swHasKelvin),
        ...qsymDiodeSubckt('D_B2', boostDiode.subcktName, 4500, 2300, 6),
        wire(3300, 2300, 3800, 2300, 'sw2'),
        wire(3800, 2300, 3800, 1000, 'sw2'),
        wire(3800, 2300, 4300, 2300, 'sw2'),
        netLabel(4100, 2300, 'sw2'),
        wire(3800, 600, 3800, 0, 'GND'),
        wire(3500, 800, 3300, 800, 'gpfc2'),
        netLabel(3300, 800, 'gpfc2'),
        ...(swHasKelvin
          ? [
              wire(3600, 600, 3300, 600, lowSideSk2),
              netLabel(3300, 600, lowSideSk2),
            ]
          : []),
        wire(4700, 2300, 5200, 2300, 'v_dc'),
        wire(5200, 2300, 5200, 1700, 'v_dc')
      );
    }
  }

  // --- ZONE 4: HYBRID DC-LINK CAPACITOR BANK & LOAD (x=5200.., 1700-unit pitch) ---
  const capPitch = 1700;
  let prevCdcX = 5200;
  passives.cdcUnits.forEach((u, idx) => {
    const cx = 5200 + idx * capPitch;
    lines.push(
      ...qsymC(u.refDes, `${u.cap_uF}u`, cx, 800, 0, `Rser=${u.esr_mOhm}m Lser=${u.esl_nH}n`),
      wire(cx, 1700, cx, 1000, 'v_dc'),
      wire(cx, 600, cx, 0, 'GND')
    );
    if (idx > 0) {
      lines.push(wire(prevCdcX, 1700, cx, 1700, 'v_dc'), wire(prevCdcX, 0, cx, 0, 'GND'));
    }
    prevCdcX = cx;
  });
  const acdcRloadX = prevCdcX + capPitch;
  lines.push(
    ...qsymR('R_LOAD', `${Rload.toFixed(2)}`, acdcRloadX, 800, 0),
    wire(prevCdcX, 1700, acdcRloadX, 1700, 'v_dc'),
    wire(acdcRloadX, 1700, acdcRloadX, 1000, 'v_dc'),
    wire(acdcRloadX, 600, acdcRloadX, 0, 'GND'),
    wire(prevCdcX, 0, acdcRloadX, 0, 'GND'),
    netLabel(prevCdcX + 700, 1700, 'v_dc')
  );

  return { lines, lastCdcX: prevCdcX, rloadX: acdcRloadX, topY };
}

/**
 * Primary AC-DC PFC Schematic: 100% Native SPICE (immediately runnable on F5 in QSPICE).
 */
function resolveAcDcSimStopMs(f_line_Hz: number, simStopTime_ms?: number, defaultCycles = 2): {
  tStop_ms: number;
  tMeasStart_ms: number;
} {
  const tStop_ms =
    typeof simStopTime_ms === 'number' && Number.isFinite(simStopTime_ms) && simStopTime_ms > 0
      ? Number(Math.max(1, simStopTime_ms).toFixed(2))
      : Number(((defaultCycles / Math.max(45, f_line_Hz)) * 1e3).toFixed(1));
  const tMeasStart_ms = Number((tStop_ms * 0.5).toFixed(2));
  return { tStop_ms, tMeasStart_ms };
}

function buildAcDcQsch(
  baseName: string,
  ctrlFn: string,
  state: AcDcDesignState,
  res: AcDcResults,
  simStopTime_ms?: number,
  overrides?: QspiceDesignOverrides
): string {
  const fswHz = state.fsw_kHz * 1e3;
  const vacPk = state.Vac_rms_V * Math.SQRT2;
  const inomPk = (state.Pout_W / Math.max(80, state.Vac_rms_V * 0.96)) * Math.SQRT2 / Math.max(1, res.nPhases);
  const { tStop_ms, tMeasStart_ms } = resolveAcDcSimStopMs(state.f_line_Hz, simStopTime_ms, 2);
  const swModel = generateManufacturerMosfetSubckt(res.sw, 1);
  const boostDiode = generatePfcBoostDiodeSubckt(state.Vdc_bus_V);
  const isTotemPole = state.topology === '1ph-totem-pfc' || state.topology === '2ph-interleaved-totem';
  const lfSyncModel = isTotemPole ? generatePfcLfSyncMosfetSubckt(state.Vdc_bus_V) : undefined;
  const stage = buildAcDcPowerStageLines(state, res, swModel, boostDiode, lfSyncModel, overrides);
  const mpcGainScale =
    state.controlType === 'mpc' ? 1 / (1 + (state.mpcL_mismatch_pct || 0) / 100) : 1;
  const kpV = Math.max(0.0005, res.Kp_v).toFixed(5);
  const kpI = Math.max(0.002, res.Kp_i * mpcGainScale).toFixed(4);

  const lines: string[] = [
    '«schematic',
    directiveText(
      -6000,
      stage.topY + 400,
      `; VoltCraft Power Electronics Studio -- QSPICE AC-DC PFC (${state.topology} | ${state.controlType.toUpperCase()} | ${state.presetName})`,
      1.25
    ),
    directiveText(
      -6000,
      stage.topY + 100,
      isTotemPole && lfSyncModel
        ? `; HF Switch: ${swModel.manufacturer} ${res.sw.id} (.SUBCKT ${swModel.subcktName}) | LF Return: ${lfSyncModel.manufacturer} ${lfSyncModel.mpn} (.SUBCKT ${lfSyncModel.subcktName})`
        : `; Switch: ${swModel.manufacturer} ${res.sw.id} (.SUBCKT ${swModel.subcktName}) | Diode: ${boostDiode.manufacturer} ${boostDiode.mpn}`,
      1.0
    ),
    ...stage.lines,
  ];

  // For bridgeless topologies (totem-pole & dual-boost), synthesize the |Vac| sense net v_rect
  if (isTotemPole || state.topology === 'dual-boost-bridgeless') {
    lines.push(
      ...qsymBv('B_VRECT_SNS', 'V=abs(V(ac_bus)-V(ac_n))', -10600, -1400, false),
      wire(-10600, -1200, -10600, -1000, 'v_rect'),
      netLabel(-10600, -1000, 'v_rect'),
      wire(-10600, -1600, -10600, -1800, 'GND'),
      netLabel(-10600, -1800, 'GND')
    );
  }

  const iLFeedback =
    state.topology === 'dual-boost-bridgeless'
      ? '(I(L_PFC1)-I(L_PFC2))'
      : 'I(L_PFC1)';
  const dutyFeedFwd = isTotemPole
    ? `V=limit(if(V(ac_bus)>=V(ac_n),1-abs(V(v_rect))/max(80,V(v_dc)),abs(V(v_rect))/max(80,V(v_dc)))+${kpI}*(V(i_ref)-${iLFeedback}),0.03,0.97)`
    : `V=limit(1-abs(V(v_rect))/max(80,V(v_dc))+${kpI}*(V(i_ref)-${iLFeedback}),0.04,0.92)`;

  const swHasKelvin = swModel.hasKelvinPin;
  const lfHasKelvin = lfSyncModel ? lfSyncModel.hasKelvinPin : swModel.hasKelvinPin;
  const skPfc1 = swHasKelvin ? 'sk_pfc1' : 'GND';
  const skPfc1Hs = swHasKelvin ? 'sk_pfc1_hs' : 'sw1';
  const skPfc2 = swHasKelvin ? 'sk_pfc2' : 'GND';
  const skPfc2Hs = swHasKelvin ? 'sk_pfc2_hs' : 'sw2';
  const skLfHi = lfHasKelvin ? 'sk_lf_hi' : 'ac_n';
  const skLfLo = lfHasKelvin ? 'sk_lf_lo' : 'GND';

  lines.push(
    // --- ZONE 5: DESIGNED PFC OUTER/INNER LOOP & GATE DRIVERS (WIDE-SPACED, ZERO OVERLAP) ---
    ...qsymBv(
      'B_IREF',
      `V=V(v_rect)*limit(${kpV}*(VDC_REF-V(v_dc))+INOM_PK/max(80,VAC_PK),0.001,0.50)`,
      -7600,
      -1400,
      true
    ),
    wire(-7600, -1200, -7600, -1000, 'i_ref'),
    netLabel(-7600, -1000, 'i_ref'),
    wire(-7600, -1600, -7600, -1800, 'GND'),
    netLabel(-7600, -1800, 'GND'),

    ...qsymBv('B_DUTY', dutyFeedFwd, -2800, -1400, true),
    wire(-2800, -1200, -2800, -1000, 'd_cmd'),
    netLabel(-2800, -1000, 'd_cmd'),
    wire(-2800, -1600, -2800, -1800, 'GND'),
    netLabel(-2800, -1800, 'GND'),

    ...qsymV('V_SAW1', 'PULSE(0 1 0 {0.98*TSW} {0.02*TSW} 1n {TSW})', 2200, -1400, 0, false),
    wire(2200, -1200, 2200, -1000, 'saw1'),
    netLabel(2200, -1000, 'saw1'),
    wire(2200, -1600, 2200, -1800, 'GND'),
    netLabel(2200, -1800, 'GND'),

    ...qsymBv('B_PWM1', 'V=12*0.5*(1+tanh(45*(V(d_cmd)-V(saw1))))', 5800, -1400, false),
    wire(5800, -1200, 5800, -1000, 'gpfc1'),
    netLabel(5800, -1000, 'gpfc1'),
    wire(5800, -1600, 5800, -1800, skPfc1),
    netLabel(5800, -1800, skPfc1)
  );

  if (isTotemPole) {
    lines.push(
      ...qsymBv('B_PWM1_HS', 'V=12-V(gpfc1)', 6800, -2800, false),
      wire(6800, -2600, 6800, -2400, 'gpfc1_hs'),
      netLabel(6800, -2400, 'gpfc1_hs'),
      wire(6800, -3000, 6800, -3200, skPfc1Hs),
      netLabel(6800, -3200, skPfc1Hs),

      ...qsymBv('B_LF_HI', 'V=12*0.5*(1+tanh(45*(V(ac_n)-V(ac_bus))))', -10600, -2800, false),
      wire(-10600, -2600, -10600, -2400, 'glf_hi'),
      netLabel(-10600, -2400, 'glf_hi'),
      wire(-10600, -3000, -10600, -3200, skLfHi),
      netLabel(-10600, -3200, skLfHi),

      ...qsymBv('B_LF_LO', 'V=12*0.5*(1+tanh(45*(V(ac_bus)-V(ac_n))))', -5600, -2800, false),
      wire(-5600, -2600, -5600, -2400, 'glf_lo'),
      netLabel(-5600, -2400, 'glf_lo'),
      wire(-5600, -3000, -5600, -3200, skLfLo),
      netLabel(-5600, -3200, skLfLo)
    );
  }

  if (res.nPhases === 2 || state.topology === 'dual-boost-bridgeless') {
    lines.push(
      ...qsymV('V_SAW2', 'PULSE(0 1 {0.5*TSW} {0.98*TSW} {0.02*TSW} 1n {TSW})', 1600, -2800, 0, false),
      wire(1600, -2600, 1600, -2400, 'saw2'),
      netLabel(1600, -2400, 'saw2'),
      wire(1600, -3000, 1600, -3200, 'GND'),
      netLabel(1600, -3200, 'GND'),

      ...qsymBv('B_PWM2', 'V=12*0.5*(1+tanh(45*(V(d_cmd)-V(saw2))))', 9400, -1400, false),
      wire(9400, -1200, 9400, -1000, 'gpfc2'),
      netLabel(9400, -1000, 'gpfc2'),
      wire(9400, -1600, 9400, -1800, skPfc2),
      netLabel(9400, -1800, skPfc2)
    );
    if (isTotemPole) {
      lines.push(
        ...qsymBv('B_PWM2_HS', 'V=12-V(gpfc2)', 9400, -2800, false),
        wire(9400, -2600, 9400, -2400, 'gpfc2_hs'),
        netLabel(9400, -2400, 'gpfc2_hs'),
        wire(9400, -3000, 9400, -3200, skPfc2Hs),
        netLabel(9400, -3200, skPfc2Hs)
      );
    }
  }

  lines.push(
    directiveText(11800, -1100, '.lib voltcraft_models.lib', 1),
    directiveText(
      11800,
      -1400,
      `.param FSW=${fswHz} TSW={1/FSW} VAC_PK=${vacPk.toFixed(2)} INOM_PK=${inomPk.toFixed(2)} FLINE=${state.f_line_Hz} VDC_REF=${state.Vdc_bus_V} KP_V=${res.Kp_v.toFixed(5)} KI_V=${res.Ki_v.toFixed(2)} KP_I=${res.Kp_i.toFixed(4)}`,
      1
    ),
    directiveText(11800, -1700, `.ic V(v_dc)=${state.Vdc_bus_V.toFixed(1)}`, 1),
    directiveText(11800, -2000, '.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7', 1),
    directiveText(11800, -2300, `.tran 0 ${tStop_ms}m 0 250n`, 1),
    directiveText(11800, -2600, `.meas TRAN Vdc_avg AVG V(v_dc) FROM ${tMeasStart_ms}m TO ${tStop_ms}m`, 1),
    ...buildAcDcPlotDirectives(state, res, false, 11800, -2900),
    directiveText(
      11800,
      -4100,
      `; C++ DLL closed-loop variant: ${baseName}_cblock.qsch (${ctrlFn}.cpp) | Pre-sim: ${baseName}.qraw`,
      0.9
    ),
    '»',
    ''
  );

  return toCrlf(lines.join('\n'));
}

function buildAcDcCblockQsch(
  baseName: string,
  ctrlFn: string,
  state: AcDcDesignState,
  res: AcDcResults,
  simStopTime_ms?: number,
  overrides?: QspiceDesignOverrides
): string {
  const fswHz = state.fsw_kHz * 1e3;
  const { tStop_ms, tMeasStart_ms } = resolveAcDcSimStopMs(state.f_line_Hz, simStopTime_ms, 2);
  const swModel = generateManufacturerMosfetSubckt(res.sw, 1);
  const boostDiode = generatePfcBoostDiodeSubckt(state.Vdc_bus_V);
  const isTotemPole = state.topology === '1ph-totem-pfc' || state.topology === '2ph-interleaved-totem';
  const lfSyncModel = isTotemPole ? generatePfcLfSyncMosfetSubckt(state.Vdc_bus_V) : undefined;
  const stage = buildAcDcPowerStageLines(state, res, swModel, boostDiode, lfSyncModel, overrides, false);
  const swHasKelvin = swModel.hasKelvinPin;
  const lfHasKelvin = lfSyncModel ? lfSyncModel.hasKelvinPin : swModel.hasKelvinPin;
  const skPfc1Hs = swHasKelvin ? 'sk_pfc1_hs' : 'sw1';
  const skPfc2Hs = swHasKelvin ? 'sk_pfc2_hs' : 'sw2';
  const skLfHi = lfHasKelvin ? 'sk_lf_hi' : 'ac_n';
  const skLfLo = lfHasKelvin ? 'sk_lf_lo' : 'GND';

  const lines: string[] = [
    '«schematic',
    directiveText(
      -6000,
      stage.topY + 400,
      `; VoltCraft C++ DLL Closed-Loop PFC -- ${state.topology} (${state.controlType.toUpperCase()} | ${state.presetName})`,
      1.25
    ),
    directiveText(
      -6000,
      stage.topY + 100,
      `; Compile ${ctrlFn}.cpp first (Right-click X_PFC_CTRL -> Compile C++ DLL or: dmc -mn -WD ${ctrlFn}.cpp kernel32.lib)`,
      1.0
    ),
    ...stage.lines,

    ...(isTotemPole || state.topology === 'dual-boost-bridgeless'
      ? [
          ...qsymBv('B_VRECT_SNS', 'V=abs(V(ac_bus)-V(ac_n))', -7200, -1800, false),
          wire(-7200, -1600, -7200, -1400, 'v_rect'),
          netLabel(-7200, -1400, 'v_rect'),
          wire(-7200, -2000, -7200, -2200, 'GND'),
          netLabel(-7200, -2200, 'GND'),
        ]
      : []),

    ...qsymBv('B_ISNS_PFC', 'V=I(L_PFC1)', -5200, -1800, false),
    wire(-5200, -1600, -5200, -1400, 'il_sns'),
    netLabel(-5200, -1400, 'il_sns'),
    wire(-5200, -2000, -5200, -2200, 'GND'),
    netLabel(-5200, -2200, 'GND'),

    ...buildDllComponentBlock(
      'X_PFC_CTRL',
      ctrlFn,
      `VoltCraft ${state.topology} ${state.controlType.toUpperCase()} PFC Controller`,
      -2600,
      -1600,
      ACDC_DLL_PINS
    ),
    wire(-3500, -1400, -3000, -1400, 'v_rect'),
    netLabel(-3500, -1400, 'v_rect'),
    wire(-3500, -1600, -3000, -1600, 'v_dc'),
    netLabel(-3500, -1600, 'v_dc'),
    wire(-3500, -1800, -3000, -1800, 'il_sns'),
    netLabel(-3500, -1800, 'il_sns'),
    wire(-2200, -1500, -1600, -1500, 'gpfc1'),
    netLabel(-1600, -1500, 'gpfc1'),
    wire(-2200, -1700, -1600, -1700, 'gpfc2'),
    netLabel(-1600, -1700, 'gpfc2'),
  ];

  if (isTotemPole) {
    lines.push(
      ...qsymBv('B_PWM1_HS', 'V=12-V(gpfc1)', -400, -1400, false),
      wire(-400, -1200, -400, -1000, 'gpfc1_hs'),
      netLabel(-400, -1000, 'gpfc1_hs'),
      wire(-400, -1600, -400, -1800, skPfc1Hs),
      netLabel(-400, -1800, skPfc1Hs),

      ...qsymBv('B_LF_HI', 'V=12*0.5*(1+tanh(45*(V(ac_n)-V(ac_bus))))', -9200, -3000, false),
      wire(-9200, -2800, -9200, -2600, 'glf_hi'),
      netLabel(-9200, -2600, 'glf_hi'),
      wire(-9200, -3200, -9200, -3400, skLfHi),
      netLabel(-9200, -3400, skLfHi),

      ...qsymBv('B_LF_LO', 'V=12*0.5*(1+tanh(45*(V(ac_bus)-V(ac_n))))', -4200, -3000, false),
      wire(-4200, -2800, -4200, -2600, 'glf_lo'),
      netLabel(-4200, -2600, 'glf_lo'),
      wire(-4200, -3200, -4200, -3400, skLfLo),
      netLabel(-4200, -3400, skLfLo)
    );
    if (res.nPhases === 2) {
      lines.push(
        ...qsymBv('B_PWM2_HS', 'V=12-V(gpfc2)', -400, -2700, false),
        wire(-400, -2500, -400, -2300, 'gpfc2_hs'),
        netLabel(-400, -2300, 'gpfc2_hs'),
        wire(-400, -2900, -400, -3100, skPfc2Hs),
        netLabel(-400, -3100, skPfc2Hs)
      );
    }
  }

  lines.push(
    directiveText(1200, -1100, '.lib voltcraft_models.lib', 1),
    directiveText(
      1200,
      -1400,
      `.param FSW=${fswHz} VAC_PK=${(state.Vac_rms_V * Math.SQRT2).toFixed(2)} FLINE=${state.f_line_Hz} VDC_REF=${state.Vdc_bus_V}`,
      1
    ),
    directiveText(1200, -1700, `.ic V(v_dc)=${state.Vdc_bus_V.toFixed(1)}`, 1),
    directiveText(1200, -2000, '.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7', 1),
    directiveText(1200, -2300, `.tran 0 ${tStop_ms}m 0 250n`, 1),
    directiveText(1200, -2600, `.meas TRAN Vdc_avg AVG V(v_dc) FROM ${tMeasStart_ms}m TO ${tStop_ms}m`, 1),
    ...buildAcDcPlotDirectives(state, res, true, 1200, -2900),
    directiveText(
      1200,
      -4100,
      `; Native instant-run version: ${baseName}.qsch | Netlist: ${baseName}.cir`,
      0.9
    ),
    '»',
    ''
  );

  return toCrlf(lines.join('\n'));
}

// ============================================================================
// 5. QSPICE64 BINARY WAVEFORM (.qraw) GENERATOR (Flags: real + <f8 IEEE-754)
//    Verified against QSPICE64 qux_export_source.qraw fixture:
//      - Header uses LF (`\n`), `Flags: real`, `0\tTime\ttime`, `Command: QSPICE64...`
//      - Payload after `Binary:\n` is little-endian IEEE-754 Float64 (`<f8`)
// ============================================================================

function buildQspiceBinaryQraw(
  title: string,
  variables: { name: string; type: string }[],
  rows: number[][]
): { qrawBytes: Uint8Array; qrawSummary: string } {
  const nVars = variables.length;
  const nPts = rows.length;
  const tMax = nPts > 0 ? rows[nPts - 1][0] : 0;

  const headerLines = [
    `Title: * ${toQspiceLatin1Text(title)}`,
    `Date: ${new Date().toUTCString()}`,
    `Plotname: Transient Analysis`,
    `Flags: real`,
    `Abscissa:     0.000000000000000e+00     ${tMax.toExponential(15)}                     `,
    `No. Variables: ${nVars}`,
    `No. Points: ${nPts}`,
    `Command: QSPICE64, Build Apr 18 2026 11:48:13`,
    `Variables:`,
    ...variables.map((v, idx) => `\t${idx}\t${v.name}\t${v.type}`),
    `Binary:`,
  ];
  const headerStr = headerLines.join('\n') + '\n';
  const headerBytes = encodeLatin1(headerStr);

  const payloadByteLen = nPts * nVars * 8;
  const out = new Uint8Array(headerBytes.length + payloadByteLen);
  out.set(headerBytes, 0);

  const view = new DataView(out.buffer, headerBytes.length, payloadByteLen);
  let offset = 0;
  for (let i = 0; i < nPts; i++) {
    const row = rows[i];
    for (let j = 0; j < nVars; j++) {
      view.setFloat64(offset, Number.isFinite(row[j]) ? row[j] : 0, true);
      offset += 8;
    }
  }

  return { qrawBytes: out, qrawSummary: headerStr };
}

function buildDcDcQraw(
  state: DcDcDesignState,
  res: DcDcResults,
  simStopTime_us?: number
): {
  qrawBytes: Uint8Array;
  qrawSummary: string;
} {
  const totalTimeUs =
    typeof simStopTime_us === 'number' && Number.isFinite(simStopTime_us) && simStopTime_us > 0
      ? Math.max(50, Math.round(simStopTime_us))
      : 900;
  const sim = runTransientLoadStep(state, res, {
    scenario: 'load-step',
    initialLoad_pct: 25,
    finalLoad_pct: 90,
    stepTime_us: Math.round(totalTimeUs * 0.17),
    totalTime_us: totalTimeUs,
    slewRate_A_us: 8,
  });

  const rows = sim.points.map((p) => [
    p.t_us * 1e-6,
    p.v_out_V,
    p.v_ref_V,
    p.i_lo_A,
    p.i_load_A,
    0.5 + 4.0 * p.duty_u,
  ]);

  return buildQspiceBinaryQraw(
    `VoltCraft ${state.topology.toUpperCase()} Transient Response (${state.presetName})`,
    [
      { name: 'Time', type: 'time' },
      { name: 'V(v_out)', type: 'voltage' },
      { name: 'V(ref_node)', type: 'voltage' },
      { name: 'I(L_OUT)', type: 'current' },
      { name: 'I(R_LOAD)', type: 'current' },
      { name: 'V(comp_node)', type: 'voltage' },
    ],
    rows
  );
}

function buildAcDcQraw(
  state: AcDcDesignState,
  res: AcDcResults,
  simStopTime_ms?: number
): {
  qrawBytes: Uint8Array;
  qrawSummary: string;
} {
  const nPts = 400;
  const tStop_s =
    typeof simStopTime_ms === 'number' && Number.isFinite(simStopTime_ms) && simStopTime_ms > 0
      ? Math.max(1, simStopTime_ms) * 1e-3
      : 2 / Math.max(45, state.f_line_Hz);
  const omega = 2 * Math.PI * state.f_line_Hz;
  const Vac_pk = state.Vac_rms_V * Math.SQRT2;
  const Iac_pk = res.Iin_rms_A * Math.SQRT2;
  const vRipple_pk = Math.max(0.5, res.Vdc_ripple_pp_V * 0.5);

  const rows: number[][] = [];
  for (let i = 0; i < nPts; i++) {
    const t = (i / (nPts - 1)) * tStop_s;
    const vac = Vac_pk * Math.sin(omega * t);
    const iac = Iac_pk * Math.sin(omega * t);
    const vdc = state.Vdc_bus_V - vRipple_pk * Math.cos(2 * omega * t);
    const iL1 = Math.abs(iac) / Math.max(1, res.nPhases);
    rows.push([t, vac, vdc, iac, iL1]);
  }

  return buildQspiceBinaryQraw(
    `VoltCraft AC-DC PFC Line-Cycle Simulation (${state.topology})`,
    [
      { name: 'Time', type: 'time' },
      { name: 'V(ac_in)', type: 'voltage' },
      { name: 'V(v_dc)', type: 'voltage' },
      { name: 'I(L_DM)', type: 'current' },
      { name: 'I(L_PFC1)', type: 'current' },
    ],
    rows
  );
}

// ============================================================================
// 6. PUBLIC BUNDLE GENERATORS (DC-DC & AC-DC)
// ============================================================================

export function generateDcDcQspiceBundle(
  state: DcDcDesignState,
  res: DcDcResults,
  simStopTime_us?: number,
  overrides?: QspiceDesignOverrides
): QspiceSimulationBundle {
  const baseName = sanitizeBase(`voltcraft_${state.topology}`);
  const ctrlFn = `${baseName}_ctrl`;

  const qschFileName = `${baseName}.qsch`;
  const cblockQschFileName = `${baseName}_cblock.qsch`;
  const cirFileName = `${baseName}.cir`;
  const cppFileName = `${ctrlFn}.cpp`;
  const qrawFileName = `${baseName}.qraw`;
  const libFileName = 'voltcraft_models.lib';

  const priModel = generateManufacturerMosfetSubckt(res.priDevice, state.nParallelPri);
  const { model: secModel } = resolveDcDcSecModel(state, res);
  const hasPriDiodeClamp = !res.isLLC && state.clampVariant === 'pri-diode-clamp';
  const hasSecRcdClamp = isSecRcdClampActive(state);
  const libContent = toCrlf(
    [
      `* VoltCraft Power Electronics Studio -- Manufacturer SPICE Model Library`,
      `* Primary: ${priModel.manufacturer} ${res.priDevice.id} (.SUBCKT ${priModel.subcktName})`,
      `* Secondary: ${secModel.manufacturer} ${res.secDevice.id} (.SUBCKT ${secModel.subcktName})`,
      ``,
      ...dedupeSpiceSubcktBlocks([priModel.spiceText, secModel.spiceText]).flatMap((txt, idx) =>
        idx === 0 ? [txt] : [``, txt]
      ),
      ...resolveDcDcClampModelLines(hasPriDiodeClamp, hasSecRcdClamp, res).flatMap((mdl) => [``, mdl]),
      ``,
    ].join('\n')
  );

  const qschContent = buildDcDcQsch(baseName, ctrlFn, state, res, simStopTime_us, overrides);
  const cblockQschContent = buildDcDcCblockQsch(
    baseName,
    ctrlFn,
    state,
    res,
    simStopTime_us,
    overrides
  );
  const cirContent = generateDcDcSpiceNetlist(state, res, simStopTime_us, overrides);
  const cppContent = buildDcDcControllerCpp(ctrlFn, state, res);
  const { qrawBytes, qrawSummary } = buildDcDcQraw(state, res, simStopTime_us);
  const qsymFiles = [
    {
      path: `symbols/${ctrlFn}.qsym`,
      content: buildDllStandaloneQsym(
        ctrlFn,
        `VoltCraft ${state.controlType.toUpperCase()} Digital Controller`,
        DCDC_DLL_PINS
      ),
    },
    {
      path: `symbols/xfmr_coupled.qsym`,
      content: buildCoupledTransformerQsym(state, res),
    },
  ];

  const readmeContent = [
    `VoltCraft Power Electronics Studio -- QSPICE Simulation Bundle (${state.topology.toUpperCase()})`,
    `================================================================================`,
    `Manufacturer Semiconductor Models Embedded:`,
    `  * Primary Switch : ${priModel.manufacturer} ${res.priDevice.id} -> .SUBCKT ${priModel.subcktName}`,
    `  * Secondary Rect : ${secModel.manufacturer} ${res.secDevice.id} -> .SUBCKT ${secModel.subcktName} (${state.rectMode})`,
    ``,
    `Included Files:`,
    `  1. ${qschFileName}          - Ready-to-run QSPICE schematic (press Run / F5 immediately!)`,
    `  2. ${cblockQschFileName}   - Optional C++ Ø(.DLL) closed-loop schematic`,
    `  3. ${libFileName}          - Manufacturer SPICE .SUBCKT library`,
    `  4. symbols/${ctrlFn}.qsym   - QSPICE Ø(.DLL) controller symbol`,
    `  5. symbols/xfmr_coupled.qsym - Coupled HF transformer symbol (${res.core.name})`,
    `  6. ${cirFileName}           - Standalone SPICE/QSPICE ASCII netlist`,
    `  7. ${cppFileName}      - C++98 / DMC & MSVC compatible Ø(.DLL) closed-loop controller`,
    `  8. ${qrawFileName}          - QSPICE64 binary waveform file (opens directly in QUX viewer)`,
    ``,
    `Quick Start in QSPICE:`,
    `  Option A (Instant Schematic Simulation -- No Compilation Required):`,
    `    1. Extract the entire ZIP into one folder (keep ${libFileName} alongside ${qschFileName}).`,
    `    2. Open ${qschFileName} in QSPICE and press Run (F5).`,
    `    3. Or double-click ${qrawFileName} to inspect pre-computed load-step waveforms.`,
    ``,
    `  Option B (Closed-Loop Schematic + C++ Ø(.DLL) Controller):`,
    `    1. Open ${cblockQschFileName} in QSPICE.`,
    `    2. Compile ${cppFileName} (Right-click X_CTRL -> Compile C++ DLL,`,
    `       or from QSPICE command prompt: dmc -mn -WD ${cppFileName} kernel32.lib).`,
    `    3. Press Run (F5) to simulate the discrete-time digital compensator DLL.`,
    ``,
  ].join('\r\n');

  const entries: ZipEntry[] = [
    { path: qschFileName, content: buildQspiceBinaryFile(qschContent) },
    { path: cblockQschFileName, content: buildQspiceBinaryFile(cblockQschContent) },
    ...qsymFiles.map((s) => ({
      path: s.path,
      content: buildQspiceBinaryFile(s.content),
    })),
    { path: libFileName, content: libContent },
    { path: cirFileName, content: cirContent },
    { path: cppFileName, content: cppContent },
    { path: qrawFileName, content: qrawBytes },
    { path: 'README_QSPICE.txt', content: readmeContent },
  ];

  return {
    baseName,
    qschFileName,
    qschContent,
    cblockQschFileName,
    cblockQschContent,
    qsymFiles,
    libFileName,
    libContent,
    qrawFileName,
    qrawContent: qrawSummary,
    qrawBytes,
    cirFileName,
    cirContent,
    cppFileName,
    cppContent,
    readmeContent,
    zipBytes: buildZipArchive(entries),
  };
}

export function generateAcDcQspiceBundle(
  state: AcDcDesignState,
  res: AcDcResults,
  simStopTime_ms?: number,
  overrides?: QspiceDesignOverrides
): QspiceSimulationBundle {
  const baseName = sanitizeBase(`voltcraft_${state.topology}`);
  const ctrlFn = `${baseName}_ctrl`;

  const qschFileName = `${baseName}.qsch`;
  const cblockQschFileName = `${baseName}_cblock.qsch`;
  const cirFileName = `${baseName}.cir`;
  const cppFileName = `${ctrlFn}.cpp`;
  const qrawFileName = `${baseName}.qraw`;
  const libFileName = 'voltcraft_models.lib';

  const swModel = generateManufacturerMosfetSubckt(res.sw, 1);
  const boostDiode = generatePfcBoostDiodeSubckt(state.Vdc_bus_V);
  const isTotemPole = state.topology === '1ph-totem-pfc' || state.topology === '2ph-interleaved-totem';
  const lfSyncModel = isTotemPole ? generatePfcLfSyncMosfetSubckt(state.Vdc_bus_V) : undefined;
  const libContent = toCrlf(
    [
      `* VoltCraft Power Electronics Studio -- Manufacturer AC-DC PFC SPICE Model Library`,
      `* Fast Switch : ${swModel.manufacturer} ${res.sw.id} (.SUBCKT ${swModel.subcktName})`,
      isTotemPole && lfSyncModel
        ? `* LF Return   : ${lfSyncModel.manufacturer} ${lfSyncModel.mpn} (.SUBCKT ${lfSyncModel.subcktName})`
        : `* Boost Diode : ${boostDiode.manufacturer} ${boostDiode.mpn} (.SUBCKT ${boostDiode.subcktName})`,
      ``,
      ...dedupeSpiceSubcktBlocks([
        swModel.spiceText,
        isTotemPole && lfSyncModel ? lfSyncModel.spiceText : boostDiode.spiceText,
      ]).flatMap((txt, idx) => (idx === 0 ? [txt] : [``, txt])),
      ``,
    ].join('\n')
  );

  const qschContent = buildAcDcQsch(baseName, ctrlFn, state, res, simStopTime_ms, overrides);
  const cblockQschContent = buildAcDcCblockQsch(
    baseName,
    ctrlFn,
    state,
    res,
    simStopTime_ms,
    overrides
  );
  const cirContent = generateAcDcSpiceNetlist(state, res, simStopTime_ms, overrides);
  const cppContent = buildAcDcControllerCpp(ctrlFn, state, res);
  const { qrawBytes, qrawSummary } = buildAcDcQraw(state, res, simStopTime_ms);
  const qsymFiles = [
    {
      path: `symbols/${ctrlFn}.qsym`,
      content: buildDllStandaloneQsym(
        ctrlFn,
        `VoltCraft ${res.nPhases}-Phase PFC Controller`,
        ACDC_DLL_PINS
      ),
    },
  ];

  const readmeContent = [
    `VoltCraft Power Electronics Studio -- QSPICE AC-DC PFC Bundle (${state.topology})`,
    `================================================================================`,
    `Manufacturer Semiconductor Models Embedded:`,
    `  * Fast Switch : ${swModel.manufacturer} ${res.sw.id} -> .SUBCKT ${swModel.subcktName}`,
    isTotemPole && lfSyncModel
      ? `  * LF Return   : ${lfSyncModel.manufacturer} ${lfSyncModel.mpn} -> .SUBCKT ${lfSyncModel.subcktName}`
      : `  * Boost Diode : ${boostDiode.manufacturer} ${boostDiode.mpn} -> .SUBCKT ${boostDiode.subcktName}`,
    ``,
    `Included Files:`,
    `  1. ${qschFileName}          - Ready-to-run QSPICE PFC schematic (press Run / F5 immediately!)`,
    `  2. ${cblockQschFileName}   - Optional C++ Ø(.DLL) closed-loop PFC schematic`,
    `  3. ${libFileName}          - Manufacturer SPICE .SUBCKT library`,
    `  4. symbols/${ctrlFn}.qsym   - QSPICE Ø(.DLL) PFC controller symbol`,
    `  5. ${cirFileName}           - Standalone SPICE/QSPICE ASCII netlist`,
    `  6. ${cppFileName}      - C++98 / DMC & MSVC compatible Ø(.DLL) PFC controller`,
    `  7. ${qrawFileName}          - QSPICE64 binary 2-line-cycle waveform file`,
    ``,
    `Quick Start in QSPICE:`,
    `  1. Extract the ZIP into one folder, open ${qschFileName}, and press Run (F5).`,
    `  2. Or double-click ${qrawFileName} to inspect pre-computed line-cycle waveforms.`,
    `  3. For C++ DLL co-simulation, compile ${cppFileName} (dmc -mn -WD ${cppFileName} kernel32.lib)`,
    `     and open ${cblockQschFileName}.`,
    ``,
  ].join('\r\n');

  const entries: ZipEntry[] = [
    { path: qschFileName, content: buildQspiceBinaryFile(qschContent) },
    { path: cblockQschFileName, content: buildQspiceBinaryFile(cblockQschContent) },
    ...qsymFiles.map((s) => ({
      path: s.path,
      content: buildQspiceBinaryFile(s.content),
    })),
    { path: libFileName, content: libContent },
    { path: cirFileName, content: cirContent },
    { path: cppFileName, content: cppContent },
    { path: qrawFileName, content: qrawBytes },
    { path: 'README_QSPICE.txt', content: readmeContent },
  ];

  return {
    baseName,
    qschFileName,
    qschContent,
    cblockQschFileName,
    cblockQschContent,
    qsymFiles,
    libFileName,
    libContent,
    qrawFileName,
    qrawContent: qrawSummary,
    qrawBytes,
    cirFileName,
    cirContent,
    cppFileName,
    cppContent,
    readmeContent,
    zipBytes: buildZipArchive(entries),
  };
}

function transformQschLinesForCombined(
  qschText: string,
  dy: number,
  options: {
    dropInstNames: Set<string>;
    dropWiresAtX?: number;
    replaceVinPosWithVdc?: boolean;
    tswParamName: string;
    dropDirectives: boolean;
  }
): string[] {
  const lines = qschText.split(/\r\n|\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '«schematic' || trimmed === '»' || trimmed === '') {
      i++;
      continue;
    }

    if (trimmed.startsWith('«component ')) {
      const compBlock: string[] = [line];
      let j = i + 1;
      let depth = 1;
      while (j < lines.length && depth > 0) {
        const l = lines[j];
        const lt = l.trim();
        if (lt.startsWith('«') && !lt.endsWith('»')) depth++;
        if (lt === '»') depth--;
        compBlock.push(l);
        j++;
      }
      const joined = compBlock.join('\n');
      const instMatch = joined.match(/"(V_IN|R_LOAD)"/);
      if (instMatch && options.dropInstNames.has(instMatch[1])) {
        i = j;
        continue;
      }
      const headerM = compBlock[0].match(/^(\s*«component\s+)\((-?\d+),(-?\d+)\)(.*)$/);
      if (headerM) {
        compBlock[0] = `${headerM[1]}(${headerM[2]},${Math.round(Number(headerM[3]) + dy)})${headerM[4]}`;
      }
      for (let k = 1; k < compBlock.length; k++) {
        if (/\bTSW\b/.test(compBlock[k])) {
          compBlock[k] = compBlock[k].replace(/\bTSW\b/g, options.tswParamName);
        }
      }
      out.push(...compBlock);
      i = j;
      continue;
    }

    if (trimmed.startsWith('«wire ')) {
      const m = line.match(/^(\s*«wire\s+)\((-?\d+),(-?\d+)\)\s+\((-?\d+),(-?\d+)\)\s+(.*)$/);
      if (m) {
        const x1 = Number(m[2]);
        const x2 = Number(m[4]);
        if (options.dropWiresAtX !== undefined && (x1 === options.dropWiresAtX || x2 === options.dropWiresAtX)) {
          i++;
          continue;
        }
        let rest = m[6];
        if (options.replaceVinPosWithVdc) {
          rest = rest.replace(/"vin_pos"/g, '"v_dc"');
        }
        out.push(
          `${m[1]}(${x1},${Math.round(Number(m[3]) + dy)}) (${x2},${Math.round(Number(m[5]) + dy)}) ${rest}`
        );
        i++;
        continue;
      }
    }

    if (trimmed.startsWith('«net ')) {
      const m = line.match(/^(\s*«net\s+)\((-?\d+),(-?\d+)\)\s+(.*)$/);
      if (m) {
        const x = Number(m[2]);
        if (options.dropWiresAtX !== undefined && x === options.dropWiresAtX) {
          i++;
          continue;
        }
        let rest = m[4];
        if (options.replaceVinPosWithVdc) {
          rest = rest.replace(/"vin_pos"/g, '"v_dc"');
        }
        out.push(`${m[1]}(${x},${Math.round(Number(m[3]) + dy)}) ${rest}`);
        i++;
        continue;
      }
    }

    if (trimmed.startsWith('«text ')) {
      if (options.dropDirectives && !trimmed.includes('K_TX')) {
        i++;
        continue;
      }
      const m = line.match(/^(\s*«text\s+)\((-?\d+),(-?\d+)\)\s+(.*)$/);
      if (m) {
        out.push(`${m[1]}(${m[2]},${Math.round(Number(m[3]) + dy)}) ${m[4]}`);
        i++;
        continue;
      }
    }

    out.push(line);
    i++;
  }
  return out;
}

export function generateCombinedSystemQspiceBundle(
  acdcState: AcDcDesignState,
  acdcRes: AcDcResults,
  dcdcState: DcDcDesignState,
  dcdcRes: DcDcResults,
  sharedMcu = true,
  simStopTime_ms?: number,
  overrides?: QspiceDesignOverrides
): QspiceSimulationBundle {
  const { tStop_ms, tMeasStart_ms } = resolveAcDcSimStopMs(acdcState.f_line_Hz, simStopTime_ms, 1);
  const baseName = sanitizeBase(`voltcraft_combined_${acdcState.topology}_to_${dcdcState.topology}`);
  const ctrlFn = `${baseName}_ctrl`;

  const qschFileName = `${baseName}.qsch`;
  const cblockQschFileName = `${baseName}_cblock.qsch`;
  const cirFileName = `${baseName}.cir`;
  const cppFileName = `${ctrlFn}.cpp`;
  const qrawFileName = `${baseName}.qraw`;
  const libFileName = 'voltcraft_models.lib';

  const swModel = generateManufacturerMosfetSubckt(acdcRes.sw, 1);
  const boostDiode = generatePfcBoostDiodeSubckt(acdcState.Vdc_bus_V);
  const isTotemPole =
    acdcState.topology === '1ph-totem-pfc' || acdcState.topology === '2ph-interleaved-totem';
  const lfSyncModel = isTotemPole ? generatePfcLfSyncMosfetSubckt(acdcState.Vdc_bus_V) : undefined;
  const priModel = generateManufacturerMosfetSubckt(dcdcRes.priDevice, dcdcState.nParallelPri);
  const { model: secModel, isMosfet: useSrMosfet } = resolveDcDcSecModel(dcdcState, dcdcRes);

  const hasPriDiodeClamp = !dcdcRes.isLLC && dcdcState.clampVariant === 'pri-diode-clamp';
  const hasSecRcdClamp = isSecRcdClampActive(dcdcState);
  const uniqueSubckts = dedupeSpiceSubcktBlocks(
    Array.from(
      new Map<string, string>([
        [swModel.subcktName, swModel.spiceText],
        isTotemPole && lfSyncModel
          ? [lfSyncModel.subcktName, lfSyncModel.spiceText]
          : [boostDiode.subcktName, boostDiode.spiceText],
        [priModel.subcktName, priModel.spiceText],
        [secModel.subcktName, secModel.spiceText],
      ]).values()
    )
  );
  const libContent = toCrlf(
    [
      `* VoltCraft Power Electronics Studio -- Combined 2-Stage Manufacturer SPICE Library`,
      `* Control Arch  : ${sharedMcu ? 'Same Shared Dual-Stage MCU (Synchronized ePWM + Direct Vdc FF)' : 'Separate MCUs (Isolated PG_OK + Fault_Trip Handshake)'}`,
      `* Stage 1 Switch : ${swModel.manufacturer} ${acdcRes.sw.id} (.SUBCKT ${swModel.subcktName})`,
      isTotemPole && lfSyncModel
        ? `* Stage 1 LF     : ${lfSyncModel.manufacturer} ${lfSyncModel.mpn} (.SUBCKT ${lfSyncModel.subcktName})`
        : `* Stage 1 Diode  : ${boostDiode.manufacturer} ${boostDiode.mpn} (.SUBCKT ${boostDiode.subcktName})`,
      `* Stage 2 Primary: ${priModel.manufacturer} ${dcdcRes.priDevice.id} (.SUBCKT ${priModel.subcktName})`,
      `* Stage 2 Rect   : ${secModel.manufacturer} ${dcdcRes.secDevice.id} (.SUBCKT ${secModel.subcktName})`,
      ``,
      ...uniqueSubckts,
      ...resolveDcDcClampModelLines(hasPriDiodeClamp, hasSecRcdClamp, dcdcRes).flatMap((mdl) => [``, mdl]),
      ``,
    ].join('\n')
  );

  const acdcStageInfo = buildAcDcPowerStageLines(
    acdcState,
    acdcRes,
    swModel,
    boostDiode,
    lfSyncModel,
    overrides
  );
  const dcdcStageInfo = buildDcDcPowerStageLines(
    dcdcState,
    dcdcRes,
    priModel,
    secModel,
    useSrMosfet,
    overrides
  );
  const acdcQschRaw = buildAcDcQsch(baseName, ctrlFn, acdcState, acdcRes, undefined, overrides);
  const dcdcQschRaw = buildDcDcQsch(baseName, ctrlFn, dcdcState, dcdcRes, undefined, overrides);

  const stage1Lines = transformQschLinesForCombined(acdcQschRaw, 0, {
    dropInstNames: new Set(['R_LOAD']),
    dropWiresAtX: acdcStageInfo.rloadX,
    tswParamName: 'TSW_PFC',
    dropDirectives: true,
  });
  const stage2Dy = dcdcState.topology === 'psfb-2ph' ? -11400 : -8000;
  const stage2Lines = [
    ...transformQschLinesForCombined(dcdcQschRaw, stage2Dy, {
      dropInstNames: new Set(['V_IN']),
      dropWiresAtX: dcdcStageInfo.vinX,
      replaceVinPosWithVdc: true,
      tswParamName: 'TSW_DC',
      dropDirectives: true,
    }),
    netLabel(dcdcStageInfo.cinStartX, stage2Dy + 1800, 'v_dc'),
    netLabel(dcdcStageInfo.cinStartX, stage2Dy, 'GND'),
  ];

  // Control Architecture Link Circuitry (Shared MCU Vdc_FF vs Separate MCUs PG_OK)
  const linkY = stage2Dy - 1400;
  const linkCircuitLines = sharedMcu
    ? [
        ...qsymBv(
          'B_VDC_FF',
          `V=limit(V(v_dc)/${Math.max(100, acdcState.Vdc_bus_V).toFixed(1)},0.75,1.25)`,
          -14400,
          linkY,
          false
        ),
        wire(-14400, linkY + 200, -14400, linkY + 400, 'vdc_ff'),
        netLabel(-14400, linkY + 400, 'vdc_ff'),
        wire(-14400, linkY - 200, -14400, linkY - 400, 'GND'),
        netLabel(-14400, linkY - 400, 'GND'),
      ]
    : [
        ...qsymBv(
          'B_PG_OK',
          `V=5*0.5*(1+tanh(20*(V(v_dc)-${(acdcState.Vdc_bus_V * 0.85).toFixed(1)})))`,
          -14400,
          linkY,
          false
        ),
        wire(-14400, linkY + 200, -14400, linkY + 400, 'pg_ok'),
        netLabel(-14400, linkY + 400, 'pg_ok'),
        wire(-14400, linkY - 200, -14400, linkY - 400, 'GND'),
        netLabel(-14400, linkY - 400, 'GND'),
      ];

  const Vac_pk = acdcState.Vac_rms_V * Math.SQRT2;
  const inomPk =
    (acdcState.Pout_W / Math.max(80, acdcState.Vac_rms_V * 0.96)) *
    Math.SQRT2 /
    Math.max(1, acdcRes.nPhases);
  const fswPfcHz = acdcState.fsw_kHz * 1e3;
  const fswDcHz = dcdcState.fsw_kHz * 1e3;
  const tDead_ns = Math.max(40, dcdcState.deadTime_ns);
  const vgsDrv = Math.max(5, Math.min(20, dcdcState.Vgs_drive_V || 12));
  const dInit = dcdcRes.isLLC
    ? 0.5
    : Math.max(0.15, Math.min(0.94, dcdcRes.D_applied_nom + (tDead_ns * 1e-9) * fswDcHz * 2));

  const mcuArchBanner = sharedMcu
    ? `; Control Architecture: SAME SHARED MCU -- Unified ePWM carrier sync & direct internal V(v_dc) feedforward`
    : `; Control Architecture: SEPARATE MCUs -- Stage 1 PFC MCU + Stage 2 DC-DC MCU linked via isolated PG_OK / Fault_Trip`;

  const bannerX = Math.min(-10600, dcdcStageInfo.cinStartX);
  const dirTopY = stage2Dy - 1100;
  const combTankIcStr =
    dcdcState.topology === 'psfb-2ph'
      ? 'V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0 V(sw_a_2)=0 V(pri_lk_2)=0 V(pri_hot_2)=0 V(sw_b_2)=0'
      : 'V(sw_a)=0 V(pri_lk)=0 V(pri_hot)=0 V(sw_b)=0';
  const combinedQschContent = toCrlf(
    [
      '«schematic',
      directiveText(
        bannerX,
        acdcStageInfo.topY + 800,
        `; VoltCraft Power Electronics Studio -- COMBINED 2-STAGE QSPICE (${acdcState.topology} -> ${dcdcState.topology.toUpperCase()})`,
        1.25
      ),
      directiveText(
        bannerX,
        acdcStageInfo.topY + 500,
        `; Shared Hybrid C_DC Bus (v_dc) feeds Stage 2 Primary Bridge directly (Press F5 to simulate)`,
        1.0
      ),
      directiveText(bannerX, acdcStageInfo.topY + 200, mcuArchBanner, 1.0),
      ...stage1Lines,
      ...stage2Lines,
      ...linkCircuitLines,
      directiveText(11800, dirTopY, '.lib voltcraft_models.lib', 1),
      ...resolveDcDcClampModelLines(hasPriDiodeClamp, hasSecRcdClamp, dcdcRes).map((mdl, idx) =>
        directiveText(11800, dirTopY + 300 + idx * 300, mdl, 0.9)
      ),
      directiveText(
        11800,
        dirTopY - 320,
        `.param FSW_PFC=${fswPfcHz} TSW_PFC={1/FSW_PFC} VAC_PK=${Vac_pk.toFixed(2)} INOM_PK=${inomPk.toFixed(2)} FLINE=${acdcState.f_line_Hz} VDC_REF=${acdcState.Vdc_bus_V} KP_V=${acdcRes.Kp_v.toFixed(5)} KI_V=${acdcRes.Ki_v.toFixed(2)} KP_I=${acdcRes.Kp_i.toFixed(4)}`,
        1
      ),
      directiveText(
        11800,
        dirTopY - 640,
        `.param FSW_DC=${fswDcHz} TSW_DC={1/FSW_DC} VOUT_REF=${dcdcState.Vout_V} D_INIT=${dInit.toFixed(4)} TDEAD=${tDead_ns}n THALF={0.5*TSW_DC} TON={THALF-TDEAD} VGS_DRV=${vgsDrv} R_FB_BOT_VAL={${((!dcdcRes.isTwoZeroComp && dcdcRes.type2Architecture === 'ota' ? dcdcRes.R1_ota_kOhm : dcdcRes.R1_kOhm * (!dcdcRes.isLLC && (dcdcState.controlType === '2p2z' || dcdcState.controlType === 'type-iii') ? 0.25 : 1.0)) * 1000).toFixed(1)}/max(0.1,VOUT_REF/${!dcdcRes.isTwoZeroComp && dcdcRes.type2Architecture === 'ota' ? '1.25' : '2.5'}-1)}`,
        1
      ),
      directiveText(
        11800,
        dirTopY - 960,
        `.ic V(v_dc)=${acdcState.Vdc_bus_V.toFixed(1)} V(v_out)={VOUT_REF*0.98}${dcdcRes.isLLC ? '' : ' V(v_out_l)={VOUT_REF*0.98}'} ${!dcdcRes.isTwoZeroComp && dcdcRes.type2Architecture === 'ota' ? 'V(comp_node)={D_INIT*4.0} V(comp_z)={D_INIT*4.0} V(fb_node)=1.25' : `V(comp_node)={D_INIT*4.0} V(ea_int)={D_INIT*4.0} V(comp_z)=2.5 V(fb_node)=2.5${dcdcRes.isTwoZeroComp ? ' V(lead_mid)={VOUT_REF*0.98}' : ''}`} ${combTankIcStr}`,
        1
      ),
      directiveText(11800, dirTopY - 1280, '.options reltol=1m vntol=1m abstol=1e-9 gmin=1e-12 method=gear trtol=7', 1),
      directiveText(
        11800,
        dirTopY - 1600,
        `.tran 0 ${tStop_ms}m 0 100n`,
        1
      ),
      directiveText(11800, dirTopY - 1900, `.meas TRAN Vdc_avg AVG V(v_dc) FROM ${tMeasStart_ms}m TO ${tStop_ms}m`, 1),
      directiveText(11800, dirTopY - 2200, `.meas TRAN Vout_avg AVG V(v_out) FROM ${tMeasStart_ms}m TO ${tStop_ms}m`, 1),
      ...buildCombinedPlotDirectives(acdcState, acdcRes, dcdcState, 11800, dirTopY - 2500),
      '»',
      '',
    ].join('\n')
  );

  const cirContent = generateCombinedSystemSpiceNetlist(
    acdcState,
    acdcRes,
    dcdcState,
    dcdcRes,
    sharedMcu,
    simStopTime_ms,
    overrides
  );
  const cblockQschContent = buildDcDcCblockQsch(
    baseName,
    ctrlFn,
    dcdcState,
    dcdcRes,
    undefined,
    overrides
  );
  const cppContent = buildDcDcControllerCpp(ctrlFn, dcdcState, dcdcRes);
  const { qrawBytes, qrawSummary } = buildDcDcQraw(dcdcState, dcdcRes);
  const qsymFiles = [
    {
      path: `symbols/${ctrlFn}.qsym`,
      content: buildDllStandaloneQsym(
        ctrlFn,
        `VoltCraft ${dcdcState.controlType.toUpperCase()} Digital Controller`,
        DCDC_DLL_PINS
      ),
    },
  ];

  const readmeContent = [
    `VoltCraft Power Electronics Studio -- COMBINED 2-STAGE QSPICE Bundle`,
    `========================================================================`,
    `Stage 1 (PFC)  : ${acdcState.topology} (${acdcState.Vac_rms_V}Vac -> ${acdcState.Vdc_bus_V}Vdc)`,
    `Stage 2 (DC-DC): ${dcdcState.topology} (${dcdcState.Vin_nom_V}Vdc -> ${dcdcState.Vout_V}Vdc @ ${dcdcState.Pout_W}W)`,
    `Control Arch   : ${sharedMcu ? 'Same Shared Dual-Stage MCU (Synchronized PWM + Direct Vdc FF)' : 'Separate MCUs (Isolated PG_OK + Fault_Trip Handshake)'}`,
    `Connected Link : Shared Hybrid C_DC Bus (v_dc) directly powers Stage 2 Primary Bridge`,
    ``,
    `Included Files:`,
    `  1. ${qschFileName}          - Unified 2-stage QSPICE schematic (press F5 to simulate!)`,
    `  2. ${libFileName}          - Deduplicated manufacturer .SUBCKT library`,
    `  3. ${cirFileName}           - Unified 2-stage SPICE ASCII netlist`,
    `  4. ${qrawFileName}          - Pre-computed Stage 2 transient waveform file`,
    ``,
  ].join('\r\n');

  const entries: ZipEntry[] = [
    { path: qschFileName, content: buildQspiceBinaryFile(combinedQschContent) },
    { path: libFileName, content: libContent },
    { path: cirFileName, content: cirContent },
    { path: qrawFileName, content: qrawBytes },
    { path: 'README_QSPICE.txt', content: readmeContent },
  ];

  return {
    baseName,
    qschFileName,
    qschContent: combinedQschContent,
    cblockQschFileName,
    cblockQschContent,
    qsymFiles,
    libFileName,
    libContent,
    qrawFileName,
    qrawContent: qrawSummary,
    qrawBytes,
    cirFileName,
    cirContent,
    cppFileName,
    cppContent,
    readmeContent,
    zipBytes: buildZipArchive(entries),
  };
}

export interface QspiceComponentPlacement {
  ref: string;
  symbol: string;
  x: number;
  y: number;
  rot: number;
  pins: Array<{ name: string; x: number; y: number }>;
}

function rotateQspicePin(px: number, py: number, rot: number): { dx: number; dy: number } {
  switch (rot) {
    case 2:
      return { dx: py, dy: -px };
    case 4:
      return { dx: -px, dy: -py };
    case 6:
      return { dx: -py, dy: px };
    case 12:
      return { dx: -px, dy: py };
    default:
      return { dx: px, dy: py };
  }
}

export function extractQspiceComponents(qschText: string): QspiceComponentPlacement[] {
  const lines = qschText.split(/\r\n|\n/);
  const out: QspiceComponentPlacement[] = [];
  for (let i = 0; i < lines.length; i++) {
    const headerM = lines[i].trim().match(/^«component\s+\((-?\d+),(-?\d+)\)\s+(\d+)/);
    if (!headerM) continue;
    const x = Number(headerM[1]);
    const y = Number(headerM[2]);
    const rot = Number(headerM[3]);
    let ref = `SYM_${i}`;
    let symbol = '';
    const pins: Array<{ name: string; x: number; y: number }> = [];
    let j = i + 1;
    let depth = 1;
    while (j < lines.length && depth > 0) {
      const l = lines[j].trim();
      if (l.startsWith('«') && !l.endsWith('»')) depth++;
      if (l === '»') depth--;
      const symM = l.match(/^«symbol\s*(\S*)/);
      if (symM && !symbol) {
        symbol = symM[1] || 'DLL';
      }
      const refM = l.match(/^«text\s+\(-?\d+,-?\d+\)\s+[^"]+"([^"]+)"/);
      if (refM && ref === `SYM_${i}`) {
        ref = refM[1];
      }
      const pinM = l.match(/^«pin\s+\((-?\d+),(-?\d+)\)\s+.*?"([^"]+)"»$/);
      if (pinM) {
        const { dx, dy } = rotateQspicePin(Number(pinM[1]), Number(pinM[2]), rot);
        pins.push({ name: pinM[3], x: x + dx, y: y + dy });
      }
      j++;
    }
    out.push({ ref, symbol, x, y, rot, pins });
  }
  return out;
}

export function findQspiceComponentOverlaps(
  qschText: string,
  minDx = 420,
  minDy = 420
): Array<[QspiceComponentPlacement, QspiceComponentPlacement]> {
  const comps = extractQspiceComponents(qschText);
  const overlaps: Array<[QspiceComponentPlacement, QspiceComponentPlacement]> = [];
  for (let i = 0; i < comps.length; i++) {
    for (let j = i + 1; j < comps.length; j++) {
      const a = comps[i];
      const b = comps[j];
      const dx = Math.abs(a.x - b.x);
      const dy = Math.abs(a.y - b.y);
      const directCollision = dx < minDx && dy < minDy;
      // Vertical capacitors with right-side Rser/Lser text must stay >= 1500 units clear horizontally
      // of other components in the same horizontal band (including stacked MOSFETs Q1/Q2).
      const capBandCollision =
        (a.ref.startsWith('C_IN') ||
          a.ref.startsWith('C_OUT') ||
          a.ref.startsWith('C_DC') ||
          b.ref.startsWith('C_IN') ||
          b.ref.startsWith('C_OUT') ||
          b.ref.startsWith('C_DC')) &&
        dx < 1500 &&
        dy < 700;
      if (directCollision || capBandCollision) {
        overlaps.push([a, b]);
      }
    }
  }
  return overlaps;
}

export interface QspiceWirePinCollision {
  ref: string;
  pinName: string;
  pinX: number;
  pinY: number;
  wireNet: string;
  wire: [number, number, number, number];
}

export function findQspiceWirePinCollisions(qschText: string): QspiceWirePinCollision[] {
  const comps = extractQspiceComponents(qschText);
  const wires: Array<{ x1: number; y1: number; x2: number; y2: number; net: string }> = [];
  for (const raw of qschText.split(/\r\n|\n/)) {
    const m = raw.trim().match(/^«wire\s+\((-?\d+),(-?\d+)\)\s+\((-?\d+),(-?\d+)\)\s+"([^"]*)"»$/);
    if (m) {
      wires.push({
        x1: Number(m[1]),
        y1: Number(m[2]),
        x2: Number(m[3]),
        y2: Number(m[4]),
        net: m[5],
      });
    }
  }

  const collisions: QspiceWirePinCollision[] = [];
  for (const comp of comps) {
    for (const pin of comp.pins) {
      for (const w of wires) {
        const isEndpoint =
          (pin.x === w.x1 && pin.y === w.y1) || (pin.x === w.x2 && pin.y === w.y2);
        if (isEndpoint) continue;
        const onHorizontal =
          w.y1 === w.y2 &&
          pin.y === w.y1 &&
          pin.x > Math.min(w.x1, w.x2) &&
          pin.x < Math.max(w.x1, w.x2);
        const onVertical =
          w.x1 === w.x2 &&
          pin.x === w.x1 &&
          pin.y > Math.min(w.y1, w.y2) &&
          pin.y < Math.max(w.y1, w.y2);
        if (onHorizontal || onVertical) {
          collisions.push({
            ref: comp.ref,
            pinName: pin.name,
            pinX: pin.x,
            pinY: pin.y,
            wireNet: w.net,
            wire: [w.x1, w.y1, w.x2, w.y2],
          });
        }
      }
    }
  }
  return collisions;
}

/**
 * Audits that every named wire net in a QSPICE schematic also has an explicit «net»
 * port label so QSPICE64 never emits anonymous V(n01)/V(n02) nodes in waveforms.
 */
export function findQspiceUnnamedWireNets(qschText: string): string[] {
  const wireNets = new Set<string>();
  const labeledNets = new Set<string>();
  for (const raw of qschText.split(/\r\n|\n/)) {
    const t = raw.trim();
    const wm = t.match(/^«wire\s+\(-?\d+,-?\d+\)\s+\(-?\d+,-?\d+\)\s+"([^"]+)"»$/);
    if (wm) wireNets.add(wm[1]);
    const nm = t.match(/^«net\s+\(-?\d+,-?\d+\)\s+\d+\s+\d+\s+\d+\s+"([^"]+)"»$/);
    if (nm) labeledNets.add(nm[1]);
  }
  return Array.from(wireNets).filter((net) => !labeledNets.has(net)).sort();
}

export interface QspiceOffGridItem {
  kind: 'component' | 'pin' | 'wire' | 'net';
  detail: string;
  x: number;
  y: number;
}

/**
 * Audits that every component origin, rotated electrical pin, wire endpoint, and
 * net port sits strictly on QSPICE's 100-unit schematic snap grid so dragging any
 * component in QSPICE never snaps it off its wires or breaks connections.
 */
export function findQspiceOffGridSnapItems(
  qschText: string,
  grid = 100
): QspiceOffGridItem[] {
  const off: QspiceOffGridItem[] = [];
  const onGrid = (v: number) => Math.abs(v % grid) === 0;

  for (const comp of extractQspiceComponents(qschText)) {
    if (!onGrid(comp.x) || !onGrid(comp.y)) {
      off.push({ kind: 'component', detail: comp.ref, x: comp.x, y: comp.y });
    }
    for (const pin of comp.pins) {
      if (!onGrid(pin.x) || !onGrid(pin.y)) {
        off.push({
          kind: 'pin',
          detail: `${comp.ref}.${pin.name}`,
          x: pin.x,
          y: pin.y,
        });
      }
    }
  }

  for (const raw of qschText.split(/\r\n|\n/)) {
    const t = raw.trim();
    const wm = t.match(/^«wire\s+\((-?\d+),(-?\d+)\)\s+\((-?\d+),(-?\d+)\)\s+"([^"]*)"»$/);
    if (wm) {
      const x1 = Number(wm[1]);
      const y1 = Number(wm[2]);
      const x2 = Number(wm[3]);
      const y2 = Number(wm[4]);
      if (!onGrid(x1) || !onGrid(y1)) {
        off.push({ kind: 'wire', detail: `${wm[5]}:start`, x: x1, y: y1 });
      }
      if (!onGrid(x2) || !onGrid(y2)) {
        off.push({ kind: 'wire', detail: `${wm[5]}:end`, x: x2, y: y2 });
      }
    }
    const nm = t.match(/^«net\s+\((-?\d+),(-?\d+)\)\s+\d+\s+\d+\s+\d+\s+"([^"]+)"»$/);
    if (nm) {
      const nx = Number(nm[1]);
      const ny = Number(nm[2]);
      if (!onGrid(nx) || !onGrid(ny)) {
        off.push({ kind: 'net', detail: nm[3], x: nx, y: ny });
      }
    }
  }

  return off;
}

