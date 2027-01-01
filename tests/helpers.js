"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

/** Lädt forms.js in eine simulierte Seite. */
function formsPage(html) {
  const { window } = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  let listener;
  window.browser = { runtime: { onMessage: { addListener: (f) => (listener = f) } } };
  // jsdom kennt kein Layout: alles, was im Dokument hängt, gilt als sichtbar.
  window.Element.prototype.getClientRects = function () {
    return this.isConnected ? [1] : [];
  };
  window.eval(read("forms.js"));
  const doc = window.document;
  return {
    doc,
    scan: () => listener({ type: "formsScan", scanId: "s" }),
    fill: (...answers) => listener({ type: "formsFill", scanId: "s", answers }),
  };
}

const question = (title, body) =>
  `<div data-automation-id="questionItem"><span data-automation-id="questionTitle">${title}</span>${body}</div>`;

const answer = (id, o) => ({
  id, choices: [], rows: [], text: "", personal: false, note: "", confidence: "high", ...o,
});

module.exports = { read, formsPage, question, answer };
