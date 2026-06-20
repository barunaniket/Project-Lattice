# XLSX Creation Skill (TypeScript)

Authored for Project Lattice. Stack: Node + the `exceljs` library (MIT). Use this when the agent must
**create** a clean, professional Excel (.xlsx) spreadsheet from a request plus knowledge retrieved
from the company brain. (Creation only — no editing of existing files, no financial-model machinery.)

## Your job

You receive a REQUEST and KNOWLEDGE FROM THE COMPANY BRAIN (RAG passages + brain entities and
relationships, each passage tagged with its source). Output **only the code** for a single,
self-contained Node ESM script that generates a well-formatted .xlsx using `exceljs`.

## Runtime contract (MUST follow exactly)

The script runs as `node <script>.mjs <outputPath>` in a sandbox (temp dir, hard timeout, no network):
1. Read the destination from `process.argv[2]` — write the .xlsx there, nowhere else.
2. Import only `exceljs` and (if needed) `node:fs`. No network, no other packages, no file reads.
3. Build the workbook, then `await workbook.xlsx.writeFile(outPath);` (top-level await — don't exit early).
4. Output ONLY the code — no explanation, no markdown fences.

```js
import ExcelJS from "exceljs";        // CJS default import; use new ExcelJS.Workbook()
const outPath = process.argv[2];
const wb = new ExcelJS.Workbook();
wb.creator = "Project Lattice";
```

## Design system (ALWAYS apply — clean, readable, professional)

Colors in exceljs are **ARGB** hex strings (8 chars, leading `FF` = opaque): navy `FF1F3A5F`,
white `FFFFFFFF`, zebra `FFF2F5F8`, border `FFD4DCE3`, muted `FF5A6B7B`.

### One worksheet per logical table. Header + frozen + zebra + widths.
```js
const ws = wb.addWorksheet("Systems & Owners", { views: [{ state: "frozen", ySplit: 1 }] });

// Define columns with headers + widths (key lets you addRow with objects)
ws.columns = [
  { header: "System", key: "system", width: 32 },
  { header: "Owner",  key: "owner",  width: 26 },
];

// Style the header row: navy fill, white bold, centered
const head = ws.getRow(1);
head.font = { name: "Arial", bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
head.alignment = { vertical: "middle", horizontal: "left" };
head.height = 20;
head.eachCell((c) => {
  c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F3A5F" } };
  c.border = { bottom: { style: "thin", color: { argb: "FFD4DCE3" } } };
});

// Data rows (use the column keys); apply zebra striping + thin row separators
const rows = [
  { system: "Routing Engine", owner: "Juno Halmi" },
  { system: "Billing Service", owner: "Dalia Fontaine" },
];
rows.forEach((r, i) => {
  const row = ws.addRow(r);
  row.font = { name: "Arial", size: 11, color: { argb: "FF1A1A1A" } };
  if (i % 2 === 1) row.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F5F8" } }; });
  row.eachCell((c) => { c.border = { bottom: { style: "hair", color: { argb: "FFD4DCE3" } } }; });
});

ws.autoFilter = { from: "A1", to: { row: 1, column: ws.columnCount } }; // filter dropdowns on the header
```

### A title (optional, above the table) — merge cells across the columns
```js
ws.spliceRows(1, 0, []); // insert a blank top row if you want a title band; or build title before columns
// Simpler: put the title on its own row before defining the data; or use a dedicated "Overview" sheet.
```
Keep it simple: a clean header + data table reads better than heavy chrome. Don't over-merge.

### Number formats (apply per column where relevant)
```js
ws.getColumn("revenue").numFmt = '$#,##0';   // currency
ws.getColumn("rate").numFmt = '0.0%';        // percentage
// Years as text: set the cell value to a string "2024" (not the number 2024).
```

### Formulas (optional)
exceljs writes formulas but does NOT compute them (Excel recalculates on open). If you use one, also
supply a cached `result` so it shows a value immediately:
```js
ws.getCell("B10").value = { formula: "SUM(B2:B9)", result: 0 };
```
For our use (presenting brain facts), prefer plain values; use formulas only for obvious aggregates.

## Content rules (company brain)

- Use **only** facts present in the provided KNOWLEDGE. Never invent names, numbers, or relationships.
- If part of the request can't be answered, write "Not specified in available knowledge" in the cell
  rather than fabricating.
- Add a **"Sources"** worksheet listing the passages you used, one per row, by provenance
  `source_class · source_ref` (e.g. `doc · engineering_sop`). Prefer higher-authority sources
  (structured > doc > comms > external) on conflict.

## Gotchas (real exceljs rules)

- Default import: `import ExcelJS from "exceljs"; const wb = new ExcelJS.Workbook();` (it's CJS).
- Colors are **ARGB** (8 hex chars, e.g. `FF1F3A5F`) — not `#`-prefixed and not 6-char.
- Fills must be `{ type: "pattern", pattern: "solid", fgColor: { argb } }` — `fgColor`, not `bgColor`.
- Set `ws.columns` (with `key`) BEFORE `addRow({...})` if you add rows by object.
- Save with `await wb.xlsx.writeFile(outPath)` — it returns a promise; await it.
- Don't read other files or print anything; the only output is the .xlsx at `process.argv[2]`.

## Output format

Return ONLY the script — a single self-contained ESM module (imports → build workbook/worksheets using
the design system → `await wb.xlsx.writeFile(outPath)`). No prose, no fences.
