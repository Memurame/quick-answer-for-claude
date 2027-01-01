/* Quick Answer for Claude – Hintergrundskript */
"use strict";

const API_URL = "https://api.anthropic.com/v1/messages";
// Knapp unter dem Firefox-eigenen Limit von 5 Minuten.
const API_TIMEOUT_MS = 280_000;

const DEFAULT_SYSTEM_PROMPT =
  "Du beantwortest Fragen kurz, präzise und korrekt. " +
  "Gib nur die Antwort selbst aus – keine Einleitung, keine Wiederholung der Frage, kein Markdown. " +
  "Bei Multiple-Choice-Fragen nenne die richtige(n) Option(en) mit Buchstabe/Nummer und Wortlaut. " +
  "Bei Rechenaufgaben nenne das Ergebnis und höchstens eine kurze Zeile Rechenweg. " +
  "Bei offenen Fragen antworte in 1–3 Sätzen. " +
  "Antworte in der Sprache der Frage.";

const DEFAULTS = {
  apiKey: "",
  model: "claude-opus-5-6",
  effort: "low",
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  toastStyle: "compact", // "compact" | "full" | "off"
  maxHistory: 200,
};

// Feste Format-Anweisung; wird an den (anpassbaren) System-Prompt angehängt.
const FORMAT_GUIDE = `Antworte im vorgegebenen JSON-Format:
- kind: "matrix", wenn mehrere Aussagen je einer Spalte/Kategorie zugeordnet werden (z. B. zutreffend/nicht zutreffend, richtig/falsch, ja/nein); "choice" bei Single- oder Multiple-Choice; "number" bei Rechenaufgaben; sonst "text".
- items: bei "matrix" ein Eintrag pro Aussage in der Reihenfolge der Seite: label = die Aussage (darf leicht gekürzt sein, muss aber eindeutig erkennbar bleiben), value = die exakte Spalten-/Kategorie-Bezeichnung von der Seite, verdict = "positive" für zutreffend/richtig/ja, "negative" für nicht zutreffend/falsch/nein, sonst "neutral". Bei "choice" ALLE Optionen in Seitenreihenfolge: label = Option inkl. Buchstabe/Nummer, value = "", verdict = "positive" für richtige, "negative" für falsche. Bei "text" und "number" ein leeres Array.
- answer: Text zum direkten Einfügen in ein Formularfeld. Bei "text"/"number" die eigentliche Antwort. Bei "matrix"/"choice" eine kompakte Zusammenfassung (eine Zeile pro Aussage bzw. die richtigen Optionen).
- note: höchstens ein kurzer Satz Begründung bzw. Rechenweg, sonst "".
- confidence: wie sicher du dir bist.`;

const ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "items", "answer", "note", "confidence"],
  properties: {
    kind: { type: "string", enum: ["matrix", "choice", "number", "text"] },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["label", "value", "verdict"],
        properties: {
          label: { type: "string" },
          value: { type: "string" },
          verdict: { type: "string", enum: ["positive", "negative", "neutral"] },
        },
      },
    },
    answer: { type: "string" },
    note: { type: "string" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
  },
};

// Modelle, die serverseitige Fallbacks bei Refusals unterstützen (Haiku nicht).
const FALLBACK_MODELS = new Set([
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
]);

async function getSettings() {
  const stored = await browser.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...stored };
}

// Alte Checkbox „showToast“ (bis 1.1.0) in die neue Auswahl übernehmen.
(async () => {
  const { showToast, toastStyle } = await browser.storage.local.get(["showToast", "toastStyle"]);
  if (showToast === undefined) return;
  if (toastStyle === undefined && showToast === false) await browser.storage.local.set({ toastStyle: "off" });
  await browser.storage.local.remove("showToast");
})();

/* ---------------- Verlauf ---------------- */

// Schreibzugriffe serialisieren, damit parallele Anfragen sich nicht überschreiben.
let historyLock = Promise.resolve();
function updateHistory(mutator) {
  const run = historyLock.then(async () => {
    const { history = [] } = await browser.storage.local.get("history");
    const { maxHistory } = await getSettings();
    const next = mutator(history) || history;
    await browser.storage.local.set({ history: next.slice(0, maxHistory) });
  });
  historyLock = run.catch(() => {});
  return run;
}

