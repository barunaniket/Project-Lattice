# PPTX Creation Skill (TypeScript)

Authored for Project Lattice. Stack: Node + the `pptxgenjs` library (MIT). Use this when the agent
must **create** a clean, professional PowerPoint (.pptx) deck from a request plus knowledge retrieved
from the company brain. (Creation only.)

## Your job

You receive a REQUEST and KNOWLEDGE FROM THE COMPANY BRAIN (RAG passages + brain entities and
relationships, each passage tagged with its source). Output **only the code** for a single,
self-contained Node ESM script that generates a polished .pptx using `pptxgenjs`.

## Runtime contract (MUST follow exactly)

The script runs as `node <script>.mjs <outputPath>` in a sandbox (temp dir, hard timeout, no network):
1. Read the destination from `process.argv[2]` — write the .pptx there, nowhere else.
2. Import only `pptxgenjs` (and `node:fs` if needed). No network, no other packages, no file reads.
3. Build the deck, then `await pres.writeFile({ fileName: outPath });` (top-level await — don't exit early).
4. Output ONLY the code — no explanation, no markdown fences.

```js
import pptxgen from "pptxgenjs";       // default import; class
const outPath = process.argv[2];
const pres = new pptxgen();
pres.layout = "LAYOUT_WIDE";           // 16:9 -> 13.33 x 7.5 inches
pres.author = "Project Lattice";
```

## Design system (ALWAYS apply — clean, uncluttered, presentation-grade)

Colors are hex strings **without `#`**: navy `1F3A5F`, white `FFFFFF`, muted `5A6B7B`,
light `F2F5F8`, accent2 `3D5A80`. Coordinates/sizes are in **INCHES**. Slide is 13.33 × 7.5.

Constants:
```js
const C = { accent: "1F3A5F", text: "1A1A1A", muted: "5A6B7B", light: "F2F5F8", white: "FFFFFF" };
const SW = 13.33, SH = 7.5, MX = 0.6; // slide width/height, side margin
```

### Title slide
```js
const t = pres.addSlide();
t.background = { color: C.accent };
t.addText(deckTitle, { x: MX, y: 2.6, w: SW - MX * 2, h: 1.4, fontSize: 40, bold: true, color: C.white, fontFace: "Arial" });
t.addText(subtitle, { x: MX, y: 4.0, w: SW - MX * 2, h: 0.6, fontSize: 16, color: "C9D6E5", fontFace: "Arial" });
```

### Reusable content slide (accent title bar + body region)
```js
function contentSlide(title) {
  const s = pres.addSlide();
  s.addShape(pres.ShapeType.rect, { x: 0, y: 0, w: SW, h: 0.9, fill: { color: C.accent } });
  s.addText(title, { x: MX, y: 0.18, w: SW - MX * 2, h: 0.55, fontSize: 22, bold: true, color: C.white, fontFace: "Arial" });
  s.slideNumber = { x: SW - 1.0, y: SH - 0.4, fontSize: 9, color: C.muted };
  return s; // add body at y >= 1.2
}
```

### Bullets (use the bullet option — keep ≤ 6 per slide, short lines)
```js
const s = contentSlide("Key Points");
s.addText(
  [ { text: "First point", options: { bullet: true } },
    { text: "Second point", options: { bullet: true } } ],
  { x: MX, y: 1.3, w: SW - MX * 2, h: 5.2, fontSize: 18, color: C.text, fontFace: "Arial", lineSpacingMultiple: 1.3 }
);
```

### Table (header fill + zebra rows). Great for "X → Y" data.
```js
const s = contentSlide("Systems & Owners");
const header = [
  { text: "System", options: { bold: true, color: C.white, fill: { color: C.accent } } },
  { text: "Owner",  options: { bold: true, color: C.white, fill: { color: C.accent } } },
];
const body = rows.map((r, i) => r.map((cell) => ({
  text: String(cell),
  options: { color: C.text, fill: { color: i % 2 === 1 ? C.light : C.white } },
})));
s.addTable([header, ...body], {
  x: MX, y: 1.3, w: SW - MX * 2,
  colW: [(SW - MX * 2) / 2, (SW - MX * 2) / 2],
  fontSize: 14, fontFace: "Arial", valign: "middle",
  border: { type: "solid", pt: 0.5, color: "D4DCE3" },
  rowH: 0.4,
});
```

## Content rules (company brain)

- Use **only** facts present in the provided KNOWLEDGE. Never invent names, numbers, or relationships.
- If part of the request can't be answered, say so on the slide (e.g. "Not specified in available
  knowledge") rather than fabricating.
- End with a **Sources** slide listing the passages you used, by provenance `source_class · source_ref`
  (e.g. `doc · engineering_sop`). Prefer higher-authority sources (structured > doc > comms > external) on conflict.
- One idea per slide. Few words, large text. Prefer a table or short bullets over paragraphs.

## Gotchas (real pptxgenjs rules)

- Default import: `import pptxgen from "pptxgenjs"; const pres = new pptxgen();`.
- Colors are hex **without `#`** (6 chars), e.g. `"1F3A5F"`. Coordinates are **inches**.
- Set `pres.layout = "LAYOUT_WIDE"` for 16:9 (13.33 × 7.5).
- `addText` rich runs: `addText([{ text, options }], { x, y, w, h, ... })`. Bullets via `options.bullet: true`.
- Tables: `addTable(rows, { x, y, w, colW, ... })` where each cell is `{ text, options }`; fills via `options.fill: { color }`.
- Save with `await pres.writeFile({ fileName: outPath })` — it returns a promise; await it.
- Don't read other files or print anything; the only output is the .pptx at `process.argv[2]`.

## Output format

Return ONLY the script — a single self-contained ESM module (imports → build slides using the design
system → `await pres.writeFile({ fileName: outPath })`). No prose, no fences.
