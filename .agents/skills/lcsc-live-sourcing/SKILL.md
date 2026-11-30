---
name: lcsc-live-sourcing
description: Zero-auth live LCSC and JLCPCB component search, real-time stock/pricing enrichment, datasheet PDF & parametric parsing, BOM validation, and server proxy rate-limit hygiene.
sources:
  - https://github.com/tscircuit/jlcsearch
  - https://docs.tscircuit.com/web-apis/jlcsearch-api
  - https://github.com/aklofas/kicad-happy/blob/main/skills/kicad/SKILL.md
  - https://github.com/hashgraph-online/awesome-codex-plugins/blob/main/plugins/aklofas/kicad-happy/skills/lcsc/SKILL.md
  - https://github.com/hashgraph-online/awesome-codex-plugins/blob/main/plugins/aklofas/kicad-happy/skills/jlcpcb/SKILL.md
  - https://github.com/hashgraph-online/awesome-codex-plugins/blob/main/plugins/aklofas/kicad-happy/skills/bom/SKILL.md
---

# LCSC & JLCPCB Live Sourcing Skill

Target modules: `server.ts` (`/api/component-search`), `src/components/ComponentSearchDrawer.tsx`, `src/data/databases.ts`, `src/data/passiveDatabase.ts`.

## 1. Zero-Auth Live API Architecture
Never require an LLM API key just to search LCSC parts, check stock, or fetch pricing! Always proxy live requests through `server.ts` to avoid browser CORS, apply rate-limit spacing (`>= 300–500 ms` between upstream calls), sanitize timeouts, and cache responses.

### A. Keyword & Parametric Discovery (`jlcsearch.tscircuit.com`)
- **General Search**: `GET https://jlcsearch.tscircuit.com/api/search?q=<query>&limit=25`
  - Returns `{"components": [{ lcsc, mfr, package, is_basic, is_preferred, description, stock, price }]}`.
  - Note (`2026-09+` format): `full=true` no longer returns an `extra` block; `lcsc` is numeric (prepend `"C"` for `Cxxxxx`).
- **Category Parametric Endpoints** (`{"<category>": [...]}` with `price1`, `in_stock`, `package`, `is_basic`, `is_preferred`, and JSON-stringified `attributes`):
  - `/mosfets/list.json` (or `/transistors/list.json`)
  - `/capacitors/list.json`
  - `/resistors/list.json`
  - `/inductors/list.json`
  - `/diodes/list.json`
  - `/voltage_regulators/list.json`
  - `/microcontrollers/list.json`

### B. Direct LCSC Product Enrichment (`wmsc.lcsc.com`)
For exact `Cxxxxx` lookup, manufacturer name, full price-break ladder, datasheet PDF, and parametric attributes:
- `GET https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=C2904521`
- Key `result` fields:
  - `productCode` (`C2904521`), `productModel` (MPN), `brandNameEn` (Manufacturer), `encapStandard` (Package)
  - `pdfUrl` (Direct datasheet PDF URL on `wmsc.lcsc.com`)
  - `stockNumber` (Live stock), `productPriceList[]` (`ladder` min qty, `usdPrice`)
  - `paramVOList[]` (`paramNameEn`, `paramValueEn` — parse `Vds`, `Id`, `Rds(on)`, `Qg`, `Coss`, `Vsd`, `RthJC`, `Capacitance`, `Voltage Rated`, `Dielectric`, `Ripple Current`, `ESR`)

## 2. JLCPCB Assembly Rules & BOM Validation
- **Basic Part**: `is_basic === true` -> pre-loaded on pick-and-place, **$0 feeder fee**.
- **Preferred Extended**: `is_preferred === true` -> discounted/preferred extended tier.
- **Extended Part**: `$3.00` unique feeder setup fee per BOM line item (economic vs standard assembly rules).
- **Mandatory JLCPCB BOM CSV Headers**: `Comment`, `Designator`, `Footprint`, `LCSC Part #` (exact header spelling).
- **Power-Stage Sanity Gates**: Flag out-of-stock parts (`stock === 0`), warn on Class-II MLCCs (`X5R/X7R`) under high DC bias when `X7T/Film/C0G` is needed, and map package thermal limits (`TO-247-4`, `TOLL`, `TO-220`, `D2PAK`) accurately.

## 3. Hybrid AI Datasheet Enrichment (Optional Enhancement)
Only invoke an LLM when a selected LCSC MOSFET/diode lacks dynamic switching parameters (`Coss_er_pF`, `Coss_tr_pF`, `Qrr_nC`, `Qgd_nC`, `Rg_int_Ohm`, `tr_ns`, `tf_ns`) in `paramVOList`, passing the retrieved `pdfUrl`/attributes so no part numbers, stock counts, or datasheet limits are ever hallucinated.