/** Löscht die Antwort fürs Einfüge-Kürzel; mit id nur, wenn sie zu diesem Eintrag gehört. */
async function forgetActiveAnswer(id) {
  const { activeAnswer } = await browser.storage.local.get("activeAnswer");
  if (id === undefined || activeAnswer?.id === id) await browser.storage.local.remove("activeAnswer");
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// Beim Start läuft keine Anfrage mehr: hängengebliebene Einträge abschliessen.
(async () => {
  const { history = [] } = await browser.storage.local.get("history");
  const stuck = new Set(history.filter((e) => e.status === "pending").map((e) => e.id));
  if (!stuck.size) return;
  await updateHistory((h) =>
    h.map((e) =>
      stuck.has(e.id) ? { ...e, status: "error", answer: "Abgebrochen – Firefox oder das Add-on wurde beendet." } : e
    )
  );
})();

/* ---------------- Claude API ---------------- */

/**
 * @param {object} [opts]
 * @param {boolean} [opts.structured]  Standard-Antwortformat (ANSWER_SCHEMA)
 * @param {{schema: object, guide: string}} [opts.format]  eigenes JSON-Format
 * @param {number} [opts.maxTokens]  Obergrenze inkl. Denken
 */
async function callClaude(settings, content, { structured = false, format = null, maxTokens = 16000 } = {}) {
  if (structured && !format) format = { schema: ANSWER_SCHEMA, guide: FORMAT_GUIDE };
  const headers = {
    "content-type": "application/json",
    "x-api-key": settings.apiKey,
    "anthropic-version": "2023-06-01",
    // Nötig, weil die Anfrage aus einem Browser-Kontext kommt.
    "anthropic-dangerous-direct-browser-access": "true",
  };
  const body = {
    model: settings.model,
    max_tokens: maxTokens,
    system: format ? settings.systemPrompt + "\n\n" + format.guide : settings.systemPrompt,
    output_config: { effort: settings.effort },
    messages: [{ role: "user", content }],
  };
  if (format) {
    body.output_config.format = { type: "json_schema", schema: format.schema };
  }
  if (FALLBACK_MODELS.has(settings.model)) {
    // Lehnt ein Sicherheitsfilter fälschlich ab, wiederholt die API die Anfrage
    // automatisch auf einem empfohlenen Fallback-Modell.
    headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
    body.fallbacks = "default";
  }

  const signal = AbortSignal.timeout(API_TIMEOUT_MS);
  let res;
  let data;
  try {
    res = await fetch(API_URL, { method: "POST", headers, body: JSON.stringify(body), signal });
    data = await res.json().catch(() => null);
  } catch (e) {
    if (!signal.aborted) throw new Error("Netzwerkfehler: " + e.message);
  }
  if (signal.aborted && !data) throw new Error("Zeitüberschreitung – Claude hat nicht rechtzeitig geantwortet.");

  if (!res.ok) {
    const msg = data?.error?.message || res.statusText;
    if (res.status === 401) throw new Error("Ungültiger API-Key (401).");
    if (res.status === 429) throw new Error("Rate-Limit erreicht (429) – kurz warten.");
    if (res.status === 529 || res.status >= 500) throw new Error(`API überlastet (${res.status}): ${msg}`);
    throw new Error(`API-Fehler ${res.status}: ${msg}`);
  }
  if (!data) throw new Error("Antwort von Claude konnte nicht gelesen werden.");
  if (data.stop_reason === "refusal") {
    const cat = data.stop_details?.category ? ` (${data.stop_details.category})` : "";
    throw new Error("Claude hat die Anfrage abgelehnt" + cat + ".");
  }
  if (data.stop_reason === "schema_enforcement_failed") {
    throw new Error("Claude konnte das Antwortformat nicht einhalten – bitte nochmals versuchen.");
  }
  // Abgeschnittenes JSON ist unbrauchbar und darf nicht als Antwort in der Zwischenablage landen.
  if (format && data.stop_reason === "max_tokens") {
    throw new Error("Antwort abgeschnitten (zu lang) – weniger auf einmal fragen oder „effort“ senken.");
  }
  const text = (data.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  if (!text) {
    throw new Error(
      data.stop_reason === "max_tokens" ? "Antwort abgeschnitten (max_tokens)." : "Leere Antwort erhalten."
    );
  }
  if (!format) return { text, model: data.model || settings.model, structured: null };

  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (_) {}
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Antwort von Claude konnte nicht gelesen werden.");
  }
  return {
    text: parsed.answer?.trim() || text,
    model: data.model || settings.model,
    structured: parsed,
  };
}

/* ---------------- Kommunikation mit Tabs ---------------- */

async function toast(tabId, payload) {
  if (tabId == null) return;
  const { toastStyle } = await getSettings();
  if (toastStyle === "off" && payload.kind !== "error") return;
  try {
    await browser.tabs.sendMessage(tabId, { type: "toast", style: toastStyle, ...payload }, { frameId: 0 });
  } catch (_) {
    // Seiten ohne Content-Script (z. B. addons.mozilla.org): Fehler als Systemmeldung zeigen.
    if (payload.kind !== "error") return;
    await browser.notifications
      .create({
        type: "basic",
        iconUrl: browser.runtime.getURL("icons/icon-96.png"),
        title: "Quick Answer for Claude",
        message: payload.text,
      })
      .catch(() => {});
  }
}

async function getShortcut(name) {
  const cmds = await browser.commands.getAll();
  return cmds.find((c) => c.name === name)?.shortcut || "";
}

async function getActiveTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab;
}

