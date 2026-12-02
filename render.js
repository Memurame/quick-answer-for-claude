/* Quick Answer for Claude – gemeinsame Darstellung strukturierter Antworten
 * Wird vom Content-Script (Popup im Shadow DOM) und von der Sidebar genutzt.
 * Baut ausschliesslich DOM-Knoten mit textContent – kein innerHTML für Modell-Text.
 */
"use strict";

(function () {
  if (window.CQARender) return;

  const VERDICT = {
    positive: { icon: "✓", cls: "pos" },
    negative: { icon: "✗", cls: "neg" },
    neutral: { icon: "•", cls: "neu" },
  };
  const KIND_LABEL = {
    matrix: "Zuordnung",
    choice: "Auswahl",
    number: "Rechnung",
    text: "Antwort",
    forms: "Formular",
  };
  const CONF_LABEL = { high: "sicher", medium: "eher sicher", low: "unsicher" };

  const CSS = `
    .cqa { display: grid; gap: 8px; }
    .cqa-head { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; font-size: 11px; }
    .cqa-badge { padding: 1px 7px; border-radius: 999px; background: rgba(127,127,127,.18); }
    .cqa-conf-high { background: rgba(46,158,91,.22); }
    .cqa-conf-medium { background: rgba(214,160,40,.25); }
    .cqa-conf-low { background: rgba(214,69,69,.25); }
    .cqa-main { font-size: 1.25em; font-weight: 700; white-space: pre-wrap; word-break: break-word; }
    .cqa-rows { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
    .cqa-row { display: grid; grid-template-columns: 22px 1fr; gap: 2px 6px; align-items: start;
               padding: 5px 6px; border-radius: 6px; border-left: 3px solid transparent;
               background: rgba(127,127,127,.08); }
    .cqa-row.pos { border-left-color: #2e9e5b; background: rgba(46,158,91,.12); }
    .cqa-row.neg { border-left-color: #d64545; background: rgba(214,69,69,.10); }
    .cqa-row.neu { border-left-color: #8a8a8a; }
    .cqa-ico { grid-row: span 2; width: 20px; height: 20px; border-radius: 50%; display: grid;
               place-items: center; font-weight: 700; font-size: 12px; color: #fff; background: #8a8a8a; }
    .pos .cqa-ico { background: #2e9e5b; }
    .neg .cqa-ico { background: #d64545; }
    .cqa-label { word-break: break-word; }
    .cqa-val { justify-self: start; font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 4px;
               background: rgba(127,127,127,.2); }
    .pos .cqa-val { background: #2e9e5b; color: #fff; }
    .neg .cqa-val { background: #d64545; color: #fff; }
    .cqa-choice .cqa-row.neg { opacity: .55; }
    .cqa-choice .cqa-row.pos .cqa-label { font-weight: 700; }
    .cqa-note { font-size: .92em; opacity: .8; white-space: pre-wrap; word-break: break-word; }
    .cqa-plain { white-space: pre-wrap; word-break: break-word; font-weight: 600; }
    .cqa-fq { display: grid; grid-template-columns: 22px 1fr; gap: 1px 6px; padding: 5px 6px;
              border-radius: 6px; border-left: 3px solid #2e9e5b; background: rgba(127,127,127,.08); }
    .cqa-fq.medium { border-left-color: #d6a028; }
    .cqa-fq.low, .cqa-fq.miss { border-left-color: #d64545; }
    .cqa-fq.wrong { border-left-color: #d64545; background: rgba(214,69,69,.16); }
    .cqa-fq.kept { border-left-color: #2e9e5b; opacity: .75; }
    .cqa-fq-n { grid-row: span 3; font-size: 11px; font-weight: 700; opacity: .6; padding-top: 1px; }
    .cqa-fq-q { font-size: 11px; opacity: .75; word-break: break-word; overflow: hidden;
                display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    .cqa-fq-a { font-weight: 700; white-space: pre-wrap; word-break: break-word; }
    .cqa-fq-note { font-size: 11px; opacity: .7; word-break: break-word; }
  `;

  function renderForms(s, root) {
    const list = el("ol", "cqa-rows");
    (s.items || []).forEach((it, i) => {
      const cls =
        it.status === "wrong" || it.status === "kept" ? it.status : it.filled ? it.confidence || "" : "miss";
      const row = el("li", "cqa-fq " + cls);
      row.append(el("span", "cqa-fq-n", String(i + 1)));
      const q = el("span", "cqa-fq-q", it.label || "");
      q.title = it.label || "";
      row.append(q);
      row.append(el("span", "cqa-fq-a", it.value || ""));
      if (it.note) row.append(el("span", "cqa-fq-note", it.note));
      list.append(row);
    });
    root.append(list);
    if (s.note) root.append(el("div", "cqa-note", s.note));
    return root;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /**
   * @param {object|null} s  strukturierte Antwort (Schema siehe background.js) oder null
   * @param {string} fallbackText  Klartext, falls keine Struktur vorhanden
   * @returns {HTMLElement}
   */
  function render(s, fallbackText) {
    if (!s || typeof s !== "object") return el("div", "cqa-plain", fallbackText || "");

    const root = el("div", "cqa cqa-" + (s.kind || "text"));

    const head = el("div", "cqa-head");
    head.append(el("span", "cqa-badge", KIND_LABEL[s.kind] || "Antwort"));
    if (s.confidence) {
      head.append(el("span", "cqa-badge cqa-conf-" + s.confidence, CONF_LABEL[s.confidence] || s.confidence));
    }
    root.append(head);
    if (s.kind === "forms") return renderForms(s, root);

    const items = Array.isArray(s.items) ? s.items : [];
    if (items.length && (s.kind === "matrix" || s.kind === "choice")) {
      const list = el("ol", "cqa-rows");
      items.forEach((it, i) => {
        const v = VERDICT[it.verdict] || VERDICT.neutral;
        const row = el("li", "cqa-row " + v.cls);
        row.append(el("span", "cqa-ico", v.icon));
        const prefix = s.kind === "matrix" ? `${i + 1}. ` : "";
        row.append(el("span", "cqa-label", prefix + (it.label || "")));
        if (it.value) row.append(el("span", "cqa-val", it.value));
        list.append(row);
      });
      root.append(list);
    } else {
      root.append(el("div", "cqa-main", s.answer || fallbackText || ""));
    }

    if (s.note) root.append(el("div", "cqa-note", "💡 " + s.note));
    return root;
  }

  /* ---------- Kompakt-Darstellung (kleines Popup) ---------- */

  const COMPACT_CSS = `
    .cqc { display: flex; gap: 7px; align-items: flex-start; }
    .cqc-dot { flex: none; width: 7px; height: 7px; margin-top: .45em; border-radius: 50%; background: #8a8a8a; }
    .cqc-dot.high { background: #2e9e5b; }
    .cqc-dot.medium { background: #d6a028; }
    .cqc-dot.low { background: #d64545; }
    .cqc-body { display: grid; gap: 2px; min-width: 0; }
    .cqc-line { word-break: break-word; overflow: hidden; display: -webkit-box;
                -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    .cqc-strong { font-weight: 700; }
    .cqc-key { opacity: .6; margin-left: 6px; font-size: .92em; }
    .cqc-m { display: flex; flex-wrap: wrap; gap: 2px 9px; font-variant-numeric: tabular-nums; }
    .cqc-m .pos { color: #5fd08f; }
    .cqc-m .neg { color: #f07a7a; }
  `;

  function truncate(t, n) {
    t = String(t || "").trim();
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
  }

  /**
   * Kurzform einer Antwort: Textantwort → nur „kopiert“-Hinweis, Auswahl → nur richtige Optionen,
   * Zuordnung → „1 ✓ 2 ✗ …“, Rechnung → nur Ergebnis.
   * @param {object|null} s  strukturierte Antwort
   * @param {object} opt  { text, copied, insertKey, compact: {text, confidence} }
   */
  function renderCompact(s, opt = {}) {
    const root = el("div", "cqc");
    const conf = opt.compact?.confidence || s?.confidence || "";
    root.append(el("span", "cqc-dot " + conf));
    const body = el("div", "cqc-body");
    root.append(body);

    const ready = () => {
      const line = el("div", "cqc-line", opt.copied ? "Antwort kopiert" : "Antwort bereit");
      if (opt.insertKey) line.append(el("span", "cqc-key", opt.insertKey));
      body.append(line);
    };

    if (opt.compact?.text) {
      body.append(el("div", "cqc-line", opt.compact.text));
      return root;
    }
    const items = Array.isArray(s?.items) ? s.items : [];

    if (s?.kind === "choice" && items.length) {
      const right = items.filter((it) => it.verdict === "positive");
      if (!right.length) ready();
      right.forEach((it) => body.append(el("div", "cqc-line cqc-strong", "✓ " + truncate(it.label, 120))));
    } else if (s?.kind === "matrix" && items.length) {
      const m = el("div", "cqc-m");
      items.forEach((it, i) => {
        const v = VERDICT[it.verdict] || VERDICT.neutral;
        const sym = it.verdict === "neutral" || !VERDICT[it.verdict] ? truncate(it.value, 14) || v.icon : v.icon;
        const cell = el("span", v.cls);
        cell.append(el("span", null, `${i + 1} `), el("b", null, sym));
        m.append(cell);
      });
      body.append(m);
    } else if (s?.kind === "number" && s.answer) {
      body.append(el("div", "cqc-line cqc-strong", truncate(s.answer, 60)));
    } else {
      ready();
    }
    return root;
  }

  window.CQARender = { render, renderCompact, CSS, COMPACT_CSS };
})();
