/* Quick Answer for Claude – Content-Script */
"use strict";

(() => {
  if (window.__quickAnswerForClaude) return;
  window.__quickAnswerForClaude = true;

  const isTop = window === window.top;

  /* ---------------- Einfügen ---------------- */

  function deepActiveElement() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  const TEXT_INPUT_TYPES = /^(text|search|url|tel|email|number|password|)$/i;

  function insertText(text) {
    const el = deepActiveElement();
    if (!el) return false;
    const isInput =
      el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && TEXT_INPUT_TYPES.test(el.type || ""));
    const isEditable = el.isContentEditable;
    if (!isInput && !isEditable) return false;
    if (el.disabled || el.readOnly) return false;

    el.focus();
    // execCommand erhält Undo-Verlauf und löst die Events aus, auf die Frameworks (React, Vue …) hören.
    let ok = false;
    try {
      ok = document.execCommand("insertText", false, text);
    } catch (_) {}
    if (ok) return true;

    if (isInput) {
      try {
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? el.value.length;
        el.setRangeText(text, start, end, "end");
      } catch (_) {
        el.value = text; // z. B. type=number unterstützt keine Selection
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(document.createTextNode(text));
      range.collapse(false);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return true;
    }
    return false;
  }

  /* ---------------- Toast (nur Top-Frame) ---------------- */

  let toastHost = null;
  let toastTimer = null;

  function ensureToast() {
    if (toastHost && toastHost.isConnected) return toastHost;
    toastHost = document.createElement("div");
    toastHost.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:16px;bottom:16px;";
    const root = toastHost.attachShadow({ mode: "closed" });
    root.innerHTML = `
      <style>
        .t { font: 12px/1.35 system-ui, sans-serif; width: max-content; max-width: min(340px, calc(100vw - 32px));
             padding: 8px 10px; border-radius: 10px; background: #1f1e1c; color: #f5f4ef;
             box-shadow: 0 6px 24px rgba(0,0,0,.35); word-break: break-word; opacity: .97; }
        .t.error { background: #8a1c1c; }
        .t.info { background: #2c4a6b; }
        .top { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
        .h { font-size: 11px; opacity: .7; flex: 1; }
        .x { all: unset; cursor: pointer; opacity: .6; font-size: 13px; padding: 0 2px; }
        .x:hover { opacity: 1; }
        .c { all: unset; cursor: pointer; font-size: 11px; padding: 1px 7px; border-radius: 4px;
             background: rgba(255,255,255,.14); }
        .c:hover { background: rgba(255,255,255,.26); }
        .c[hidden] { display: none; }
        .b { max-height: min(45vh, 380px); overflow: auto; white-space: pre-wrap; }
        .b.rich { white-space: normal; }
        .b .cqa-main { font-size: 1.1em; }
        .t.compact { max-width: min(280px, calc(100vw - 32px)); padding: 5px 11px; border-radius: 12px;
                     opacity: .88; box-shadow: 0 3px 12px rgba(0,0,0,.25); cursor: default; }
        .t.compact .top { display: none; }
        .t.compact .b { white-space: normal; max-height: none; overflow: visible; }
        .spin { display: inline-block; width: 8px; height: 8px; margin-right: 6px; border-radius: 50%;
                border: 1.5px solid currentColor; border-right-color: transparent; vertical-align: -1px;
                animation: r .8s linear infinite; opacity: .7; }
        @keyframes r { to { transform: rotate(360deg); } }
      </style>
      <div class="t"><div class="top"><div class="h"></div><button class="c" title="Antwort in die Zwischenablage kopieren" hidden>Kopieren</button><button class="c d" title="Fragen, alle Antworten und die korrekte Lösung als Datei speichern" hidden>Herunterladen</button><button class="x" title="Schliessen">✕</button></div><div class="b"></div></div>`;
    toastHost._box = root.querySelector(".t");
    toastHost._head = root.querySelector(".h");
    toastHost._body = root.querySelector(".b");
    toastHost._copy = root.querySelector(".c:not(.d)");
    toastHost._dl = root.querySelector(".d");
    toastHost._dl.addEventListener("click", async () => {
      const btn = toastHost._dl;
      try {
        await browser.runtime.sendMessage({ type: "downloadForms", id: toastHost._downloadId });
        btn.textContent = "Gespeichert ✓";
      } catch (_) {
        btn.textContent = "Fehlgeschlagen";
      }
      setTimeout(() => (btn.textContent = "Herunterladen"), 1500);
    });
    if (window.CQARender) {
      const style = document.createElement("style");
      style.textContent = window.CQARender.CSS + window.CQARender.COMPACT_CSS;
      root.appendChild(style);
    }
    root.querySelector(".x").addEventListener("click", hideToast);
    toastHost._copy.addEventListener("click", async () => {
      const btn = toastHost._copy;
      try {
        await browser.runtime.sendMessage({ type: "copyText", text: toastHost._text || "" });
        btn.textContent = "Kopiert ✓";
      } catch (_) {
        btn.textContent = "Fehlgeschlagen";
      }
      setTimeout(() => (btn.textContent = "Kopieren"), 1200);
    });
    // Beim Lesen nicht automatisch ausblenden; kompaktes Popup klappt zur vollen Ansicht auf.
    toastHost._box.addEventListener("mouseenter", () => {
      clearTimeout(toastTimer);
      const p = toastHost?._payload;
      if (p && toastHost._box.classList.contains("compact") && p.kind !== "loading") {
        renderToast(toastHost, p, false);
      }
    });
    toastHost._box.addEventListener("mouseleave", () => {
      if (toastHost?._kind && toastHost._kind !== "loading") toastTimer = setTimeout(hideToast, 4000);
    });
    (document.body || document.documentElement).appendChild(toastHost);
    return toastHost;
  }

  function hideToast() {
    clearTimeout(toastTimer);
    if (toastHost) toastHost.remove();
    toastHost = null;
  }

  function showToast(payload) {
    const host = ensureToast();
    const { kind, structured } = payload;
    host._kind = kind;
    host._payload = payload;
    // Fehler immer ausführlich, damit sie nicht übersehen werden.
    const compact = payload.style === "compact" && kind !== "error";
    renderToast(host, payload, compact);
    clearTimeout(toastTimer);
    if (kind !== "loading") {
      let ms;
      if (compact) {
        const list = kind === "answer" && (structured?.items?.length || payload.compact);
        ms = list || structured?.kind === "number" ? 8000 : 3000;
      } else {
        // Längere Antworten länger stehen lassen.
        ms = kind === "answer" ? (structured?.items?.length ? 25000 : 15000) : 5000;
      }
      toastTimer = setTimeout(hideToast, ms);
    }
  }

  function renderToast(host, payload, compact) {
    const { kind, text, head, structured, copy, download } = payload;
    host._box.className =
      "t " + (kind === "error" ? "error" : kind === "info" ? "info" : "") + (compact ? " compact" : "");
    if (compact) {
      host._text = text;
      if (kind === "loading") {
        const s = document.createElement("span");
        s.className = "spin";
        host._body.replaceChildren(s, document.createTextNode("Claude"));
      } else if (kind === "answer" && window.CQARender) {
        host._body.replaceChildren(window.CQARender.renderCompact(structured, payload));
      } else {
        host._body.textContent = text;
      }
      return;
    }
    const heads = {
      loading: "Claude",
      answer: "Antwort",
      error: "Fehler",
      info: "Hinweis",
    };
    host._head.textContent = head || heads[kind] || "Claude";
    host._text = text;
    host._copy.hidden = kind !== "answer" || !text || copy === false;
    host._downloadId = download || null;
    host._dl.hidden = !download;
    const rich = kind === "answer" && structured && window.CQARender;
    host._body.classList.toggle("rich", !!rich);
    if (rich) host._body.replaceChildren(window.CQARender.render(structured, text));
    else host._body.textContent = text;
  }

  /* ---------------- Bereichsauswahl ---------------- */

  function selectRegion() {
    hideToast();
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.style.cssText =
        "all:initial;position:fixed;inset:0;z-index:2147483647;cursor:crosshair;" +
        "background:rgba(0,0,0,.25);user-select:none;";
      const box = document.createElement("div");
      box.style.cssText =
        "all:initial;position:fixed;border:2px solid #d97757;background:rgba(255,255,255,.08);" +
        "box-shadow:0 0 0 99999px rgba(0,0,0,.25);display:none;pointer-events:none;";
      const hint = document.createElement("div");
      hint.textContent = "Bereich aufziehen · Esc = abbrechen · Enter = ganzer sichtbarer Bereich";
      hint.style.pointerEvents = "none";
      hint.style.cssText =
        "all:initial;position:fixed;top:12px;left:50%;transform:translateX(-50%);" +
        "font:13px system-ui,sans-serif;color:#fff;background:#1f1e1c;padding:6px 10px;border-radius:6px;";
      overlay.append(box, hint);
      document.documentElement.appendChild(overlay);

      let start = null;
      let rect = null;

      const finish = (result) => {
        overlay.remove();
        window.removeEventListener("keydown", onKey, true);
        // Zwei Frames warten, damit das Overlay garantiert nicht im Screenshot landet.
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(result)));
      };

      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish({ cancelled: true });
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          finish({ full: true });
        }
      };
      window.addEventListener("keydown", onKey, true);

      overlay.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return finish({ cancelled: true });
        e.preventDefault();
        start = { x: e.clientX, y: e.clientY };
        hint.style.display = "none";
      });
      overlay.addEventListener("mousemove", (e) => {
        if (!start) return;
        const x = Math.min(start.x, e.clientX);
        const y = Math.min(start.y, e.clientY);
        const w = Math.abs(e.clientX - start.x);
        const h = Math.abs(e.clientY - start.y);
        rect = { x, y, width: w, height: h };
        overlay.style.background = "transparent";
        Object.assign(box.style, {
          display: "block",
          left: x + "px",
          top: y + "px",
          width: w + "px",
          height: h + "px",
        });
      });
      overlay.addEventListener("mouseup", () => {
        if (!rect || rect.width < 8 || rect.height < 8) return finish({ cancelled: true });
        finish({
          ...rect,
          dpr: window.devicePixelRatio || 1,
        });
      });
    });
  }

  /* ---------------- Nachrichten ---------------- */

  browser.runtime.onMessage.addListener((msg) => {
    if (msg.type === "insert") {
      // Nur der Frame mit Fokus antwortet; andere Frames bleiben stumm.
      if (!document.hasFocus()) return;
      const ok = insertText(msg.text);
      return ok ? Promise.resolve(true) : undefined;
    }
    if (!isTop) return;
    if (msg.type === "toast") {
      showToast(msg);
      return;
    }
    if (msg.type === "selectRegion") {
      return selectRegion();
    }
  });
})();