const SELECTION_CODE = `(() => {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT")) {
    try {
      if (a.selectionStart !== a.selectionEnd) return a.value.slice(a.selectionStart, a.selectionEnd);
    } catch (e) {}
  }
  return String(window.getSelection() || "");
})()`;

async function getSelectedText(tabId) {
  try {
    const results = await browser.tabs.executeScript(tabId, { allFrames: true, code: SELECTION_CODE });
    return (results || []).map((s) => (s || "").trim()).find((s) => s.length > 0) || "";
  } catch (_) {
    return "";
  }
}

/* ---------------- Bilder ---------------- */

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Screenshot konnte nicht geladen werden."));
    img.src = src;
  });
}

async function cropImage(dataUrl, rect, dpr) {
  const img = await loadImage(dataUrl);
  // captureVisibleTab skaliert in Firefox standardmäßig mit devicePixelRatio (inkl. Zoom).
  const scale = dpr;
  const sx = Math.max(0, Math.round(rect.x * scale));
  const sy = Math.max(0, Math.round(rect.y * scale));
  const sw = Math.min(img.naturalWidth - sx, Math.round(rect.width * scale));
  const sh = Math.min(img.naturalHeight - sy, Math.round(rect.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  canvas.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  return canvas;
}

// Für die API: PNG, bei zu großen Bildern JPEG und ggf. verkleinert.
function canvasToApiImage(canvas) {
  const MAX_DIM = 2000;
  let c = canvas;
  const factor = Math.min(1, MAX_DIM / Math.max(canvas.width, canvas.height));
  if (factor < 1) {
    c = document.createElement("canvas");
    c.width = Math.round(canvas.width * factor);
    c.height = Math.round(canvas.height * factor);
    c.getContext("2d").drawImage(canvas, 0, 0, c.width, c.height);
  }
  let url = c.toDataURL("image/png");
  let mediaType = "image/png";
  if (url.length > 3_500_000) {
    url = c.toDataURL("image/jpeg", 0.9);
    mediaType = "image/jpeg";
  }
  return { mediaType, data: url.split(",")[1] };
}

function canvasToThumb(canvas) {
  const MAX_W = 360;
  const f = Math.min(1, MAX_W / canvas.width);
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(canvas.width * f));
  c.height = Math.max(1, Math.round(canvas.height * f));
  c.getContext("2d").drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.75);
}

/* ---------------- Hauptablauf ---------------- */

/**
 * @param {object} req
 * @param {"text"|"image"} req.kind
 * @param {string} [req.text]
 * @param {HTMLCanvasElement} [req.canvas]
 * @param {number|null} [req.tabId]
 * @param {string} [req.url]
 */
async function ask(req) {
  const settings = await getSettings();
  if (!settings.apiKey) {
    await toast(req.tabId, { kind: "error", text: "Kein API-Key gesetzt – Einstellungen werden geöffnet." });
    browser.runtime.openOptionsPage();
    return;
  }

  const id = newId();
  let content;
  const entry = {
    id,
    ts: Date.now(),
    kind: req.kind,
    question: req.text || "",
    thumb: null,
    answer: null,
    status: "pending",
    url: req.url || "",
    model: settings.model,
  };

  if (req.kind === "image") {
    const img = canvasToApiImage(req.canvas);
    entry.thumb = canvasToThumb(req.canvas);
    content = [
      { type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } },
      {
        type: "text",
        text: req.text || "Beantworte die Frage bzw. löse die Aufgabe auf diesem Screenshot.",
      },
    ];
  } else {
    content = req.text;
  }

  await updateHistory((h) => [entry, ...h]);
  await toast(req.tabId, { kind: "loading", text: "Claude denkt nach …" });

  try {
    const { text, model, structured } = await callClaude(settings, content, { structured: true });
    await updateHistory((h) =>
      h.map((e) => (e.id === id ? { ...e, answer: text, structured, status: "done", model } : e))
    );
    await browser.storage.local.set({ activeAnswer: { id, text } });
    // Antwort sofort in die Zwischenablage, damit sie mit Strg+V überall eingefügt werden kann.
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (_) {}
    const insertKey = await getShortcut("insert-answer");
    const head = ["Antwort", copied && "in Zwischenablage kopiert", insertKey && `${insertKey} zum Einfügen`]
      .filter(Boolean)
      .join(" · ");
    await toast(req.tabId, { kind: "answer", text, structured, head, copied, insertKey });
  } catch (err) {
    await updateHistory((h) =>
      h.map((e) => (e.id === id ? { ...e, answer: err.message, status: "error" } : e))
    );
    await toast(req.tabId, { kind: "error", text: err.message });
  }
}

