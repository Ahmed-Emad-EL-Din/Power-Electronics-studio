import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';

let dom: JSDOM;
let React: typeof import('react');
let act: typeof import('react').act;
let createRoot: typeof import('react-dom/client').createRoot;
let App: typeof import('./App').default;
let ErrorBoundary: typeof import('./components/ErrorBoundary').ErrorBoundary;
let InteractiveChart: typeof import('./components/InteractiveChart').InteractiveChart;
let DesignSolverProvider: typeof import('./components/DesignSolverContext').DesignSolverProvider;
let useDesignSolver: typeof import('./components/DesignSolverContext').useDesignSolver;
let DCDC_PRESETS: typeof import('./data/databases').DCDC_PRESETS;
let ACDC_PRESETS: typeof import('./data/databases').ACDC_PRESETS;

function setupDomEnvironment() {
  dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/',
    pretendToBeVisual: true,
  });

  const win = dom.window as unknown as Window & typeof globalThis;
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: win.localStorage, configurable: true });
  Object.defineProperty(globalThis, 'HTMLElement', { value: win.HTMLElement, configurable: true });
  Object.defineProperty(globalThis, 'SVGElement', { value: win.SVGElement, configurable: true });
  Object.defineProperty(globalThis, 'Element', { value: win.Element, configurable: true });
  Object.defineProperty(globalThis, 'Node', { value: win.Node, configurable: true });
  Object.defineProperty(globalThis, 'MouseEvent', { value: win.MouseEvent, configurable: true });
  Object.defineProperty(globalThis, 'KeyboardEvent', { value: win.KeyboardEvent, configurable: true });
  Object.defineProperty(globalThis, 'getComputedStyle', { value: win.getComputedStyle, configurable: true });
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

  win.matchMedia = (query: string) =>
    ({
      matches: query.includes('dark') ? false : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;

  win.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  win.HTMLElement.prototype.scrollIntoView = () => {};
  if (!win.URL.createObjectURL) {
    win.URL.createObjectURL = () => 'blob:mock';
    win.URL.revokeObjectURL = () => {};
  }
  win.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  win.cancelAnimationFrame = (id: number) => clearTimeout(id);
}

async function flushAsync(ms = 60) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function findButtonByText(container: ParentNode, text: string): HTMLButtonElement | undefined {
  const buttons = Array.from(container.querySelectorAll('button'));
  return buttons.find((b) => (b.textContent || '').replace(/\s+/g, ' ').trim().includes(text));
}

function assertAllButtonsAccessible(container: ParentNode, contextLabel: string) {
  const buttons = Array.from(container.querySelectorAll('button'));
  assert.ok(buttons.length > 0, `${contextLabel}: expected rendered buttons`);
  for (const btn of buttons) {
    const label = (
      btn.getAttribute('aria-label') ||
      btn.getAttribute('title') ||
      btn.textContent ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();
    assert.ok(label.length > 0, `${contextLabel}: found unlabeled button: ${btn.outerHTML.slice(0, 120)}`);
    const typeAttr = btn.getAttribute('type');
    assert.ok(
      typeAttr === 'button' || typeAttr === 'submit' || typeAttr === 'reset',
      `${contextLabel}: button "${label}" should declare explicit type attribute (got "${typeAttr}")`
    );
  }
}

describe('Power Electronics Studio — Automated UI, Button, Theme & Code-Splitting Suite', () => {
  before(async () => {
    registerHooks({
      load(url, context, nextLoad) {
        if (url.endsWith('.css')) {
          return { format: 'module', shortCircuit: true, source: 'export default {};' };
        }
        return nextLoad(url, context);
      },
    });
    setupDomEnvironment();
    React = await import('react');
    act = React.act;
    ({ createRoot } = await import('react-dom/client'));
    ({ default: App } = await import('./App'));
    ({ ErrorBoundary } = await import('./components/ErrorBoundary'));
    ({ InteractiveChart } = await import('./components/InteractiveChart'));
    ({ DesignSolverProvider, useDesignSolver } = await import('./components/DesignSolverContext'));
    ({ DCDC_PRESETS, ACDC_PRESETS } = await import('./data/databases'));
  });

  after(() => {
    dom?.window.close();
  });

  it('index.html includes zero-flash theme script, inline SVG favicon, and instant boot shell', () => {
    const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
    assert.ok(html.includes('pe-studio-theme-mode'), 'missing synchronous theme boot key');
    assert.ok(html.includes('<link rel="icon" type="image/svg+xml"'), 'missing inline SVG favicon');
    assert.ok(html.includes('class="pe-boot-shell"'), 'missing instant first-paint boot shell');
  });

  it('src/index.css keeps light-mode overrides unlayered and scopes .text-white inversion away from solid accent buttons', () => {
    const css = fs.readFileSync(path.resolve('src/index.css'), 'utf8');
    assert.ok(
      css.includes(':where(html:not(.dark))'),
      'expected unlayered :where(html:not(.dark)) overrides'
    );
    assert.ok(
      !css.includes('@layer base {\n  :where(html:not(.dark))'),
      'light-mode overrides must not be trapped inside @layer base'
    );
    assert.ok(
      css.includes(':where(.bg-slate-900, .bg-slate-900\\/95, .bg-slate-900\\/90, .bg-slate-900\\/80, .bg-slate-950, .bg-slate-950\\/95, .bg-slate-950\\/90) :where(.text-white)'),
      'expected .text-white inversion to be scoped strictly to dark slate containers'
    );
  });

  it('ErrorBoundary catches child crash and recovers cleanly on Retry View click', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    let shouldCrash = true;

    const FlakyPanel = () => {
      if (shouldCrash) {
        throw new Error('Simulated solver NaN crash');
      }
      return React.createElement('div', { 'data-testid': 'recovered-panel' }, 'Recovered OK');
    };

    const origError = console.error;
    console.error = () => {};
    try {
      await act(async () => {
        root.render(
          React.createElement(ErrorBoundary, {
            name: 'Test Panel',
            children: React.createElement(FlakyPanel),
          })
        );
      });

      const alertEl = host.querySelector('[role="alert"]');
      assert.ok(alertEl, 'expected ErrorBoundary fallback alert');
      assert.ok(alertEl.textContent?.includes('Simulated solver NaN crash'));

      shouldCrash = false;
      const retryBtn = findButtonByText(host, 'Retry View');
      assert.ok(retryBtn, 'expected Retry View button');

      await act(async () => {
        retryBtn.click();
      });

      assert.ok(host.querySelector('[data-testid="recovered-panel"]'), 'expected recovered child after Retry View');
    } finally {
      console.error = origError;
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it('InteractiveChart renders light/dark plot canvas, toggles Log X & Zoom Out cleanly', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const sampleData = [
      { f_kHz: 50, eff_pct: 94.2, Ploss_W: 18.5 },
      { f_kHz: 100, eff_pct: 96.4, Ploss_W: 11.2 },
      { f_kHz: 200, eff_pct: 95.8, Ploss_W: 13.1 },
    ];

    await act(async () => {
      root.render(
        React.createElement(InteractiveChart, {
          title: 'Test Sweep',
          xKey: 'f_kHz',
          xLabel: 'Frequency',
          xUnit: 'kHz',
          data: sampleData,
          series: [
            { key: 'eff_pct', name: 'Efficiency', unit: '%', color: '#10b981', axis: 'left' },
            { key: 'Ploss_W', name: 'Loss', unit: 'W', color: '#f59e0b', axis: 'right' },
          ],
        })
      );
    });

    assertAllButtonsAccessible(host, 'InteractiveChart');

    const plotRect = host.querySelector('svg rect');
    assert.ok(plotRect, 'expected SVG plot rect');
    const rectClass = plotRect.getAttribute('class') || '';
    assert.ok(
      rectClass.includes('fill-slate-50') && rectClass.includes('dark:fill-[#090d16]'),
      `expected theme-aware SVG plot background classes, got "${rectClass}"`
    );

    const m1m2Btn = findButtonByText(host, 'M1..M2');
    assert.ok(m1m2Btn, 'expected M1..M2 differential cursor button');
    await act(async () => {
      m1m2Btn.click();
    });
    assert.ok((host.textContent || '').includes('Δ(M2 − M1)'), 'expected M1..M2 differential bar to render Δ(M2 − M1) readout');

    const zoomOutBtn = findButtonByText(host, 'Zoom Out');
    assert.ok(zoomOutBtn, 'expected Zoom Out button');
    await act(async () => {
      zoomOutBtn.click();
    });

    const zoomInBtn = findButtonByText(host, 'In');
    assert.ok(zoomInBtn, 'expected In zoom button');
    await act(async () => {
      zoomInBtn.click();
    });

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('Full <App /> renders in Light & Dark modes, toggles theme, lazy-loads workbenches, and verifies Capacitor + Report buttons', async () => {
    window.localStorage.clear();
    window.localStorage.setItem('pe-studio-theme-mode', 'light');
    document.documentElement.classList.remove('dark');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(App));
    });
    await flushAsync(80);

    // 1. Light mode baseline + Report button contrast check
    assert.equal(document.documentElement.classList.contains('dark'), false, 'should start in light mode');
    const reportBtn = findButtonByText(host, 'Report');
    assert.ok(reportBtn, 'expected Report button in header');
    assert.ok(
      reportBtn.className.includes('bg-blue-600') && reportBtn.className.includes('text-white'),
      `Report button must keep bg-blue-600 + text-white in light mode, got "${reportBtn.className}"`
    );
    assertAllButtonsAccessible(host, 'App Light Mode (DC-DC Schematic)');

    // 2. Toggle theme Light -> Dark -> System
    const themeBtn = host.querySelector('button[aria-label*="Theme:"]') as HTMLButtonElement | null;
    assert.ok(themeBtn, 'expected Theme toggle button');
    await act(async () => {
      themeBtn.click();
    });
    await flushAsync(30);
    assert.equal(document.documentElement.classList.contains('dark'), true, 'clicking Light theme toggle should activate dark mode');
    assertAllButtonsAccessible(host, 'App Dark Mode (DC-DC Schematic)');

    // Toggle back to Light via two clicks (dark -> system -> light)
    await act(async () => {
      themeBtn.click();
    });
    await act(async () => {
      themeBtn.click();
    });
    await flushAsync(30);
    assert.equal(document.documentElement.classList.contains('dark'), false, 'should return to light mode');

    // 3. Navigate DC-DC Passives -> Capacitors (lazy AllCapacitorsDesigner + CapacitorBankAnalyzer)
    const passivesGroupBtn = findButtonByText(host, 'Passives & EMI');
    assert.ok(passivesGroupBtn, 'expected Passives & EMI group button');
    await act(async () => {
      passivesGroupBtn.click();
    });
    await flushAsync(80);

    const capTabBtn = findButtonByText(host, 'Capacitors');
    assert.ok(capTabBtn, 'expected Capacitors sub-tab');
    await act(async () => {
      capTabBtn.click();
    });
    await flushAsync(150);

    assert.equal(host.querySelector('[role="alert"]'), null, 'Capacitors lazy load must not trip ErrorBoundary');
    const bodyText = host.textContent || '';
    assert.ok(!bodyText.includes('ΜF') && !bodyText.includes('KHZ'), 'SI unit casing must not uppercase µF/kHz');
    assert.ok(bodyText.includes('µF') && bodyText.includes('kHz'), 'expected lowercase SI units µF and kHz');

    // Click "+ Add Parallel Branch" inside AllCapacitorsDesigner & verify Auto-Solve + Lock controls
    const autoSolveHybBtn = findButtonByText(host, 'Auto-Solve Unlocked C & Qty');
    assert.ok(autoSolveHybBtn, 'expected Auto-Solve Unlocked C & Qty button in AllCapacitorsDesigner');
    const autoSolveMatBtn = findButtonByText(host, 'Auto-Solve Unlocked Matrix');
    assert.ok(autoSolveMatBtn, 'expected Auto-Solve Unlocked Matrix button in AllCapacitorsDesigner');

    const addBranchBtn = findButtonByText(host, 'Add Parallel Branch');
    assert.ok(addBranchBtn, 'expected Add Parallel Branch button in AllCapacitorsDesigner');
    const branchRowsBefore = host.querySelectorAll('tbody tr').length;
    await act(async () => {
      addBranchBtn.click();
    });
    await flushAsync(30);
    const branchRowsAfter = host.querySelectorAll('tbody tr').length;
    assert.ok(branchRowsAfter >= branchRowsBefore + 1, 'Add Branch should insert a capacitor branch row');
    await act(async () => {
      autoSolveHybBtn.click();
    });
    await flushAsync(30);

    // Exercise reorganized AllCapacitorsDesigner controls & sub-tabs
    const autoSolveAllBtn = findButtonByText(host, 'Auto-Solve All Unlocked');
    assert.ok(autoSolveAllBtn, 'expected Auto-Solve All Unlocked button in AllCapacitorsDesigner');
    const exportBomBtn = findButtonByText(host, 'Export BOM CSV');
    assert.ok(exportBomBtn, 'expected Export BOM CSV button in AllCapacitorsDesigner');

    const rippleTabBtn = findButtonByText(host, 'Ripple & |Z(f)|');
    assert.ok(rippleTabBtn, 'expected Ripple & |Z(f)| sub-tab');
    await act(async () => {
      rippleTabBtn.click();
    });
    await flushAsync(40);
    assert.ok((host.textContent || '').includes('Capacitive Ripple (ΔV_C)'), 'expected ripple decomposition readout');

    const thermalTabBtn = findButtonByText(host, 'Thermal, L10 & Balancing');
    assert.ok(thermalTabBtn, 'expected Thermal, L10 & Balancing sub-tab');
    await act(async () => {
      thermalTabBtn.click();
    });
    await flushAsync(40);
    assert.ok((host.textContent || '').includes('Recommended E24 R_bal'), 'expected balancing & bleeder calculator');

    const catalogTabBtn = findButtonByText(host, 'COTS Catalog');
    assert.ok(catalogTabBtn, 'expected COTS Catalog sub-tab');
    await act(async () => {
      catalogTabBtn.click();
    });
    await flushAsync(40);
    assert.ok((host.textContent || '').includes('+ Hybrid Branch'), 'expected + Hybrid Branch action on hybrid bus cap');

    const designTabBtn = findButtonByText(host, 'Design & Matrix');
    assert.ok(designTabBtn, 'expected Design & Matrix sub-tab');
    await act(async () => {
      designTabBtn.click();
    });
    await flushAsync(30);

    // Navigate to Passives & EMI -> EMI Filter & verify Auto-Solve EMI Caps + Lock buttons
    const emiTabBtn = findButtonByText(host, 'EMI Filter');
    assert.ok(emiTabBtn, 'expected EMI Filter sub-tab');
    await act(async () => {
      emiTabBtn.click();
    });
    await flushAsync(150);
    assert.equal(host.querySelector('[role="alert"]'), null, 'EMI Filter lazy load must not trip ErrorBoundary');
    const autoEmiBtn = findButtonByText(host, 'Auto-Solve EMI Caps (Unlocked)');
    assert.ok(autoEmiBtn, 'expected Auto-Solve EMI Caps (Unlocked) button in EmiFilterDesignAssistant');
    await act(async () => {
      autoEmiBtn.click();
    });
    await flushAsync(30);

    // Return to Capacitors -> Output & Bus Ripple Stress Lab
    await act(async () => {
      capTabBtn.click();
    });
    await flushAsync(80);

    // Switch to CapacitorBankAnalyzer ("Output & Bus Ripple Stress Lab") and exercise chart tabs
    const stressLabBtn = findButtonByText(host, 'Output & Bus Ripple Stress Lab');
    assert.ok(stressLabBtn, 'expected Output & Bus Ripple Stress Lab button');
    await act(async () => {
      stressLabBtn.click();
    });
    await flushAsync(150);

    assert.equal(host.querySelector('[role="alert"]'), null, 'CapacitorBankAnalyzer lazy load must not trip ErrorBoundary');
    assertAllButtonsAccessible(host, 'CapacitorBankAnalyzer');
    for (const tabLabel of ['RMS Ripple vs. Load', 'L10 Life vs. Temperature', 'Bank Impedance |Z(f)|']) {
      const tab = findButtonByText(host, tabLabel);
      assert.ok(tab, `expected segmented chart tab "${tabLabel}"`);
      await act(async () => {
        tab.click();
      });
    }

    // 4. Lazy-load AC-DC PFC Workbench and Small-Signal Lab
    const acdcBtn = findButtonByText(host, 'AC-DC PFC');
    assert.ok(acdcBtn, 'expected AC-DC PFC domain button');
    await act(async () => {
      acdcBtn.click();
    });
    await flushAsync(150);
    assert.equal(host.querySelector('[role="alert"]'), null, 'AC-DC Workbench lazy load must not trip ErrorBoundary');
    assertAllButtonsAccessible(host, 'AC-DC Workbench');

    const smallSignalBtn = findButtonByText(host, 'Small-Signal');
    assert.ok(smallSignalBtn, 'expected Small-Signal domain button');
    await act(async () => {
      smallSignalBtn.click();
    });
    await flushAsync(150);
    assert.equal(host.querySelector('[role="alert"]'), null, 'Small-Signal Lab lazy load must not trip ErrorBoundary');

    // 5. Open Lazy DesignReportModal via Report button
    await act(async () => {
      reportBtn.click();
    });
    for (let i = 0; i < 20; i++) {
      if (host.querySelector('[aria-label="Engineering Design Report Book"]')) break;
      await flushAsync(50);
    }
    assert.equal(host.querySelector('[role="alert"]'), null, 'DesignReportModal lazy load must not trip ErrorBoundary');
    const reportDialog = host.querySelector('[aria-label="Engineering Design Report Book"]');
    assert.ok(reportDialog, 'expected lazy DesignReportModal dialog to appear after clicking Report');
    assert.ok(
      (reportDialog.textContent || '').includes('Engineering Design Book'),
      'expected DesignReportModal heading text'
    );
    assertAllButtonsAccessible(reportDialog, 'DesignReportModal');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('2-Stage Link/Unlink restores standalone specs on disconnect, and Optimize permanently fixes Danger alerts across disconnect/reconnect', async () => {
    window.localStorage.clear();
    window.localStorage.setItem('pe-studio-theme-mode', 'light');
    document.documentElement.classList.remove('dark');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(App));
    });
    await flushAsync(80);

    const getDangerCount = () => {
      const btn = host.querySelector('button[title*="Critical danger alerts"]');
      return Number((btn?.textContent || '').replace(/\D+/g, '') || '0');
    };

    // 0. Baseline before linking: 0 Danger alerts
    assert.equal(getDangerCount(), 0, 'baseline should start with 0 Danger alerts');

    // 1. Click "Link Stages" -> links Bus V (320V min hold-up) + Load P, triggering PCMC low-line Danger alert
    const linkBtn = findButtonByText(host, 'Link Stages');
    assert.ok(linkBtn, 'expected Link Stages button');
    await act(async () => {
      linkBtn.click();
    });
    await flushAsync(150);

    assert.ok(findButtonByText(host, 'Stages Linked'), 'button should reflect Stages Linked state');
    assert.equal(getDangerCount(), 1, 'linking 320V hold-up into 360V DC-DC should surface the PCMC slope Danger alert');
    assert.ok((host.textContent || '').includes('STAGES LINKED (BUS + LOAD)'));

    // Verify no duplicate "Same MCU" toggle inside CombinedSystemSchematicView when embedded
    const sameMcuButtons = Array.from(host.querySelectorAll('button')).filter(
      (b) => (b.textContent || '').trim() === 'Same MCU'
    );
    assert.equal(sameMcuButtons.length, 1, 'should only render one Same MCU toggle in 2-Stage View');

    // 2. Disconnect without fixing -> standalone Vin_min_V (360V) restores and Danger alert clears
    const linkedBtn = findButtonByText(host, 'Stages Linked');
    assert.ok(linkedBtn);
    await act(async () => {
      linkedBtn.click();
    });
    await flushAsync(80);
    assert.equal(getDangerCount(), 0, 'disconnecting must restore pre-link standalone Vin_min_V and clear the Danger alert');

    // 3. Reconnect, then click Optimize -> must genuinely fix slopeFactor_mc (keeping Vin_min_V=320V)
    const linkBtnAgain = findButtonByText(host, 'Link Stages');
    assert.ok(linkBtnAgain);
    await act(async () => {
      linkBtnAgain.click();
    });
    await flushAsync(80);
    assert.equal(getDangerCount(), 1);

    const optimizeBtn = findButtonByText(host, 'Optimize');
    assert.ok(optimizeBtn, 'expected Optimize button');
    await act(async () => {
      optimizeBtn.click();
    });
    await flushAsync(120);
    assert.equal(getDangerCount(), 0, 'Optimize must resolve the Danger alert while keeping linked 320V Vin_min_V');

    // 4. Disconnect and reconnect again -> Danger alert MUST NOT come back
    const linkedAfterOpt = findButtonByText(host, 'Stages Linked');
    assert.ok(linkedAfterOpt);
    await act(async () => {
      linkedAfterOpt.click();
    });
    await flushAsync(60);
    const linkBtnThird = findButtonByText(host, 'Link Stages');
    assert.ok(linkBtnThird);
    await act(async () => {
      linkBtnThird.click();
    });
    await flushAsync(80);
    assert.equal(getDangerCount(), 0, 'reconnecting after Optimize must remain at 0 Danger alerts');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('Switching DC-DC secondary rectification (SR <-> Diode) auto-selects secDeviceId when unlocked and strictly preserves it when locked', async () => {
    window.localStorage.clear();
    window.localStorage.setItem('pe-studio-theme-mode', 'light');
    window.history.replaceState(null, '', '/');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(App));
    });
    await flushAsync(150);

    // Open collapsible Parameters sidebar if collapsed in narrow/JSDOM viewport
    const openParamsBtn = host.querySelector('button[title="Open Parameters Panel"]') as HTMLButtonElement | null;
    if (openParamsBtn) {
      await act(async () => {
        openParamsBtn.click();
      });
      await flushAsync(60);
    }

    // Verify SR2/SR4 vertical drain-contact wires terminate flush at y=242 in sync-fet mode (no 3.3px gap)
    const hasLine = (x: number, y1: number, y2: number) =>
      Array.from(host.querySelectorAll('svg line')).some(
        (ln) =>
          ln.getAttribute('x1') === String(x) &&
          ln.getAttribute('x2') === String(x) &&
          ln.getAttribute('y1') === String(y1) &&
          ln.getAttribute('y2') === String(y2)
      );
    assert.ok(hasLine(685, 136, 242), 'SR2 drain wire must reach y=242 in sync-fet mode');
    assert.ok(hasLine(755, 136, 242), 'SR4 drain wire must reach y=242 in sync-fet mode');

    // Expand "Devices, Magnetics & Winding" sidebar section to inspect Secondary Rectifier & its lock
    const devSectionBtn = findButtonByText(host, 'Devices, Magnetics & Winding');
    assert.ok(devSectionBtn, 'expected Devices, Magnetics & Winding sidebar toggle');
    await act(async () => {
      devSectionBtn.click();
    });
    await flushAsync(60);

    const getSecSelect = () => {
      const selects = Array.from(host.querySelectorAll('select'));
      return selects.find((s) =>
        Array.from(s.options).some((o) => o.value === 'IPP110N20N3') &&
        Array.from(s.options).some((o) => o.value === 'C4D20120D')
      );
    };

    const secSelect = getSecSelect();
    assert.ok(secSelect, 'expected Secondary Rectifier <select> in DC-DC Workbench');
    const getSecValue = () => getSecSelect()!.value;
    assert.equal(getSecValue(), 'IPP110N20N3', 'default sync-fet preset uses IPP110N20N3');

    // 1. Unlocked: switch to Schottky Diode -> secDeviceId must auto-switch to a SiC Schottky diode
    const diodeBtn = findButtonByText(host, 'Schottky Diode');
    assert.ok(diodeBtn, 'expected Schottky Diode toggle button');
    await act(async () => {
      diodeBtn.click();
    });
    await flushAsync(80);
    assert.ok(
      getSecValue() === 'C4D20120D' || getSecValue() === 'STPSC10H065DY',
      `expected auto-selected SiC Schottky diode, got ${getSecValue()}`
    );

    // 2. Unlocked: switch back to Sync MOSFET (SR) -> secDeviceId must auto-switch back to an SR MOSFET
    const srBtn = findButtonByText(host, 'Sync MOSFET (SR)');
    assert.ok(srBtn, 'expected Sync MOSFET (SR) toggle button');
    await act(async () => {
      srBtn.click();
    });
    await flushAsync(80);
    assert.notEqual(getSecValue(), 'C4D20120D');
    assert.notEqual(getSecValue(), 'STPSC10H065DY');
    const selectedSrId = getSecValue();

    // 3. Lock Sec Device -> switching to Schottky Diode MUST NOT change secDeviceId
    const lockSecBtn = host.querySelector('button[aria-label="Lock Sec Device"]') as HTMLButtonElement | null;
    assert.ok(lockSecBtn, 'expected Lock Sec Device button');
    await act(async () => {
      lockSecBtn.click();
    });
    await flushAsync(40);
    assert.ok(host.querySelector('button[aria-label="Unlock Sec Device"]'), 'Sec Device should now be locked');

    await act(async () => {
      diodeBtn.click();
    });
    await flushAsync(80);
    assert.equal(getSecValue(), selectedSrId, 'Locked Sec Device must NEVER be changed when switching rectMode');

    // 4. Output Voltage Ripple Limit (ΔVout max %) lock toggle and live ΔVout Result readout
    const ctrlSectionBtn = findButtonByText(host, 'Control, Gate Drive & Thermal');
    assert.ok(ctrlSectionBtn, 'expected Control, Gate Drive & Thermal accordion button');
    await act(async () => {
      ctrlSectionBtn.click();
    });
    await flushAsync(40);
    const rippleReadout = host.querySelector('[data-testid="dcdc-vout-ripple-result"]');
    assert.ok(rippleReadout, 'expected live ΔVout Result readout in DC-DC Workbench');
    assert.ok(rippleReadout.textContent?.includes('mVpp'), `expected mVpp unit in readout, got ${rippleReadout.textContent}`);
    const lockRippleBtn = host.querySelector('button[aria-label="Unlock Vout ripple limit"], button[aria-label="Lock Vout ripple limit"]');
    assert.ok(lockRippleBtn, 'expected lock/unlock button for Vout ripple limit');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('Displays actual chosen semiconductor part numbers, Sec RCD Clamp, Active Clamp, and conditional RC snubber on the live circuit schematic', async () => {
    window.history.replaceState(null, '', '/');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<App />);
    });
    await flushAsync(200);

    const openParamsBtn = host.querySelector('button[title="Open Parameters Panel"]') as HTMLButtonElement | null;
    if (openParamsBtn) {
      await act(async () => {
        openParamsBtn.click();
      });
      await flushAsync(60);
    }

    const getSvgText = () =>
      Array.from(host.querySelectorAll('svg text'))
        .map((t) => t.textContent || '')
        .join(' | ');

    // 1. Default DC-DC schematic displays actual chosen priDevice & secDevice part numbers, plus Pri Dc1/Dc2 & default RC snubber
    let svgText = getSvgText();
    assert.ok(svgText.includes('C3M0032120K') || svgText.includes('IMZA65R027M1H'), `expected actual priDevice ID in schematic SVG, got snippet: ${svgText.slice(0, 200)}`);
    assert.ok(svgText.includes('IPP110N20N3'), 'expected actual secDevice ID IPP110N20N3 in schematic SVG');
    assert.ok(svgText.includes('Dc1') && svgText.includes('Cs='), 'default pri-diode-clamp preset enables both Dc1/Dc2 and RC snubber');

    // 2. Enabling Secondary Coil RCD Clamp while keeping Pri Dc1/Dc2 active draws BOTH Dc1/Dc2 AND Drcd/Rrcd/Crcd simultaneously
    const secRcdCheckbox = Array.from(host.querySelectorAll('label')).find((l) =>
      (l.textContent || '').includes('Secondary Coil RCD Clamp')
    )?.querySelector('input[type="checkbox"]') as HTMLInputElement | undefined;
    assert.ok(secRcdCheckbox, 'expected Secondary Coil RCD Clamp checkbox');
    await act(async () => {
      secRcdCheckbox.click();
    });
    await flushAsync(80);
    svgText = getSvgText();
    assert.ok(svgText.includes('Dc1') && svgText.includes('Drcd') && svgText.includes('Rrcd=') && svgText.includes('Crcd='), 'expected BOTH Pri Dc1/Dc2 and Sec RCD Clamp active at the same time on schematic');

    // 3. Unchecking Secondary RC Snubber removes Cs= / Rs from the schematic (leaving RCD clamp only)
    const snubCheckbox = Array.from(host.querySelectorAll('label')).find((l) =>
      (l.textContent || '').includes('Secondary RC Snubber')
    )?.querySelector('input[type="checkbox"]') as HTMLInputElement | undefined;
    assert.ok(snubCheckbox, 'expected Secondary RC Snubber checkbox');
    assert.equal(snubCheckbox.checked, true, 'Secondary RC Snubber checkbox must reflect active default snubber');
    await act(async () => {
      snubCheckbox.click();
    });
    await flushAsync(80);
    svgText = getSvgText();
    assert.ok(!svgText.includes('Cs='), 'unchecking Secondary RC Snubber must remove Cs= from schematic');
    assert.ok(svgText.includes('Drcd') && svgText.includes('Dc1'), 'Pri Dc1/Dc2 and Sec RCD Clamp remain on schematic after removing RC snubber');

    // Re-checking Secondary RC Snubber puts Cs= back on the schematic
    await act(async () => {
      snubCheckbox.click();
    });
    await flushAsync(80);
    svgText = getSvgText();
    assert.ok(svgText.includes('Cs='), 're-checking Secondary RC Snubber must put Cs= back on schematic');

    // 4. Switching to Active Clamp draws wired Qcl + Ccl
    const activeClampBtn = findButtonByText(host, 'Active Clamp');
    assert.ok(activeClampBtn, 'expected Active Clamp button');
    await act(async () => {
      activeClampBtn.click();
    });
    await flushAsync(80);
    svgText = getSvgText();
    assert.ok(svgText.includes('Qcl') && svgText.includes('Ccl'), 'expected wired Qcl/Ccl on schematic when Active Clamp is active');

    // 5. Switching rectMode to Schottky Diode then back to Sync MOSFET updates the SVG schematic component label cleanly
    const diodeBtn = findButtonByText(host, 'Schottky Diode');
    const srBtn = findButtonByText(host, 'Sync MOSFET (SR)');
    assert.ok(diodeBtn && srBtn);
    await act(async () => {
      diodeBtn.click();
    });
    await flushAsync(80);
    svgText = getSvgText();
    assert.ok(svgText.includes('C4D20120D') || svgText.includes('STPSC10H065DY'), 'expected auto-selected SiC Schottky diode label on schematic SVG');

    await act(async () => {
      srBtn.click();
    });
    await flushAsync(80);
    svgText = getSvgText();
    assert.ok(!svgText.includes('C4D20120D'), 'expected SR MOSFET label on schematic SVG after switching back to Sync MOSFET (SR)');

    // 6. Verify DcDcSchematicSvg uses widened 1205px viewBox, displays Cblk in series with Llk, and stacks headers without clipping
    const dcdcSvgEl = host.querySelector('svg[viewBox="0 0 1205 510"]');
    assert.ok(dcdcSvgEl, 'expected widened 1205x510 DC-DC schematic SVG viewBox to prevent load label clipping');
    assert.ok((dcdcSvgEl.textContent || '').includes('Cblk='), 'expected PSFB schematic SVG to display series DC-blocking capacitor Cblk');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('Enforces strict Auto-solve Off & Lock isolation across DC-DC and AC-DC field edits', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    let dcdcState = { ...DCDC_PRESETS[0].state };
    let acdcState = { ...ACDC_PRESETS[0].state };
    let solverApi: ReturnType<typeof useDesignSolver> | null = null;

    function Harness() {
      const ctx = useDesignSolver();
      solverApi = ctx;
      return null;
    }

    function Wrapper() {
      const [dc, setDc] = React.useState(DCDC_PRESETS[0].state);
      const [ac, setAc] = React.useState(ACDC_PRESETS[0].state);
      dcdcState = dc;
      acdcState = ac;
      return (
        <DesignSolverProvider
          dcdcState={dc}
          setDcdcState={setDc}
          acdcState={ac}
          setAcdcState={setAc}
        >
          <Harness />
        </DesignSolverProvider>
      );
    }

    await act(async () => {
      root.render(React.createElement(Wrapper));
    });
    await flushAsync(40);
    assert.ok(solverApi, 'expected solver context');

    // 1. Turn Auto-solve OFF on both DC-DC and AC-DC
    await act(async () => {
      solverApi!.setDcdcAutoOpt(false);
      solverApi!.setAcdcAutoOpt(false);
    });
    await flushAsync(20);

    const dcBefore = { ...dcdcState };
    // Edit Vout_V, Np_turns, turnsRatio_n, rectMode while Auto-solve is Off
    await act(async () => {
      solverApi!.setDcdcField('Vout_V', 67.2);
    });
    await act(async () => {
      solverApi!.setDcdcField('Np_turns', 43);
    });
    await act(async () => {
      solverApi!.setDcdcField('turnsRatio_n', 4.8);
    });
    await act(async () => {
      solverApi!.setDcdcField('rectMode', 'schottky-diode');
    });
    await flushAsync(30);

    assert.equal(dcdcState.Vout_V, 67.2);
    assert.equal(dcdcState.Np_turns, 43, 'Auto-solve Off must NOT alter Np_turns on turnsRatio_n edit');
    assert.equal(dcdcState.Ns_turns, dcBefore.Ns_turns, 'Auto-solve Off must NOT alter Ns_turns');
    assert.equal(dcdcState.turnsRatio_n, 4.8, 'Auto-solve Off must NOT overwrite turnsRatio_n on Np_turns edit');
    assert.equal(dcdcState.secDeviceId, dcBefore.secDeviceId, 'Auto-solve Off must NOT auto-switch secDeviceId on rectMode edit');
    assert.equal(dcdcState.Llk_uH, dcBefore.Llk_uH, 'Auto-solve Off must NOT alter Llk_uH');
    assert.equal(dcdcState.Co_uF, dcBefore.Co_uF, 'Auto-solve Off must NOT alter Co_uF');
    assert.equal(dcdcState.coreId, dcBefore.coreId, 'Auto-solve Off must NOT alter coreId');

    const acBefore = { ...acdcState };
    await act(async () => {
      solverApi!.setAcdcField('Pout_W', 1200);
    });
    await flushAsync(20);
    assert.equal(acdcState.Pout_W, 1200);
    assert.equal(acdcState.Lpfc_uH, acBefore.Lpfc_uH, 'AC-DC Auto-solve Off must NOT alter Lpfc_uH');
    assert.equal(acdcState.Cdc_uF, acBefore.Cdc_uF, 'AC-DC Auto-solve Off must NOT alter Cdc_uF');

    // 2. Turn Auto-solve ON, lock turnsRatio_n & Co_uF -> editing Np_turns or Pout_W preserves locked fields while updating unlocked fields
    await act(async () => {
      solverApi!.setDcdcAutoOpt(true);
      if (!solverApi!.dcdcLocked.turnsRatio_n) solverApi!.toggleDcdcLock('turnsRatio_n');
      if (!solverApi!.dcdcLocked.Co_uF) solverApi!.toggleDcdcLock('Co_uF');
    });
    await flushAsync(20);

    await act(async () => {
      solverApi!.setDcdcField('Pout_W', 2500);
    });
    await flushAsync(30);
    assert.equal(dcdcState.Pout_W, 2500);
    assert.equal(dcdcState.turnsRatio_n, 4.8, 'Locked turnsRatio_n must remain fixed when Auto-solve is On');
    assert.equal(dcdcState.Co_uF, dcBefore.Co_uF, 'Locked Co_uF must remain fixed when Auto-solve is On');
    assert.notEqual(dcdcState.secDeviceId, dcBefore.secDeviceId, 'Unlocked secDeviceId should recalculate when Auto-solve is On');

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('Exposes Battery Charger CC/CV controls and editable ΔIout max (%) ripple limit in DC-DC Workbench', async () => {
    window.history.replaceState(null, '', '/');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<App />);
    });
    await flushAsync(200);

    // 1. Toggle Battery Charger (CC / CV Window) ON -> Vout,min / Vout,max / Ichg,max & envelope card appear
    const chgToggle = host.querySelector('[data-testid="dcdc-battery-charger-toggle"]') as HTMLInputElement | null;
    assert.ok(chgToggle, 'expected Battery Charger toggle checkbox');
    assert.equal(host.querySelector('[data-testid="dcdc-vout-min-input"]'), null, 'Vout,min hidden until Battery Charger enabled');

    await act(async () => {
      chgToggle.click();
    });
    await flushAsync(120);

    assert.ok(host.querySelector('[data-testid="dcdc-vout-min-input"]'), 'Vout,min input must appear when Battery Charger enabled');
    assert.ok(host.querySelector('[data-testid="dcdc-vout-max-input"]'), 'Vout,max input must appear when Battery Charger enabled');
    assert.ok(host.querySelector('[data-testid="dcdc-iout-max-input"]'), 'Ichg,max input must appear when Battery Charger enabled');
    const envCard = host.querySelector('[data-testid="dcdc-charger-envelope-card"]');
    assert.ok(envCard, 'Battery Charger CC/CV operating window table must render on schematic tab');

    // 2. Expand Control, Gate Drive & Thermal and verify ΔIout max (%) + ΔIout Result live PASS/HIGH
    const ctrlBtn = findButtonByText(host, 'Control, Gate Drive & Thermal');
    assert.ok(ctrlBtn, 'expected Control, Gate Drive & Thermal section');
    await act(async () => {
      ctrlBtn.click();
    });
    await flushAsync(60);

    const iRipInput = host.querySelector('[data-testid="dcdc-iout-ripple-limit-input"]') as HTMLInputElement | null;
    const iRipRes = host.querySelector('[data-testid="dcdc-iout-ripple-result"]');
    assert.ok(iRipInput && iRipRes, 'expected ΔIout max (%) input and ΔIout Result readout');
    assert.ok(iRipRes.textContent?.includes('App'), `expected App unit in ΔIout Result, got ${iRipRes.textContent}`);

    // Lock Lo so setting a tight 3% ΔIout max (%) triggers HIGH instead of auto-sizing Lo upward
    const lockLoBtn = host.querySelector('button[aria-label="Lock Lo"]') as HTMLButtonElement | null;
    assert.ok(lockLoBtn, 'expected Lock Lo button');
    await act(async () => {
      lockLoBtn.click();
    });
    await flushAsync(40);

    const setInputValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setInputValue.call(iRipInput, '3');
      iRipInput.dispatchEvent(new window.Event('input', { bubbles: true }));
      iRipInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await flushAsync(120);

    const highBadge = iRipRes.parentElement?.textContent || '';
    assert.ok(highBadge.includes('HIGH'), `expected HIGH badge at 3% ΔIout limit with locked Lo, got ${highBadge}`);

    await act(async () => {
      setInputValue.call(iRipInput, '25');
      iRipInput.dispatchEvent(new window.Event('input', { bubbles: true }));
      iRipInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await flushAsync(120);
    const passBadge = iRipRes.parentElement?.textContent || '';
    assert.ok(passBadge.includes('PASS'), `expected PASS badge at 25% ΔIout limit, got ${passBadge}`);

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});
