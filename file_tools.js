// Mobile-first, zero-backend inline tool cards for Pocket 0mod.
// Reuses the exact offline libraries from www.0mod.com (lazy-loaded on demand — 0 KB on initial load).

const loadedScripts = new Map();
function loadScriptOnce(src) {
  if (loadedScripts.has(src)) return loadedScripts.get(src);
  const p = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      loadedScripts.delete(src);
      reject(new Error(`Failed to load ${src}`));
    };
    document.head.appendChild(s);
  });
  loadedScripts.set(src, p);
  return p;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function el(tag, cls, text) {
  const d = document.createElement(tag);
  if (cls) d.className = cls;
  if (text !== undefined) d.textContent = text;
  return d;
}

function flattenObj(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flattenObj(v, key, out);
    else if (Array.isArray(v)) out[key] = v.map((x) => (typeof x === "object" ? JSON.stringify(x) : x)).join("; ");
    else out[key] = v ?? "";
  }
  return out;
}

function rowsToCsv(rows) {
  const flat = rows.map((r) => (r && typeof r === "object" ? flattenObj(r) : { value: r }));
  const cols = [...new Set(flat.flatMap((r) => Object.keys(r)))];
  const esc = (v) => {
    const s = String(v ?? "");
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.map(esc).join(","), ...flat.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

function makeCardShell(kind, title, subtitle) {
  const card = el("div", "tool-card");
  const head = el("div", "tool-card-head");
  const badge = el("span", "tool-card-badge", kind);
  const meta = el("div", "tool-card-meta");
  meta.append(el("div", "tool-card-title", title), el("div", "tool-card-sub", subtitle));
  head.append(badge, meta);
  const body = el("div", "tool-card-body");
  const actions = el("div", "tool-card-actions");
  const status = el("div", "tool-card-status");
  card.append(head, body, actions, status);
  return { card, body, actions, status };
}

async function extractPdfText(file, maxChars = 6000) {
  await loadScriptOnce("./vendor/pdf.min.js");
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdf.worker.min.js";
  const buf = await file.arrayBuffer();
  const doc = await window.pdfjsLib.getDocument({ data: buf }).promise;
  let text = "";
  for (let i = 1; i <= doc.numPages && text.length < maxChars; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    text += tc.items.map((it) => it.str).join(" ") + "\n\n";
  }
  return { numPages: doc.numPages, text: text.trim().slice(0, maxChars) };
}

function createPdfCard(pdfs, { onAskAI }) {
  const totalBytes = pdfs.reduce((s, f) => s + f.size, 0);
  const isMerge = pdfs.length > 1;
  const { card, body, actions, status } = makeCardShell(
    isMerge ? "PDF MERGE" : "PDF",
    isMerge ? `${pdfs.length} PDFs selected` : pdfs[0].name,
    isMerge ? pdfs.map((f) => f.name).join(" · ") + ` (${fmtBytes(totalBytes)})` : fmtBytes(totalBytes)
  );

  if (isMerge) {
    const mergeBtn = el("button", "primary", "Merge & Download");
    mergeBtn.type = "button";
    mergeBtn.onclick = async () => {
      mergeBtn.disabled = true;
      status.textContent = "Merging locally…";
      try {
        await loadScriptOnce("./vendor/pdf-lib.min.js");
        const out = await window.PDFLib.PDFDocument.create();
        for (const f of pdfs) {
          const src = await window.PDFLib.PDFDocument.load(await f.arrayBuffer());
          const pages = await out.copyPages(src, src.getPageIndices());
          pages.forEach((p) => out.addPage(p));
        }
        const bytes = await out.save();
        downloadBlob(new Blob([bytes], { type: "application/pdf" }), "merged-0mod.pdf");
        status.textContent = `Merged ${out.getPageCount()} pages offline · ${fmtBytes(bytes.length)}`;
      } catch (e) {
        status.textContent = `Merge failed: ${e.message}`;
      } finally {
        mergeBtn.disabled = false;
      }
    };
    actions.append(mergeBtn);
  }

  const askBtn = el("button", isMerge ? "" : "primary", "Extract & Ask AI");
  askBtn.type = "button";
  askBtn.onclick = async () => {
    askBtn.disabled = true;
    status.textContent = "Reading PDF locally…";
    try {
      const target = pdfs[0];
      const { numPages, text } = await extractPdfText(target);
      if (!text) {
        status.textContent = `${numPages} pages found, but no embedded text (likely a scanned PDF).`;
        return;
      }
      const words = text.split(/\s+/).filter(Boolean).length;
      status.textContent = `Extracted ${words} words from ${numPages} page${numPages === 1 ? "" : "s"}.`;
      body.textContent = text.slice(0, 220) + (text.length > 220 ? "…" : "");
      onAskAI?.(`Summarize this PDF (${target.name}, ${numPages} pages) and list the key points:\n\n${text}`);
    } catch (e) {
      status.textContent = `Read failed: ${e.message}`;
    } finally {
      askBtn.disabled = false;
    }
  };
  actions.append(askBtn);
  return card;
}

function createJsonCard(file, { onAskAI }) {
  const { card, body, actions, status } = makeCardShell("JSON → CSV", file.name, fmtBytes(file.size));
  const csvBtn = el("button", "primary", "Convert to CSV");
  csvBtn.type = "button";
  const askBtn = el("button", "", "Inspect with AI");
  askBtn.type = "button";

  let parsedRows = null;
  const loadRows = async () => {
    if (parsedRows) return parsedRows;
    const raw = JSON.parse(await file.text());
    parsedRows = Array.isArray(raw) ? raw : [raw];
    return parsedRows;
  };

  csvBtn.onclick = async () => {
    csvBtn.disabled = true;
    try {
      const rows = await loadRows();
      const csv = rowsToCsv(rows);
      const name = file.name.replace(/\.json$/i, "") + ".csv";
      downloadBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), name);
      status.textContent = `Converted ${rows.length} row${rows.length === 1 ? "" : "s"} → ${name}`;
    } catch (e) {
      status.textContent = `Invalid JSON: ${e.message}`;
    } finally {
      csvBtn.disabled = false;
    }
  };
  askBtn.onclick = async () => {
    try {
      const rows = await loadRows();
      const sample = JSON.stringify(rows.slice(0, 3), null, 2).slice(0, 2500);
      body.textContent = `${rows.length} rows previewed`;
      onAskAI?.(`Describe the schema and any notable patterns in this JSON sample (${file.name}, ${rows.length} total rows):\n\n${sample}`);
    } catch (e) {
      status.textContent = `Invalid JSON: ${e.message}`;
    }
  };
  actions.append(csvBtn, askBtn);
  return card;
}