async function askSelection(tab, preselected) {
  const text = (preselected || (await getSelectedText(tab.id)) || "").trim();
  if (!text) {
    await toast(tab.id, { kind: "error", text: "Kein Text markiert." });
    return;
  }
  await ask({ kind: "text", text, tabId: tab.id, url: tab.url });
}

async function captureRegion(tab) {
  let sel;
  try {
    sel = await browser.tabs.sendMessage(tab.id, { type: "selectRegion" }, { frameId: 0 });
  } catch (_) {
    // Seite ohne Content-Script: nie ungefragt den ganzen Bereich senden.
    await toast(tab.id, {
      kind: "error",
      text:
        "Auf dieser Seite lässt sich kein Bereich auswählen. Es wurde nichts gesendet. " +
        "Ganzer Bereich: Rechtsklick → „Ganzen sichtbaren Bereich an Claude“.",
    });
    return;
  }
  if (!sel || sel.cancelled) return;
  await captureAndAsk(tab, sel.full ? null : sel);
}

async function captureAndAsk(tab, rect) {
  let dataUrl;
  try {
    dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  } catch (e) {
    await toast(tab.id, { kind: "error", text: "Screenshot fehlgeschlagen: " + e.message });
    return;
  }
  let canvas;
  if (rect) {
    canvas = await cropImage(dataUrl, rect, rect.dpr || 1);
  } else {
    const img = await loadImage(dataUrl);
    canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img, 0, 0);
  }
  await ask({ kind: "image", canvas, tabId: tab.id, url: tab.url });
}

async function insertAnswer(tab) {
  const { activeAnswer } = await browser.storage.local.get("activeAnswer");
  if (!activeAnswer?.text) {
    await toast(tab.id, { kind: "error", text: "Noch keine Antwort vorhanden." });
    return;
  }
  let inserted = false;
  try {
    inserted = await browser.tabs.sendMessage(tab.id, { type: "insert", text: activeAnswer.text });
  } catch (_) {}
  if (!inserted) {
    try {
      await navigator.clipboard.writeText(activeAnswer.text);
      await toast(tab.id, { kind: "info", text: "Kein Eingabefeld fokussiert – Antwort in Zwischenablage kopiert." });
    } catch (_) {
      await toast(tab.id, { kind: "error", text: "Kein Eingabefeld fokussiert." });
    }
  }
}

/* ---------------- Microsoft-Forms-Modus ---------------- */

const FORMS_GUIDE = `Du bekommst die Fragen einer Formularseite (z. B. Microsoft Forms) als JSON. Beantworte jede Frage und antworte im vorgegebenen JSON-Format mit genau einem Eintrag pro Frage (id übernehmen):
- type "single" oder "dropdown": choices = genau ein Index (0-basiert) aus options.
- type "multi": choices = die Indizes aller zutreffenden Optionen.
- type "matrix": rows = für jede Zeile (Reihenfolge wie in rows) der Index der gewählten Spalte aus columns.
- type "text": text = die Antwort zum direkten Eintragen. Format-Hinweise (placeholder, inputType) beachten; bei Zahlen nur die Zahl (Dezimalpunkt bei inputType number), bei inputType date das Format JJJJ-MM-TT, Einheit nur, wenn verlangt. Bei mehrzeiligen Feldern darf die Antwort ausführlicher sein, sonst kurz.
- personal: true, wenn nach persönlichen Angaben der ausfüllenden Person gefragt wird, die nur sie selbst kennt (z. B. Name, E-Mail, Adresse, Geburtsdatum, Klasse, Personalnummer). Dann choices, rows und text leer lassen und nichts erfinden. Sonst false.
Nicht benötigte Felder leer lassen ([] bzw. ""). "context" enthält den gesamten Text der Frage (inkl. Untertitel und Optionen).
note: höchstens ein kurzer Satz Begründung bzw. Rechenweg, sonst "". confidence: wie sicher du dir bist.
Bilder zu einer Frage folgen nach dem JSON, jeweils mit der Frage-id angekündigt.`;

