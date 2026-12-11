// Writes the file-preview fixtures next to this script: node make.mjs
// Small files made from code, so they can be rebuilt and reviewed. The
// office files are minimal (enough parts for mammoth, SheetJS and the
// pptx outline reader), not every part an office suite writes.
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import * as XLSX from "xlsx";

const out = (name, data) => writeFileSync(new URL(name, import.meta.url), data);

// --- PNG (RGBA) ---
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function png(w, h, pixel) {
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0, i = 0; y < h; y++) {
    raw[i++] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = pixel(x, y);
      raw[i++] = r;
      raw[i++] = g;
      raw[i++] = b;
      raw[i++] = a;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
/** An app icon: a rounded square with a ring, transparent around it. hue: the old (warm) or new (sage) version. */
function icon(size, [r, g, b]) {
  const rad = size * 0.22;
  const m = size * 0.1;
  return png(size, size, (x, y) => {
    const cx = Math.min(Math.max(x, m + rad), size - m - rad);
    const cy = Math.min(Math.max(y, m + rad), size - m - rad);
    const inside = (x - cx) ** 2 + (y - cy) ** 2 <= rad * rad && x >= m && x < size - m && y >= m && y < size - m;
    if (!inside) return [0, 0, 0, 0];
    const d = Math.hypot(x - size / 2, y - size / 2);
    if (d > size * 0.18 && d < size * 0.26) return [244, 246, 242, 255];
    return [r, g, b, 255];
  });
}
const iconNew = icon(512, [74, 104, 68]);
out("icon-512.png", iconNew);
out("icon-512-old.png", icon(256, [133, 87, 14]));

// --- SVG with a script and an onload handler: drawn through <img>, neither runs ---
out(
  "logo.svg",
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="240" height="240" onload="window.__svgRan=1">
  <script>window.__svgRan = 1</script>
  <rect x="10" y="10" width="100" height="100" rx="24" fill="#4a6844"/>
  <circle cx="60" cy="60" r="26" fill="none" stroke="#f4f6f2" stroke-width="10"/>
</svg>
`,
);

// --- PDF: two pages of text, hand-written with a correct xref ---
function pdf(pages) {
  const objs = [];
  const add = (s) => (objs.push(s), objs.length);
  const catalog = add("");
  const pagesId = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids = pages.map((lines, i) => {
    const text = lines.map((l, k) => `BT /F1 ${k === 0 ? 22 : 12} Tf 72 ${720 - k * 28} Td (${l}) Tj ET`).join("\n");
    const stream = `0.29 0.41 0.27 rg 72 760 468 6 re f\n0 0 0 rg\n${text}\nBT /F1 10 Tf 72 40 Td (Page ${i + 1} of ${pages.length}) Tj ET`;
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    return add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`);
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let body = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offs = [];
  objs.forEach((o, i) => {
    offs.push(Buffer.byteLength(body, "latin1"));
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
out(
  "guide.pdf",
  pdf([
    ["Release checklist", "1. Bump the protocol version when a change is incompatible.", "2. Run go vet on linux, windows and darwin.", "3. Run pnpm typecheck and pnpm test.", "4. Record new UI patterns in DESIGN.md."],
    ["Remote machines", "Linux and macOS only; Windows is a desktop host.", "The host daemon routes calls by machine.", "Files open on the machine they live on."],
  ]),
);

// --- WAV: half a second of a 440 Hz tone, 8 kHz mono 8-bit ---
{
  const rate = 8000;
  const n = rate / 2;
  const b = Buffer.alloc(44 + n);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(36 + n, 4);
  b.write("WAVEfmt ", 8, "latin1");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36, "latin1");
  b.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(60 * Math.sin((2 * Math.PI * 440 * i) / rate) * Math.min(1, (n - i) / 800));
  out("tone.wav", b);
}

// --- CSV / TSV ---
const rows = [["region", "month", "agents", "hours", "notes"]];
const regions = ["eu-west", "us-east", "ap-south"];
for (let i = 0; i < 24; i++) rows.push([regions[i % 3], `2026-${String((i % 12) + 1).padStart(2, "0")}`, String(3 + ((i * 7) % 11)), (12.5 + i * 1.75).toFixed(2), i === 4 ? 'quoted, with a comma and "quotes"' : ""]);
const csv = rows.map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\n") + "\n";
out("usage.csv", csv);
out("usage.tsv", rows.map((r) => r.join("\t")).join("\n") + "\n");

// --- Word (docx) ---
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const para = (text, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const docxXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
${para("Quarterly report", "Heading1")}
<w:p><w:r><w:t xml:space="preserve">Agents ran </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>1,240 hours</w:t></w:r><w:r><w:t xml:space="preserve"> this quarter; see </w:t></w:r><w:hyperlink r:id="rIdLink"><w:r><w:t>the dashboard</w:t></w:r></w:hyperlink><w:r><w:t>.</w:t></w:r></w:p>
${para("Highlights", "Heading2")}
${para("Remote machines connect over ssh.", "ListParagraph")}
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Hours</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>eu-west</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>512</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>us-east</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>728</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="Icon" descr="App icon"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="icon.png" descr="App icon"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
</w:body></w:document>`;
const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style><w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/></w:style></w:styles>`;
const smallIcon = icon(64, [74, 104, 68]);
const docx = (main, extra = {}) =>
  zipSync({
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="${main}"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/document.xml": strToU8(docxXml),
    "word/styles.xml": strToU8(styles),
    "word/_rels/document.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rIdImg" Type="${R}/image" Target="media/icon.png"/><Relationship Id="rIdLink" Type="${R}/hyperlink" Target="https://example.com/dashboard" TargetMode="External"/></Relationships>`),
    "word/media/icon.png": smallIcon,
    ...extra,
  });
out("report.docx", docx("application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"));
out("report-macros.docm", docx("application/vnd.ms-word.document.macroEnabled.main+xml", { "word/vbaProject.bin": new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]) }));
// An encrypted OOXML file is an OLE compound file: the CFB signature, then sectors.
{
  const b = Buffer.alloc(1536);
  b.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  b.write("EncryptionInfo", 600, "utf16le");
  out("locked.docx", b);
}

// --- Workbooks: xlsx, xlsm and ods with SheetJS ---
{
  const wb = XLSX.utils.book_new();
  const data = [["Item", "Qty", "Unit price", "Total"]];
  for (let i = 1; i <= 30; i++) data.push([`Part ${i}`, i * 3, 1.25 * i, null]);
  const ws = XLSX.utils.aoa_to_sheet(data);
  for (let r = 2; r <= 31; r++) ws[`D${r}`] = { t: "n", f: `B${r}*C${r}`, v: (r - 1) * 3 * 1.25 * (r - 1), z: "0.00" };
  XLSX.utils.book_append_sheet(wb, ws, "Budget");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Owner", "Area"], ["Linh", "Daemon"], ["Sam", "Desktop"]]), "Owners");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([]), "Empty");
  out("budget.xlsx", XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  out("budget.ods", XLSX.write(wb, { type: "buffer", bookType: "ods" }));
  out("budget-macros.xlsm", XLSX.write(wb, { type: "buffer", bookType: "xlsm" }));
}

// --- PowerPoint (pptx): three slides, notes, a picture ---
{
  const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
  const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
  const shape = (ph, paras) => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>${ph ? `<p:ph type="${ph}"/>` : ""}</p:nvPr></p:nvSpPr><p:txBody>${paras.map((t) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`).join("")}</p:txBody></p:sp>`;
  const slide = (title, body) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"><p:cSld><p:spTree>${shape("title", [title])}${shape("body", body)}</p:spTree></p:cSld></p:sld>`;
  const notes = (text) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:p="${P}" xmlns:a="${A}"><p:cSld><p:spTree>${shape("sldImg", [])}${shape("body", [text])}</p:spTree></p:cSld></p:notes>`;
  const slides = [
    ["Aven roadmap", ["Files open in place", "Images diff inline"], "Open with the release date."],
    ["Remote machines", ["Linux and macOS", "Routed by the host daemon"], "Mention the ssh setup."],
    ["Questions", [], ""],
  ];
  const files = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
    // Show order differs from file names: slide3 is shown second.
    "ppt/presentation.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId3"/><p:sldId id="258" r:id="rId2"/></p:sldIdLst></p:presentation>`),
    "ppt/_rels/presentation.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide2.xml"/><Relationship Id="rId3" Type="${R}/slide" Target="slides/slide3.xml"/></Relationships>`),
    "ppt/media/image1.png": smallIcon,
  };
  const order = [0, 2, 1]; // slideN.xml holds slides[order[N-1]]
  order.forEach((si, i) => {
    const [title, body, note] = slides[si];
    const n = i + 1;
    files[`ppt/slides/slide${n}.xml`] = strToU8(slide(title, body));
    const rels = [note ? `<Relationship Id="rId1" Type="${R}/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/>` : "", si === 0 ? `<Relationship Id="rId2" Type="${R}/image" Target="../media/image1.png"/>` : "", `<Relationship Id="rId9" Type="${R}/hyperlink" Target="https://example.com" TargetMode="External"/>`].join("");
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`);
    if (note) files[`ppt/notesSlides/notesSlide${n}.xml`] = strToU8(notes(note));
  });
  out("roadmap.pptx", zipSync(files));
}

// --- Other binaries, by their magic numbers ---
out("Inter.woff2", Buffer.concat([Buffer.from("wOF2\x00\x01\x00\x00", "latin1"), Buffer.alloc(56, 0)]));
out("bundle.zip", zipSync({ "a.txt": strToU8("a\n"), "b/c.txt": strToU8("c\n") }));
out("avend", Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(56, 0)]));
out("app.icns", Buffer.concat([Buffer.from("icns\x00\x00\x00\x48", "latin1"), Buffer.alloc(64, 0)]));
