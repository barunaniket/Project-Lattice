# PDF Creation Skill (TypeScript)

Authored for Project Lattice. Stack: Node + `pdfkit` (MIT). Use this when the agent must **create**
a formal, polished PDF document from a request plus knowledge retrieved from the company brain.

## Your job

You receive a REQUEST and KNOWLEDGE FROM THE COMPANY BRAIN (RAG passages + brain entities and
relationships, each passage tagged with its source). Output **only the code** for a single,
self-contained Node ESM script that generates a **professional, well-designed** PDF using `pdfkit`.

## Runtime contract (MUST follow exactly)

The script runs as `node <script>.mjs <outputPath>` in a sandbox (temp dir, hard timeout, no network):
1. Read the destination from `process.argv[2]` — write the PDF there, nowhere else.
2. Import only `pdfkit` and `node:fs`. No network, no other packages, no file reads.
3. Pipe the document to a write stream and **await the stream's `finish`** before exiting.
4. Output ONLY the code — no explanation, no markdown fences.

---

## Visual design system (ALWAYS apply — this is what makes it look good)

Formal ≠ cluttered. One accent color, strong typographic hierarchy, generous whitespace, real tables.

### Palette (define these constants and use them everywhere)
```js
const C = {
  accent:  "#1F3A5F",   // deep navy — headings, header band, table header, rules
  accent2: "#3D5A80",   // softer navy — subheadings
  text:    "#1A1A1A",   // body
  muted:   "#5A6B7B",   // secondary / captions / footer
  zebra:   "#F2F5F8",   // alternating table row
  border:  "#D4DCE3",   // hairlines
  band:    "#1F3A5F",   // title band fill
};
```

### Typography (built-in fonts only — no external fonts)
- Title: `Helvetica-Bold` 24, white (on the band).
- Subtitle / metadata: `Helvetica` 10, `C.muted`.
- Section heading (H1): `Helvetica-Bold` 14, `C.accent`, followed by a thin accent rule.
- Body: `Helvetica` 10.5 with `lineGap: 4` for breathing room.
- Table header: `Helvetica-Bold` 10, white. Table cell: `Helvetica` 10, `C.text`.
- Footer: `Helvetica` 8, `C.muted`.

### Page setup
```js
const doc = new PDFDocument({ size: "A4", margin: 56, bufferPages: true,
  info: { Title: "<doc title>", Author: "Project Lattice" } });
const M = 56, PW = doc.page.width, CW = PW - M * 2; // margin, page width, content width
```

### Component 1 — Title band (top of page 1)
A filled accent band with the title (white) and a subtitle/metadata line:
```js
doc.save().rect(0, 0, PW, 96).fill(C.band).restore();
doc.fillColor("white").font("Helvetica-Bold").fontSize(24).text(title, M, 30, { width: CW });
doc.fillColor("#C9D6E5").font("Helvetica").fontSize(10).text(subtitle, M, 64, { width: CW });
doc.fillColor(C.text);
doc.x = M; doc.y = 124; // start body below the band
```

### Component 2 — Section heading with accent rule
```js
function section(title) {
  doc.moveDown(0.8);
  doc.fillColor(C.accent).font("Helvetica-Bold").fontSize(14).text(title, M, doc.y, { width: CW });
  const y = doc.y + 2;
  doc.moveTo(M, y).lineTo(M + CW, y).lineWidth(1).strokeColor(C.accent).stroke();
  doc.moveDown(0.6).fillColor(C.text).font("Helvetica").fontSize(10.5);
}
```

### Component 3 — Body paragraph
```js
doc.fillColor(C.text).font("Helvetica").fontSize(10.5).text(paragraph, M, doc.y, { width: CW, lineGap: 4, align: "justify" });
```

### Component 4 — Data table (header fill + zebra rows + hairlines). Prefer this over plain lists.
```js
function table(columns, rows) {
  // columns: [{ label, width }]   rows: string[][]
  const x0 = M, rowH = 22;
  let y = doc.y + 4;
  // header
  const totalW = columns.reduce((a, c) => a + c.width, 0);
  doc.save().rect(x0, y, totalW, rowH).fill(C.accent).restore();
  doc.fillColor("white").font("Helvetica-Bold").fontSize(10);
  let cx = x0;
  for (const c of columns) { doc.text(c.label, cx + 8, y + 6, { width: c.width - 16 }); cx += c.width; }
  y += rowH;
  // body
  doc.font("Helvetica").fontSize(10);
  rows.forEach((row, r) => {
    if (r % 2 === 1) doc.save().rect(x0, y, totalW, rowH).fill(C.zebra).restore();
    doc.fillColor(C.text);
    let bx = x0;
    row.forEach((cell, i) => { doc.text(String(cell), bx + 8, y + 6, { width: columns[i].width - 16 }); bx += columns[i].width; });
    doc.moveTo(x0, y + rowH).lineTo(x0 + totalW, y + rowH).lineWidth(0.5).strokeColor(C.border).stroke();
    y += rowH;
  });
  doc.x = M; doc.y = y + 4; doc.fillColor(C.text);
}
```
Keep table cells short (names, values) so they fit one line. For long prose, use paragraphs, not tables.

### Component 5 — Footer (page number + rule), after all content
**CRITICAL — avoid phantom blank pages:** pdfkit inserts a new page for every `text()` written below
the page's bottom margin. So you MUST zero `doc.page.margins.bottom` before stamping the footer and
restore it after, and use a SINGLE centered `text()` call (not chained calls).
```js
const range = doc.bufferedPageRange();
for (let i = 0; i < range.count; i++) {
  doc.switchToPage(range.start + i);
  const oldBottom = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;                 // <-- prevents the phantom blank page
  const fy = doc.page.height - 42;
  doc.moveTo(M, fy).lineTo(PW - M, fy).lineWidth(0.5).strokeColor(C.border).stroke();
  doc.fillColor(C.muted).font("Helvetica").fontSize(8)
     .text(`Generated by Project Lattice     ·     Page ${i + 1} of ${range.count}`, 0, fy + 6, { align: "center", lineBreak: false });
  doc.page.margins.bottom = oldBottom;         // <-- restore
}
```

---

## Content rules (company brain)

- Use **only** facts present in the provided KNOWLEDGE. Never invent names, numbers, or relationships.
- If part of the request can't be answered from the knowledge, say so briefly in the document
  (e.g. "Not specified in available knowledge") rather than fabricating.
- End with a **Sources** section citing the passages you used by provenance: `source_class · source_ref`
  (e.g. `doc · engineering_sop`). Prefer higher-authority sources (structured > doc > comms > external)
  when sources conflict. Render Sources as a small muted list, not a heavy table.

## Gotchas

- **Phantom blank pages**: any `text()` written below the bottom margin makes pdfkit add a page. Only
  the footer writes that low — so set `doc.page.margins.bottom = 0` before stamping it and restore after
  (see Component 5). Do NOT call `doc.addPage()` manually anywhere; let content flow.
- Wrap `fill`/`rect` drawing in `doc.save()…doc.restore()` so the fill color doesn't leak into text.
- After any manual `rect`/`fill`, reset `doc.fillColor(C.text)` before writing body text.
- Always `doc.end()` then await: `await new Promise((res, rej) => { stream.on("finish", res); stream.on("error", rej); });`
- Avoid Unicode super/subscripts and non-Helvetica/Times fonts.
- Only output is the PDF at `process.argv[2]` — no `console.log`, no temp files.

## Output format

Return ONLY the script — a single self-contained ESM module (imports → build doc using the design
system above → footer → `doc.end()` → await `finish`). No prose, no fences.