const FORMS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answers"],
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "choices", "rows", "text", "personal", "note", "confidence"],
        properties: {
          id: { type: "integer" },
          choices: { type: "array", items: { type: "integer" } },
          rows: { type: "array", items: { type: "integer" } },
          text: { type: "string" },
          personal: { type: "boolean" },
          note: { type: "string" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
      },
    },
  },
};

async function fetchImageBlock(url) {
  try {
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.type.startsWith("image/")) return null;
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext("2d").drawImage(bmp, 0, 0);
    const img = canvasToApiImage(canvas);
    return { type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } };
  } catch (_) {
    return null;
  }
}

/** Kurzfassung einer Antwort für Verlauf und Popup. */
function summarizeFormsAnswer(q, a) {
  if (!a) return "";
  const pick = (i) => q.options?.[i] ?? `#${i + 1}`;
  if (q.type === "single" || q.type === "dropdown" || q.type === "multi") {
    return (a.choices || []).map(pick).join(", ");
  }
  if (q.type === "matrix") {
    return (a.rows || [])
      .map((c, r) => `${q.rows?.[r] ?? "Zeile " + (r + 1)} → ${q.columns?.[c] ?? "#" + (c + 1)}`)
      .join("\n");
  }
  return a.text || "";
}

/* ---------------- Forms-Export ---------------- */

const FORMS_TYPE_LABEL = {
  single: "Single-Choice",
  multi: "Multiple-Choice",
  matrix: "Matrix / Likert",
  dropdown: "Dropdown",
  text: "Text",
};
const CONF_LABEL = { high: "sicher", medium: "eher sicher", low: "unsicher" };

/** Baut aus einem Forms-Verlaufseintrag eine Markdown-Datei. */
function buildFormsMarkdown(entry) {
  const x = entry.formsExport;
  const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const date = new Date(entry.ts).toLocaleString("de-CH");
  const out = [`# ${x.title || "Formular"}`, ""];
  if (x.description) out.push(x.description, "");
  out.push(`- Quelle: ${x.url || "–"}`, `- Erstellt: ${date}`, `- Modell: ${entry.model || "–"}`, "");
  out.push("Legende: ✅ = korrekte Antwort laut Claude · ❌ = deine abweichende Antwort", "");

  x.questions.forEach((q, i) => {
    const a = q.answer || {};
    const cur = q.current || {};
    out.push("---", "", `## ${i + 1}. ${q.question}`, "");
    out.push(`*${FORMS_TYPE_LABEL[q.type] || q.type}*` + (a.confidence ? ` · Sicherheit: ${CONF_LABEL[a.confidence] || a.confidence}` : ""), "");
    if (q.context && q.context !== q.question) out.push(`> ${q.context.replace(/\n/g, "\n> ")}`, "");

    if (q.type === "single" || q.type === "multi" || q.type === "dropdown") {
      const want = new Set(a.choices || []);
      const have = new Set(q.status === "wrong" ? cur.choices || [] : []);
      (q.options || []).forEach((opt, j) => {
        const ok = want.has(j);
        const bad = have.has(j) && !ok;
        out.push(`- ${ok ? "✅" : bad ? "❌" : "⬜"} ${ok ? `**${opt}**` : opt}`);
      });
      out.push("");
    } else if (q.type === "matrix") {
      const cols = q.columns || [];
      out.push(`| Aussage | ${cols.map(esc).join(" | ")} |`, `|---|${cols.map(() => ":---:").join("|")}|`);
      (q.rows || []).forEach((row, r) => {
        const want = a.rows?.[r];
        const have = cur.rows?.[r] ?? -1;
        const cells = cols.map((_, c) => (c === want ? "✅" : c === have ? "❌" : ""));
        out.push(`| ${esc(row)} | ${cells.join(" | ")} |`);
      });
      out.push("");
    } else if (q.type === "text") {
      out.push(`**Antwort:** ${a.text || "–"}`, "");
      if (q.status === "wrong" && cur.text) out.push(`❌ Deine Antwort: ${cur.text}`, "");
    }
    if (a.note) out.push(`💡 ${a.note}`, "");
  });

  if (x.unsupported?.length) {
    out.push("---", "", "## Nicht unterstützte Fragen", "", ...x.unsupported.map((t) => `- ${t}`), "");
  }
  return out.join("\n");
}

