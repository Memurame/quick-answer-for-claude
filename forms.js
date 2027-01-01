/* Quick Answer for Claude – Microsoft-Forms-Modus (Content-Script)
 *
 * Liest die Fragen der aktuell sichtbaren Formularseite aus („formsScan“) und
 * füllt die Antworten von Claude ein („formsFill“). Auf „Weiter“ bzw. „Absenden“
 * klickt die Erweiterung nie selbst – das macht der Benutzer.
 */
"use strict";

(() => {
  if (window.__quickAnswerForClaudeForms) return;
  window.__quickAnswerForClaudeForms = true;

  const QUESTION_SELECTOR = [
    '[data-automation-id="questionItem"]',
    ".office-form-question", // ältere Forms-Oberfläche
  ].join(",");
  const TITLE_SELECTOR = [
    '[data-automation-id="questionTitle"]',
    ".office-form-question-title",
  ].join(",");
  const TEXT_INPUT_SELECTOR =
    'textarea, input:not([type]), input[type="text"], input[type="number"], input[type="date"], ' +
    'input[type="email"], input[type="tel"], input[type="url"], input[type="time"]';

  /** Letzter Scan: { scanId, questions: [{ id, item, kind, ... }] } */
  let lastScan = null;

  /* ---------------- Hilfsfunktionen ---------------- */

  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest("[hidden], [aria-hidden='true']")) return false;
    return el.getClientRects().length > 0;
  }

  // Eingaben sind in Forms oft visuell versteckt – dann zählt die Sichtbarkeit des Containers.
  function isUsable(el, item) {
    if (el.disabled) return false;
    const box = el.closest("label, [role='radio'], [role='checkbox'], [data-automation-id='choiceItem']") || el;
    return isVisible(box) || (isVisible(item) && el.getClientRects().length > 0);
  }

  function textOfIds(ids) {
    return clean(
      (ids || "")
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || "")
        .join(" ")
    );
  }

  function labelOf(el) {
    return (
      clean(el.getAttribute("aria-label")) ||
      textOfIds(el.getAttribute("aria-labelledby")) ||
      clean(el.labels?.[0]?.textContent) ||
      clean(el.closest('[data-automation-id="choiceItem"]')?.textContent) ||
      clean(el.closest("label")?.textContent) ||
      (el.getAttribute("role") ? clean(el.textContent) : "") ||
      clean(el.value) ||
      clean(el.title)
    );
  }

  function titleOf(item) {
    const t = item.querySelector(TITLE_SELECTOR);
    let s = clean(t ? t.innerText || t.textContent : "");
    if (!s) s = clean((item.innerText || "").split("\n").find((l) => l.trim()));
    // Pflichtfeld-Sternchen am Ende entfernen
    return s.replace(/\s*\*\s*$/, "");
  }

  function isChecked(el) {
    if (el.tagName === "INPUT") return el.checked;
    return el.getAttribute("aria-checked") === "true";
  }

  async function waitFor(fn, timeout = 1500) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const r = fn();
      if (r) return r;
      await sleep(50);
    }
    return null;
  }

  /* ---------------- Fragen erkennen ---------------- */

  function findItems() {
    return [...document.querySelectorAll(QUESTION_SELECTOR)]
      // verschachtelte Treffer (alte + neue Klasse am selben Baum) nur einmal
      .filter((el, _, all) => !all.some((o) => o !== el && o.contains(el)))
      .filter(isVisible);
  }

  function radioGroupKey(el, item) {
    if (el.tagName === "INPUT" && el.name) return "name:" + el.name;
    const g = el.closest("[role='radiogroup']");
    return g && item.contains(g) ? g : item;
  }

  function rowLabel(groupEls, item, index) {
    const first = groupEls[0];
    const g = first.closest("[role='radiogroup']");
    if (g && item.contains(g)) {
      const l = clean(g.getAttribute("aria-label")) || textOfIds(g.getAttribute("aria-labelledby"));
      if (l) return l;
    }
    const row = first.closest("tr, [role='row']");
    if (row) {
      const head = [...row.querySelectorAll("th, td, [role='rowheader'], [role='cell']")].find(
        (c) => !c.querySelector("input, [role='radio']") && clean(c.textContent)
      );
      if (head) return clean(head.textContent);
    }
    return "Zeile " + (index + 1);
  }

  function columnHeaders(item) {
    return [...item.querySelectorAll("[role='columnheader'], thead th")]
      .map((c) => clean(c.textContent))
      .filter(Boolean);
  }

  function findDropdownTrigger(item) {
    return [...item.querySelectorAll("[aria-haspopup='listbox'], [role='combobox']")].find((el) =>
      isVisible(el)
    );
  }

  function visibleOptions() {
    return [...document.querySelectorAll("[role='listbox'] [role='option'], [role='option']")]
      .filter(isVisible)
      .filter((el, _, all) => !all.some((o) => o !== el && o.contains(el)));
  }

  async function closeDropdown(trigger) {
    const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true };
    (document.activeElement || trigger).dispatchEvent(new KeyboardEvent("keydown", esc));
    await waitFor(() => visibleOptions().length === 0, 500);
    if (visibleOptions().length) trigger.click();
  }

  async function readDropdownOptions(trigger) {
    trigger.click();
    const opts = await waitFor(() => {
      const o = visibleOptions();
      return o.length ? o : null;
    });
    const labels = (opts || []).map(labelOf);
    await closeDropdown(trigger);
    return labels;
  }

  /** Analysiert einen Fragecontainer. Gibt null zurück, wenn nichts ausfüllbar ist. */
  async function analyze(item, id) {
    const base = { id, item, title: titleOf(item), images: [] };
    // Noch nicht geladene Bilder (lazy) zählen mit; nur kleine Symbole werden ignoriert.
    const srcs = [...item.querySelectorAll("img")]
      .filter((img) => isVisible(img) && (!img.complete || (img.naturalWidth >= 40 && img.naturalHeight >= 40)))
      .map((img) => img.currentSrc || img.src)
      .filter(Boolean);
    base.images = srcs.filter((src) => /^(https?:|data:image\/)/.test(src)).slice(0, 4);
    base.imagesOmitted = base.images.length < srcs.length;

    // Eingaben innerhalb einer Option (z. B. „Andere: ____“) zählen nicht als Textfrage.
    // Wrapper mit role=radio/checkbox, die selbst ein echtes <input> enthalten, nicht doppelt zählen.
    const pick = (sel, inputSel) =>
      [...item.querySelectorAll(sel)].filter(
        (el) => isUsable(el, item) && !(el.tagName !== "INPUT" && el.querySelector(inputSel))
      );
    const radios = pick("input[type='radio'], [role='radio']", "input[type='radio']");
    const checks = pick("input[type='checkbox'], [role='checkbox']", "input[type='checkbox']");

    if (radios.length) {
      const groups = new Map();
      for (const r of radios) {
        const k = radioGroupKey(r, item);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      }
      const list = [...groups.values()];
      if (list.length === 1) {
        return { ...base, kind: "single", optionEls: list[0], options: list[0].map(labelOf) };
      }
      const headers = columnHeaders(item);
      const n = list[0].length;
      const columns = headers.length >= n ? headers.slice(-n) : list[0].map(labelOf);
      return {
        ...base,
        kind: "matrix",
        groups: list,
        rows: list.map((g, i) => rowLabel(g, item, i)),
        columns,
      };
    }

    if (checks.length) {
      return { ...base, kind: "multi", optionEls: checks, options: checks.map(labelOf) };
    }

    const select = [...item.querySelectorAll("select")].find((s) => isVisible(s) && !s.disabled);
    if (select) {
      const opts = [...select.options].filter((o) => !o.disabled && clean(o.textContent));
      return { ...base, kind: "dropdown", selectEl: select, selectOpts: opts, options: opts.map((o) => clean(o.textContent)) };
    }

    const trigger = findDropdownTrigger(item);
    if (trigger) {
      const options = await readDropdownOptions(trigger);
      if (options.length) return { ...base, kind: "dropdown", trigger, options };
    }

    const texts = [...item.querySelectorAll(TEXT_INPUT_SELECTOR)].filter(
      (el) => isVisible(el) && !el.disabled && !el.readOnly
    );
    if (texts.length) {
      const t = texts[0];
      return {
        ...base,
        kind: "text",
        textEl: t,
        multiline: t.tagName === "TEXTAREA",
        placeholder: clean(t.getAttribute("placeholder")),
        inputType: t.tagName === "INPUT" ? t.type : "",
      };
    }
    return null;
  }

  function formTitle() {
    const t =
      document.querySelector('[data-automation-id="formTitle"]') ||
      document.querySelector(".office-form-title");
    return clean(t?.textContent) || document.title;
  }

  function formDescription() {
    const d =
      document.querySelector('[data-automation-id="formDescription"]') ||
      document.querySelector(".office-form-description");
    return clean(d?.innerText || d?.textContent).slice(0, 2000);
  }

  async function scan(scanId) {
    clearMarks();
    const items = findItems();
    const questions = [];
    const unsupported = [];
    for (const item of items) {
      const q = await analyze(item, questions.length + unsupported.length + 1);
      if (q) questions.push(q);
      else unsupported.push({ id: questions.length + unsupported.length + 1, title: titleOf(item) });
    }
    lastScan = { scanId, questions };

    // Nur serialisierbare Daten an das Hintergrundskript
    return {
      formTitle: formTitle(),
      formDescription: formDescription(),
      unsupported,
      questions: questions.map((q) => {
        const out = { id: q.id, type: q.kind, question: q.title };
        const full = clean(q.item.innerText || q.item.textContent);
        if (full && full !== q.title) out.context = full.slice(0, 2000);
        if (q.options) out.options = q.options;
        if (q.kind === "matrix") {
          out.rows = q.rows;
          out.columns = q.columns;
        }
        if (q.kind === "text") {
          out.multiline = q.multiline;
          if (q.placeholder) out.placeholder = q.placeholder;
          if (q.inputType && q.inputType !== "text") out.inputType = q.inputType;
        }
        if (q.images.length) out.images = q.images;
        if (q.imagesOmitted) out.imagesOmitted = true;
        return out;
      }),
    };
  }

  /* ---------------- Ausfüllen ---------------- */

  function setChecked(el, want) {
    if (isChecked(el) === want) return;
    el.click();
    // Manche Komponenten reagieren nur auf den Klick aufs Label
    if (isChecked(el) !== want) el.closest("label")?.click();
  }

  /** „1'234,50“ → „1234.50“ (Zahlenfelder verwerfen alles andere). */
  function toNumberValue(text) {
    let t = text.trim().replace(/['’\s]/g, "");
    if (t.includes(",") && t.includes(".")) {
      // Das letzte Zeichen von beiden ist das Dezimaltrennzeichen.
      t = t.lastIndexOf(",") > t.lastIndexOf(".") ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
    }
    return t.replace(",", ".");
  }

  /** „24.12.2026“ → „2026-12-24“ (Datumsfelder verwerfen alles andere). */
  function toDateValue(text) {
    const m = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/.exec(text.trim());
    return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : text.trim();
  }

  function setText(el, text) {
    if (el.type === "number") text = toNumberValue(text);
    else if (el.type === "date") text = toDateValue(text);
    el.focus();
    try {
      el.select();
    } catch (_) {}
    let ok = false;
    try {
      ok = document.execCommand("insertText", false, text);
    } catch (_) {}
    if (!ok || el.value !== text) {
      el.value = text;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.blur();
  }

  async function pickDropdown(q, index) {
    if (q.selectEl) {
      const opt = q.selectOpts[index];
      if (!opt) return false;
      q.selectEl.value = opt.value;
      q.selectEl.dispatchEvent(new Event("input", { bubbles: true }));
      q.selectEl.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    q.trigger.click();
    const opts = await waitFor(() => {
      const o = visibleOptions();
      return o.length ? o : null;
    });
    if (!opts) return false;
    // Über den Text zuordnen, Index nur als Rückfall
    const wanted = q.options[index];
    const target = opts.find((o) => labelOf(o) === wanted) || opts[index];
    if (!target) {
      await closeDropdown(q.trigger);
      return false;
    }
    target.click();
    return true;
  }

  /* ---------------- Markierungen ---------------- */

  // Jede Markierung legt eine Aufräumfunktion ab; clearMarks() macht alles rückgängig.
  let marks = [];
  function styleMark(el, css) {
    if (!el) return;
    for (const [k, v] of Object.entries(css)) el.style[k] = v;
    marks.push(() => {
      for (const k of Object.keys(css)) el.style[k] = "";
    });
  }
  function clearMarks() {
    for (const undo of marks) {
      try {
        undo();
      } catch (_) {}
    }
    marks = [];
  }

  const MARK_CSS = {
    unsure: { outline: "2px dashed #d6a028", outlineOffset: "4px" },
    lowConf: { outline: "2px dashed #d64545", outlineOffset: "4px" },
    wrongItem: { outline: "2px solid #d64545", outlineOffset: "4px" },
    correct: {
      background: "rgba(46,158,91,.28)",
      outline: "2px solid #2e9e5b",
      outlineOffset: "1px",
      borderRadius: "4px",
    },
    wrongPick: {
      background: "rgba(214,69,69,.22)",
      outline: "2px solid #d64545",
      outlineOffset: "1px",
      borderRadius: "4px",
    },
  };

  function markConfidence(item, confidence) {
    if (confidence === "high") return;
    styleMark(item, confidence === "low" ? MARK_CSS.lowConf : MARK_CSS.unsure);
  }

  /** Sichtbarer Kasten einer Option (Eingaben selbst sind oft unsichtbar). */
  function boxOf(el, matrix) {
    if (matrix) return el.closest("td, [role='cell'], [role='gridcell']") || el.closest("label") || el;
    return (
      el.closest("[data-automation-id='choiceItem']") ||
      el.closest("label") ||
      el.closest("[role='radio'], [role='checkbox']") ||
      el
    );
  }

  /** Kleiner Hinweis unter der Frage (z. B. korrekte Text- oder Dropdown-Antwort). */
  function addHint(item, label, text, color) {
    const d = document.createElement("div");
    d.style.cssText =
      `margin:8px 0 2px;padding:6px 8px;border-radius:6px;border-left:3px solid ${color};` +
      `background:${color}22;font:13px/1.4 system-ui,sans-serif;color:inherit;white-space:pre-wrap;word-break:break-word;`;
    const b = document.createElement("b");
    b.textContent = label + " ";
    d.append(b, document.createTextNode(text));
    item.appendChild(d);
    marks.push(() => d.remove());
  }

  /* ---------------- Bestehende Antworten ---------------- */

  /** Aktueller Zustand einer Frage oder null, wenn noch nichts beantwortet ist. */
  function currentAnswer(q) {
    if (q.kind === "single") {
      const i = q.optionEls.findIndex(isChecked);
      return i < 0 ? null : { choices: [i] };
    }
    if (q.kind === "multi") {
      const c = q.optionEls.map((el, i) => (isChecked(el) ? i : -1)).filter((i) => i >= 0);
      return c.length ? { choices: c } : null;
    }
    if (q.kind === "matrix") {
      const rows = q.groups.map((g) => g.findIndex(isChecked));
      return rows.some((c) => c >= 0) ? { rows } : null;
    }
    if (q.kind === "dropdown") {
      if (q.selectEl) {
        if (!q.selectEl.value) return null;
        const i = q.selectOpts.indexOf(q.selectEl.selectedOptions[0]);
        return i < 0 ? null : { choices: [i] };
      }
      const shown = clean(q.trigger.innerText || q.trigger.textContent);
      let i = q.options.indexOf(shown);
      if (i < 0) {
        // Längster passender Anfang, nur an einer Wortgrenze („1“ passt nicht auf „10“).
        q.options.forEach((o, j) => {
          if (!o || !shown.startsWith(o) || /^[\p{L}\p{N}]/u.test(shown.slice(o.length))) return;
          if (i < 0 || o.length > q.options[i].length) i = j;
        });
      }
      return i < 0 ? null : { choices: [i] };
    }
    if (q.kind === "text") {
      const v = q.textEl.value || "";
      return v.trim() ? { text: v } : null;
    }
    return null;
  }

  function normText(s) {
    let t = clean(s).toLowerCase().replace(/[.!]+$/, "");
    // Zahlen tolerant vergleichen: „3,50“ == „3.5“, Tausender-Apostroph ignorieren
    const num = t.replace(/['’\s]/g, "").replace(",", ".");
    if (/^-?\d+(\.\d+)?$/.test(num)) return String(parseFloat(num));
    return t;
  }

  /**
   * Vergleicht eine bestehende Antwort mit Claudes Antwort und markiert Abweichungen.
   * Nichts wird verändert. Rückgabe: "kept" (stimmt), "wrong" oder "skipped" (keine Antwort zum Vergleichen).
   */
  function checkExisting(q, cur, a) {
    if (q.kind === "text" ? !a.text : !a.choices?.length) return "skipped";
    if (q.kind === "single" || q.kind === "multi") {
      const want = new Set(a.choices || []);
      const have = new Set(cur.choices);
      const same = want.size === have.size && [...want].every((i) => have.has(i));
      if (same) return "kept";
      styleMark(q.item, MARK_CSS.wrongItem);
      q.optionEls.forEach((el, i) => {
        if (want.has(i)) styleMark(boxOf(el), MARK_CSS.correct);
        else if (have.has(i)) styleMark(boxOf(el), MARK_CSS.wrongPick);
      });
      return "wrong";
    }
    if (q.kind === "dropdown") {
      const want = a.choices?.[0];
      if (want === cur.choices[0]) return "kept";
      styleMark(q.item, MARK_CSS.wrongItem);
      styleMark(q.selectEl || q.trigger, MARK_CSS.wrongPick);
      addHint(q.item, "✓ Korrekt:", q.options[want] ?? `#${want + 1}`, "#2e9e5b");
      return "wrong";
    }
    if (q.kind === "text") {
      if (normText(a.text) === normText(cur.text)) return "kept";
      // Freitext lässt sich nicht sinnvoll als „falsch“ bewerten → nur Vorschlag zeigen.
      if (q.multiline) {
        addHint(q.item, "💡 Vorschlag von Claude:", a.text, "#2c6bb0");
        return "kept";
      }
      styleMark(q.item, MARK_CSS.wrongItem);
      styleMark(q.textEl, MARK_CSS.wrongPick);
      addHint(q.item, "✓ Korrekt:", a.text, "#2e9e5b");
      return "wrong";
    }
    return "kept";
  }

  /* ---------------- Ausfüllen ---------------- */

  /** Steht die gescannte Frage noch auf der Seite? (Forms kann Elemente für die nächste Seite wiederverwenden.) */
  function isStale(q) {
    return !isVisible(q.item) || titleOf(q.item) !== q.title;
  }

  /** Wartet kurz, bis alle Optionen den gewünschten Zustand haben. Neu gerenderte Elemente gelten als ok. */
  async function settled(pairs) {
    return !!(await waitFor(() => pairs.every(([el, want]) => !el.isConnected || isChecked(el) === want), 500));
  }

  async function fill(answers) {
    clearMarks();
    const byId = new Map(answers.map((a) => [a.id, a]));
    // filled = neu ausgefüllt · kept = war schon richtig beantwortet · wrong = bestehende Antwort weicht ab
    // skipped = nicht beurteilt (persönliche Angabe oder keine Antwort zum Vergleichen)
    const result = { filled: [], failed: [], kept: [], wrong: [], skipped: [], current: {} };
    if (lastScan.questions.every(isStale)) {
      return { ...result, failed: lastScan.questions.map((q) => q.id), stale: true };
    }
    for (const q of lastScan.questions) {
      const a = byId.get(q.id);
      if (!a || isStale(q)) {
        result.failed.push(q.id);
        continue;
      }
      try {
        const cur = currentAnswer(q);
        if (cur) result.current[q.id] = cur;
        if (a.personal) {
          result.skipped.push(q.id);
          continue;
        }

        // Matrix: leere Zeilen ausfüllen, beantwortete Zeilen nur prüfen.
        if (q.kind === "matrix") {
          const set = [];
          let wrongAny = false;
          (a.rows || []).forEach((col, r) => {
            const group = q.groups[r];
            const el = group?.[col];
            if (!el) return;
            const have = cur ? cur.rows[r] : -1;
            if (have < 0) {
              setChecked(el, true);
              set.push([el, true]);
            } else if (have !== col) {
              wrongAny = true;
              styleMark(boxOf(el, true), MARK_CSS.correct);
              styleMark(boxOf(group[have], true), MARK_CSS.wrongPick);
            }
          });
          await sleep(40);
          const setOk = await settled(set);
          if (wrongAny) {
            styleMark(q.item, MARK_CSS.wrongItem);
            result.wrong.push(q.id);
          } else if (set.length && !setOk) {
            result.failed.push(q.id);
          } else if (set.length) {
            result.filled.push(q.id);
            markConfidence(q.item, a.confidence);
          } else if (cur) result.kept.push(q.id);
          else result.failed.push(q.id);
          continue;
        }

        if (cur) {
          result[checkExisting(q, cur, a)].push(q.id);
          continue;
        }

        let ok = false;
        if (q.kind === "single") {
          const el = q.optionEls[a.choices?.[0]];
          if (el) {
            setChecked(el, true);
            ok = await settled([[el, true]]);
          }
        } else if (q.kind === "multi") {
          const want = new Set(a.choices || []);
          q.optionEls.forEach((el, i) => setChecked(el, want.has(i)));
          ok = want.size > 0 && (await settled(q.optionEls.map((el, i) => [el, want.has(i)])));
        } else if (q.kind === "dropdown") {
          ok = a.choices?.length ? await pickDropdown(q, a.choices[0]) : false;
        } else if (q.kind === "text") {
          if (a.text) {
            setText(q.textEl, a.text);
            // Zahlen- und Datumsfelder verwerfen ungültige Werte stillschweigend.
            await sleep(40);
            ok = !q.textEl.isConnected || q.textEl.value.trim() !== "";
          }
        }
        // Forms rendert nach Änderungen neu – kurz Luft lassen
        await sleep(40);
        if (ok) {
          result.filled.push(q.id);
          markConfidence(q.item, a.confidence);
        } else result.failed.push(q.id);
      } catch (_) {
        result.failed.push(q.id);
      }
    }
    return result;
  }

  /* ---------------- Nachrichten ---------------- */

  browser.runtime.onMessage.addListener((msg) => {
    if (msg.type === "formsScan") {
      // Frames ohne Fragen bleiben stumm, damit der Frame mit dem Formular antwortet.
      if (!findItems().length) return;
      return scan(msg.scanId);
    }
    if (msg.type === "formsFill") {
      if (!lastScan || lastScan.scanId !== msg.scanId) return;
      return fill(msg.answers || []);
    }
  });
})();
