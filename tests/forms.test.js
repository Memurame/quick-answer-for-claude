"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { formsPage, question, answer } = require("./helpers");

const radios = (name, n = 2, checked = -1) =>
  Array.from({ length: n }, (_, i) =>
    `<label><input type="radio" name="${name}" ${i === checked ? "checked" : ""}>Option ${i}</label>`).join("");

async function textCase(attrs, text) {
  const p = formsPage(question("Frage", `<input ${attrs}>`));
  await p.scan();
  const r = await p.fill(answer(1, { text }));
  return { r, value: p.doc.querySelector("input").value };
}

test("Zahlenfeld: Komma und Tausender-Apostroph werden umgewandelt", async () => {
  for (const [given, want] of [["3,50", "3.50"], ["1'234,5", "1234.5"], ["1.234,5", "1234.5"], ["-2", "-2"]]) {
    const { r, value } = await textCase('type="number"', given);
    assert.equal(value, want);
    assert.deepEqual([...r.filled], [1]);
  }
});

test("Datumsfeld: Schweizer Format wird umgewandelt", async () => {
  const { r, value } = await textCase('type="date"', "4.12.2026");
  assert.equal(value, "2026-12-04");
  assert.deepEqual([...r.filled], [1]);
});

test("Verworfene Werte gelten nicht als ausgefüllt", async () => {
  for (const type of ["number", "date"]) {
    const { r, value } = await textCase(`type="${type}"`, "ungefähr morgen");
    assert.equal(value, "");
    assert.deepEqual([...r.filled], []);
    assert.deepEqual([...r.failed], [1]);
  }
});

test("Auswahlfragen werden ausgefüllt", async () => {
  const p = formsPage(
    question("Single", radios("a")) +
    question("Multi", '<label><input type="checkbox">A</label><label><input type="checkbox">B</label><label><input type="checkbox">C</label>') +
    question("Matrix", `<div role="radiogroup" aria-label="Z1">${radios("m1")}</div><div role="radiogroup" aria-label="Z2">${radios("m2")}</div>`)
  );
  await p.scan();
  const r = await p.fill(answer(1, { choices: [1] }), answer(2, { choices: [0, 2] }), answer(3, { rows: [0, 1] }));
  assert.deepEqual([...r.filled], [1, 2, 3]);
  assert.deepEqual([...p.doc.querySelectorAll("input")].map((i) => +i.checked), [0, 1, 1, 0, 1, 1, 0, 0, 1]);
});

test("Option, die sich nicht setzen lässt, gilt als fehlgeschlagen", async () => {
  const p = formsPage(question("Single", radios("a")));
  p.doc.addEventListener("click", (e) => e.preventDefault());
  await p.scan();
  const r = await p.fill(answer(1, { choices: [1] }));
  assert.deepEqual([...r.failed], [1]);
});

test("Gewechselte Seite: nichts eintragen und melden", async () => {
  const weg = formsPage(question("Alt", radios("a")));
  await weg.scan();
  weg.doc.body.innerHTML = "<p>Seite 2</p>";
  const r1 = await weg.fill(answer(1, { choices: [0] }));
  assert.equal(r1.stale, true);
  assert.deepEqual([...r1.filled], []);

  // Gleiche Elemente, neue Frage
  const neu = formsPage(question("Alt", radios("a")));
  await neu.scan();
  neu.doc.querySelector("span").textContent = "Neu";
  const r2 = await neu.fill(answer(1, { choices: [0] }));
  assert.equal(r2.stale, true);
  assert.equal(neu.doc.querySelector("input").checked, false);
});

async function dropdownCase(shown, options, choice) {
  const p = formsPage(question("Anzahl", `<div role="combobox">${shown}</div>`) + '<div id="lb"></div>');
  const lb = p.doc.getElementById("lb");
  const box = p.doc.querySelector("[role=combobox]");
  box.onclick = () => {
    lb.innerHTML = lb.innerHTML
      ? ""
      : `<div role="listbox">${options.map((o) => `<div role="option">${o}</div>`).join("")}</div>`;
    lb.querySelectorAll("[role=option]").forEach((o) => (o.onclick = () => {
      box.textContent = o.textContent;
      lb.innerHTML = "";
    }));
  };
  await p.scan();
  return { r: await p.fill(answer(1, { choices: [choice] })), box };
}

test("Dropdown: „10“ wird nicht als „1“ gelesen", async () => {
  const { r } = await dropdownCase("10", ["1", "10"], 1);
  assert.deepEqual([...r.kept], [1]);
  assert.deepEqual([...r.wrong], []);
});

test("Dropdown: Platzhalter gilt nicht als Antwort", async () => {
  const { r, box } = await dropdownCase("Select your answer", ["S", "M"], 1);
  assert.deepEqual([...r.filled], [1]);
  assert.equal(box.textContent, "M");
});

test("Persönliche Angaben werden weder ausgefüllt noch bewertet", async () => {
  const p = formsPage(question("Name", '<input type="text" value="Muster Hans">') + question("E-Mail", '<input type="email">'));
  await p.scan();
  const r = await p.fill(answer(1, { text: "Max", personal: true }), answer(2, { text: "a@b.ch", personal: true }));
  assert.deepEqual([...r.skipped], [1, 2]);
  assert.deepEqual([...r.wrong], []);
  assert.deepEqual([...p.doc.querySelectorAll("input")].map((i) => i.value), ["Muster Hans", ""]);
  assert.equal(p.doc.querySelector("[data-automation-id=questionItem]").style.outline, "");
});

test("Abweichende bestehende Antwort wird markiert, nicht überschrieben", async () => {
  const p = formsPage(question("Single", radios("a", 2, 0)));
  await p.scan();
  const r = await p.fill(answer(1, { choices: [1] }));
  assert.deepEqual([...r.wrong], [1]);
  assert.equal(p.doc.querySelector("input").checked, true);
});