async function downloadForms(id) {
  const { history = [] } = await browser.storage.local.get("history");
  const entry = history.find((e) => e.id === id);
  if (!entry?.formsExport) throw new Error("Keine Formulardaten für den Export vorhanden.");
  const md = buildFormsMarkdown(entry);
  const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const d = new Date(entry.ts);
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
  const name = (entry.formsExport.title || "Formular").replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || "Formular";
  try {
    await browser.downloads.download({ url, filename: `${name} ${stamp}.md`, saveAs: false });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  return true;
}

/** „Deine Antwort → korrekt“ für eine bereits ausgefüllte, abweichende Frage. */
function describeWrong(q, cur, a) {
  if (q.type === "matrix") {
    return (a?.rows || [])
      .map((c, r) => {
        const have = cur?.rows?.[r] ?? -1;
        if (have < 0 || have === c) return null;
        const col = (i) => q.columns?.[i] ?? "#" + (i + 1);
        return `${q.rows?.[r] ?? "Zeile " + (r + 1)}: ✗ ${col(have)} → ✓ ${col(c)}`;
      })
      .filter(Boolean)
      .join("\n");
  }
  return `✗ ${summarizeFormsAnswer(q, cur) || "–"}\n✓ ${summarizeFormsAnswer(q, a) || "–"}`;
}

// Tabs mit laufender Forms-Anfrage, damit ein zweiter Tastendruck nicht doppelt kostet.
const formsRunning = new Set();

async function fillForms(tab) {
  if (formsRunning.has(tab.id)) {
    await toast(tab.id, { kind: "info", text: "Für diesen Tab läuft schon eine Formular-Anfrage – bitte warten." });
    return;
  }
  formsRunning.add(tab.id);
  try {
    await runFillForms(tab);
  } finally {
    formsRunning.delete(tab.id);
  }
}

async function runFillForms(tab) {
  const settings = await getSettings();
  if (!settings.apiKey) {
    await toast(tab.id, { kind: "error", text: "Kein API-Key gesetzt – Einstellungen werden geöffnet." });
    browser.runtime.openOptionsPage();
    return;
  }

  const scanId = newId();
  let scan = null;
  try {
    scan = await browser.tabs.sendMessage(tab.id, { type: "formsScan", scanId });
  } catch (_) {}
  if (!scan || !scan.questions?.length) {
    const why = scan?.unsupported?.length
      ? "Die Fragen auf dieser Seite werden nicht unterstützt (z. B. Rangfolge oder Datei-Upload)."
      : "Keine Microsoft-Forms-Fragen auf dieser Seite gefunden.";
    await toast(tab.id, { kind: "error", text: why });
    return;
  }

  const questions = scan.questions;
  const id = newId();
  const entry = {
    id,
    ts: Date.now(),
    kind: "forms",
    question: `${scan.formTitle || "Formular"} · ${questions.length} Frage${questions.length === 1 ? "" : "n"}`,
    thumb: null,
    answer: null,
    status: "pending",
    url: tab.url || "",
    model: settings.model,
  };
  await updateHistory((h) => [entry, ...h]);
  await toast(tab.id, { kind: "loading", text: `Claude beantwortet ${questions.length} Fragen …` });

  // Prompt: Fragen als JSON, danach Bilder mit Zuordnung zur Frage
  const payload = {
    form: scan.formTitle || "",
    description: scan.formDescription || undefined,
    questions: questions.map(({ images, imagesOmitted, ...q }) => q),
  };
  const content = [{ type: "text", text: JSON.stringify(payload, null, 1) }];
  let imageCount = 0;
  const missingImages = new Set(questions.filter((q) => q.imagesOmitted).map((q) => q.id));
  for (const q of questions) {
    for (const url of q.images || []) {
      const block = imageCount < 20 ? await fetchImageBlock(url) : null;
      if (!block) {
        missingImages.add(q.id);
        continue;
      }
      content.push({ type: "text", text: `Bild zu Frage ${q.id}:` }, block);
      imageCount++;
    }
  }
  if (missingImages.size) {
    content.push({
      type: "text",
      text: `Bei diesen Fragen fehlt mindestens ein Bild: ${[...missingImages].join(", ")}. Erfinde keinen Bildinhalt.`,
    });
  }

  try {
    const { model, structured } = await callClaude(settings, content, {
      format: { schema: FORMS_SCHEMA, guide: FORMS_GUIDE },
      maxTokens: 16000,
    });
    const answers = structured?.answers;
    if (!Array.isArray(answers)) throw new Error("Antwort von Claude konnte nicht gelesen werden.");
    for (const a of answers) {
      if (a.personal) Object.assign(a, { choices: [], rows: [], text: "" });
      if (missingImages.has(a.id)) {
        a.confidence = "low"; // wird auf der Seite als unsicher markiert
        a.note = `Bild konnte nicht mitgeschickt werden. ${a.note || ""}`.trim();
      }
    }

    // Antwortet die Seite nicht mehr, wurde sie inzwischen verlassen oder neu geladen.
    let result = { filled: [], failed: [], kept: [], wrong: [], skipped: [], current: {}, stale: true };
    try {
      const res = await browser.tabs.sendMessage(tab.id, { type: "formsFill", scanId, answers });
      if (res) result = { ...result, stale: false, ...res };
    } catch (_) {}
    const filled = new Set(result.filled);
    const kept = new Set(result.kept);
    const wrong = new Set(result.wrong);
    const skipped = new Set(result.skipped);

    const byId = new Map(answers.map((a) => [a.id, a]));
    const items = questions.map((q) => {
      const a = byId.get(q.id);
      const status = wrong.has(q.id) ? "wrong" : kept.has(q.id) ? "kept" : filled.has(q.id) ? "filled" : skipped.has(q.id) && result.current[q.id] ? "skipped" : "miss";
      let value = a?.personal ? "– persönliche Angabe" : summarizeFormsAnswer(q, a) || "– keine Antwort";
      if (status === "wrong") value = describeWrong(q, result.current[q.id], a);
      else if (status === "kept") value = "✓ " + value;
      return {
        label: q.question,
        value,
        confidence: a?.confidence || "",
        note: a?.note || "",
        filled: status !== "miss",
        status,
      };
    });
    for (const u of scan.unsupported || []) {
      items.push({ label: u.title, value: "– nicht unterstützt", confidence: "", note: "", filled: false, status: "miss" });
    }

    const notFilled = items.filter((it) => it.status === "miss").length;
    const unsure = items.filter((it) => it.status === "filled" && it.confidence !== "high").length;
    const summary =
      (result.stale ? "Seite hat sich geändert, nichts eingetragen · " : "") +
      `${filled.size} von ${items.length} Fragen ausgefüllt` +
      (kept.size ? ` · ${kept.size} schon richtig beantwortet` : "") +
      (wrong.size ? ` · ${wrong.size} bestehende Antwort${wrong.size === 1 ? "" : "en"} vermutlich falsch (rot markiert, korrekt = grün)` : "") +
      (notFilled ? ` · ${notFilled} bitte selbst beantworten` : "") +
      (unsure ? ` · ${unsure} unsicher (markiert)` : "");
    const formsStructured = { kind: "forms", items, note: summary };
    const text = items.map((it, i) => `${i + 1}. ${it.label}\n   → ${it.value.replace(/\n/g, "\n     ")}`).join("\n");

    // Rohdaten für den Export (Fragen, alle Optionen, korrekte und bestehende Antworten)
    const formsExport = {
      title: scan.formTitle || "",
      description: scan.formDescription || "",
      url: tab.url || "",
      questions: questions.map(({ images, imagesOmitted, ...q }) => ({
        ...q,
        answer: byId.get(q.id) || null,
        current: result.current[q.id] || null,
        status: items[questions.indexOf(q)]?.status,
      })),
      unsupported: (scan.unsupported || []).map((u) => u.title),
    };

    await updateHistory((h) =>
      h.map((e) =>
        e.id === id ? { ...e, answer: text, structured: formsStructured, formsExport, status: "done", model } : e
      )
    );
    // Popup nur mit Status; die vollständige Liste steht im Verlauf der Sidebar.
    const statusLines = [
      result.stale && "⚠ Die Formularseite hat sich geändert – es wurde nichts eingetragen. Die Antworten stehen im Verlauf.",
      `✓ ${filled.size} von ${items.length} Fragen ausgefüllt`,
      kept.size && `✓ ${kept.size} schon richtig beantwortet`,
      unsure && `⚠ ${unsure} unsicher (gestrichelt markiert)`,
      notFilled && `✎ ${notFilled} bitte selbst beantworten`,
      missingImages.size && `⚠ Bild fehlte bei Frage ${[...missingImages].join(", ")} – Antwort gut prüfen`,
    ].filter(Boolean);
    const wrongItems = items
      .map((it, i) => ({ ...it, n: i + 1 }))
      .filter((it) => it.status === "wrong");
    if (wrongItems.length) {
      statusLines.push(
        "",
        `✗ ${wrongItems.length} falsch ausgefüllt (rot markiert, korrekt = grün):`,
        ...wrongItems.map((it) => `   ${it.n}. ${it.label.length > 70 ? it.label.slice(0, 69) + "…" : it.label}`)
      );
    }
    await toast(tab.id, {
      kind: "answer",
      text: statusLines.join("\n"),
      copy: false,
      download: id,
      head: result.stale
        ? "Formular nicht ausgefüllt"
        : "Formular ausgefüllt · bitte prüfen, dann selbst auf „Weiter“ klicken",
      compact: {
        text: [
          result.stale && "Seite geändert",
          `${filled.size}/${items.length} ausgefüllt`,
          unsure && `${unsure} unsicher`,
          wrongItems.length && `${wrongItems.length} falsch`,
          notFilled && `${notFilled} offen`,
          missingImages.size && `${missingImages.size} ohne Bild`,
        ]
          .filter(Boolean)
          .join(" · "),
        confidence: wrongItems.length || notFilled || missingImages.size ? "low" : unsure ? "medium" : "high",
      },
    });
  } catch (err) {
    await updateHistory((h) =>
      h.map((e) => (e.id === id ? { ...e, answer: err.message, status: "error" } : e))
    );
    await toast(tab.id, { kind: "error", text: err.message });
  }
}

/* ---------------- Tastenkürzel ---------------- */

browser.commands.onCommand.addListener(async (command) => {
  const tab = await getActiveTab();
  if (!tab) return;
  if (command === "ask-selection") return askSelection(tab);
  if (command === "capture-region") return captureRegion(tab);
  if (command === "insert-answer") return insertAnswer(tab);
  if (command === "fill-forms") return fillForms(tab);
});

/* ---------------- Kontextmenü ---------------- */

browser.menus.removeAll().then(() => {
  browser.menus.create({ id: "ask-text", title: "Claude fragen: „%s“", contexts: ["selection"] });
  browser.menus.create({
    id: "ask-region",
    title: "Screenshot-Bereich an Claude",
    contexts: ["page", "selection", "image", "link", "editable", "frame"],
  });
  browser.menus.create({
    id: "ask-visible",
    title: "Ganzen sichtbaren Bereich an Claude",
    contexts: ["page", "selection", "image", "link", "editable", "frame"],
  });
  browser.menus.create({ id: "insert", title: "Aktuelle Antwort einfügen", contexts: ["editable"] });
  browser.menus.create({
    id: "fill-forms",
    title: "Formular von Claude ausfüllen lassen",
    contexts: ["page", "frame"],
  });
});

browser.menus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "ask-text") return askSelection(tab, info.selectionText);
  if (info.menuItemId === "ask-region") return captureRegion(tab);
  if (info.menuItemId === "ask-visible") return captureAndAsk(tab, null);
  if (info.menuItemId === "insert") return insertAnswer(tab);
  if (info.menuItemId === "fill-forms") return fillForms(tab);
});