function createDocCard(file, { onAskAI }) {
  const { card, body, actions, status } = makeCardShell("DOC", file.name, fmtBytes(file.size));
  const isMd = /\.(md|markdown)$/i.test(file.name);
  const askBtn = el("button", "primary", "Summarize with AI");
  askBtn.type = "button";
  askBtn.onclick = async () => {
    const txt = (await file.text()).slice(0, 6000);
    body.textContent = txt.slice(0, 220) + (txt.length > 220 ? "…" : "");
    onAskAI?.(`Summarize this document (${file.name}) cleanly in a few short sentences:\n\n${txt}`);
  };
  actions.append(askBtn);

  if (isMd) {
    const htmlBtn = el("button", "", "Export HTML");
    htmlBtn.type = "button";
    htmlBtn.onclick = async () => {
      htmlBtn.disabled = true;
      try {
        await loadScriptOnce("./vendor/marked.min.js");
        const html = window.marked.parse(await file.text());
        const name = file.name.replace(/\.(md|markdown)$/i, "") + ".html";
        downloadBlob(new Blob([`<!doctype html><meta charset="utf-8"><title>${file.name}</title><body style="max-width:720px;margin:2rem auto;font-family:system-ui;padding:0 1rem;">${html}</body>`], { type: "text/html" }), name);
        status.textContent = `Saved ${name} offline`;
      } catch (e) {
        status.textContent = `Export failed: ${e.message}`;
      } finally {
        htmlBtn.disabled = false;
      }
    };
    actions.append(htmlBtn);
  }
  return card;
}