/* ---------------- Nachrichten von Sidebar / Options ---------------- */

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type === "askManual") {
    return getActiveTab().then(async (tab) => {
      const url = tab?.url || "";
      if (!msg.image) return ask({ kind: "text", text: msg.text, tabId: null, url });
      let canvas;
      try {
        const img = await loadImage(msg.image);
        canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext("2d").drawImage(img, 0, 0);
      } catch {
        return updateHistory((h) => [
          {
            id: newId(),
            ts: Date.now(),
            kind: "image",
            question: msg.text || "",
            thumb: null,
            answer: "Bild aus der Zwischenablage konnte nicht gelesen werden.",
            status: "error",
            url,
          },
          ...h,
        ]);
      }
      return ask({ kind: "image", canvas, text: msg.text || "", tabId: null, url });
    });
  }
  if (msg.type === "downloadForms") {
    return downloadForms(msg.id);
  }
  if (msg.type === "copyText") {
    // Im Hintergrund kopieren: klappt auch auf Seiten, auf denen navigator.clipboard
    // im Content-Script fehlt (http) oder per Permissions-Policy gesperrt ist.
    return navigator.clipboard.writeText(msg.text || "").then(() => true);
  }
  if (msg.type === "testKey") {
    return getSettings().then(async (s) => {
      try {
        const r = await callClaude({ ...s, ...msg.overrides }, "Antworte nur mit: OK");
        return { ok: true, text: r.text, model: r.model };
      } catch (e) {
        return { ok: false, text: e.message };
      }
    });
  }
  if (msg.type === "deleteEntry") {
    return updateHistory((h) => h.filter((e) => e.id !== msg.id)).then(() => forgetActiveAnswer(msg.id));
  }
  if (msg.type === "clearHistory") {
    return updateHistory(() => []).then(() => forgetActiveAnswer());
  }
  if (msg.type === "getDefaults") {
    return Promise.resolve(DEFAULTS);
  }
});