function convertImageFile(file, mime, quality = 0.86) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      c.toBlob((blob) => (blob ? resolve({ blob, w: img.naturalWidth, h: img.naturalHeight }) : reject(new Error("Encode failed"))), mime, quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`Cannot decode ${file.name}`)); };
    img.src = url;
  });
}

function createImageCard(images) {
  const totalBytes = images.reduce((s, f) => s + f.size, 0);
  const { card, body, actions, status } = makeCardShell(
    images.length > 1 ? "IMAGES" : "IMAGE",
    images.length > 1 ? `${images.length} images selected` : images[0].name,
    fmtBytes(totalBytes)
  );
  const thumb = document.createElement("img");
  thumb.className = "tool-card-thumb";
  thumb.alt = images[0].name;
  const thumbUrl = URL.createObjectURL(images[0]);
  thumb.src = thumbUrl;
  thumb.onload = () => { status.textContent = `${thumb.naturalWidth}×${thumb.naturalHeight} · ready offline`; };
  body.append(thumb);

  const fmtSel = el("select", "tool-card-select");
  for (const [val, label] of [["image/webp", "WebP"], ["image/jpeg", "JPEG"], ["image/png", "PNG"]]) {
    const opt = el("option", "", label);
    opt.value = val;
    fmtSel.append(opt);
  }
  const convBtn = el("button", "primary", images.length > 1 ? "Convert & ZIP" : "Convert & Save");
  convBtn.type = "button";
  convBtn.onclick = async () => {
    convBtn.disabled = true;
    const mime = fmtSel.value;
    const ext = mime === "image/jpeg" ? "jpg" : mime.split("/")[1];
    try {
      if (images.length === 1) {
        const { blob } = await convertImageFile(images[0], mime);
        const name = images[0].name.replace(/\.[^.]+$/, "") + `.${ext}`;
        downloadBlob(blob, name);
        status.textContent = `Saved ${name} (${fmtBytes(blob.size)})`;
      } else {
        await loadScriptOnce("./vendor/jszip.min.js");
        const zip = new window.JSZip();
        for (const f of images) {
          const { blob } = await convertImageFile(f, mime);
          zip.file(f.name.replace(/\.[^.]+$/, "") + `.${ext}`, blob);
        }
        const zblob = await zip.generateAsync({ type: "blob" });
        downloadBlob(zblob, `converted-${ext}-0mod.zip`);
        status.textContent = `Zipped ${images.length} ${ext.toUpperCase()} images (${fmtBytes(zblob.size)})`;
      }
    } catch (e) {
      status.textContent = `Convert failed: ${e.message}`;
    } finally {
      convBtn.disabled = false;
    }
  };
  actions.append(fmtSel, convBtn);
  return card;
}

export function buildToolCards(fileList, hooks = {}) {
  const files = Array.from(fileList || []);
  const pdfs = files.filter((f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name));
  const jsons = files.filter((f) => f.type === "application/json" || /\.json$/i.test(f.name));
  const images = files.filter((f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name));
  const docs = files.filter((f) => /\.(md|markdown|txt|csv)$/i.test(f.name) || f.type.startsWith("text/"));
  const cards = [];
  if (pdfs.length) cards.push(createPdfCard(pdfs, hooks));
  for (const j of jsons) cards.push(createJsonCard(j, hooks));
  if (images.length) cards.push(createImageCard(images));
  for (const d of docs) if (!jsons.includes(d)) cards.push(createDocCard(d, hooks));
  if (!cards.length && files.length) {
    const { card, status } = makeCardShell("FILE", files[0].name, fmtBytes(files[0].size));
    status.textContent = "Supported: PDF, images, JSON, Markdown, TXT, CSV.";
    cards.push(card);
  }
  return cards;
}
