"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { read, answer } = require("./helpers");

const tick = () => new Promise((r) => setTimeout(r, 20));

/** Lädt background.js mit nachgebauter WebExtension-API. */
async function background({ store = {}, onTab = async () => {}, reply } = {}) {
  const env = { store: { apiKey: "test", ...store }, requests: [], toasts: [], notes: [], copied: [], captures: 0 };
  const on = {};
  const ev = (name) => ({ addListener: (f) => (on[name] = f) });
  const local = {
    get: async (k) => structuredClone(Object.fromEntries([k].flat().filter((x) => x in env.store).map((x) => [x, env.store[x]]))),
    set: async (o) => void Object.assign(env.store, structuredClone(o)),
    remove: async (k) => void [k].flat().forEach((x) => delete env.store[x]),
  };
  const browser = {
    storage: { local },
    commands: { onCommand: ev("command"), getAll: async () => [] },
    menus: { removeAll: async () => {}, create() {}, onClicked: ev("menu") },
    runtime: { onMessage: ev("message"), openOptionsPage() {}, getURL: (p) => p },
    notifications: { create: async (n) => void env.notes.push(n.message) },
    tabs: {
      query: async () => [{ id: 1, url: "https://example.org/", windowId: 1 }],
      executeScript: async () => ["Frage?"],
      captureVisibleTab: async () => (env.captures++, "data:image/png;base64,"),
      sendMessage: async (_id, m) => {
        const r = await onTab(m);
        if (m.type === "toast") env.toasts.push(m);
        return r;
      },
    },
  };
  const fetch = async (url, init) => {
    if (!String(url).startsWith("https://api.anthropic.com/")) return { ok: false };
    env.requests.push(JSON.parse(init.body));
    const data = await reply(env.requests.at(-1), init);
    return { ok: true, status: 200, json: async () => data };
  };
  const navigator = { clipboard: { writeText: async (t) => void env.copied.push(t) } };
  vm.runInNewContext(read("background.js"), {
    browser, fetch, navigator, console, setTimeout, clearTimeout, URL, Blob, AbortSignal, structuredClone,
  });
  await tick();
  return Object.assign(env, {
    command: (c) => on.command(c),
    message: (m) => on.message(m),
  });
}

const msg = (obj, stop = "end_turn") => ({
  model: "m", stop_reason: stop, content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj) }],
});
const ANSWER = { kind: "text", items: [], answer: "42", note: "", confidence: "high" };

test("Textfrage: Antwort wird gespeichert und kopiert", async () => {
  const b = await background({ reply: () => msg(ANSWER) });
  await b.command("ask-selection");
  assert.equal(b.store.history[0].status, "done");
  assert.equal(b.store.activeAnswer.text, "42");
  assert.deepEqual(b.copied, ["42"]);
});

test("Unbrauchbare Antworten werden zum Fehler und nicht kopiert", async () => {
  for (const [r, re] of [
    [msg('{"kind":"text","ans', "max_tokens"), /abgeschnitten/],
    [msg('{"kind":"te'), /nicht gelesen/],
    [msg("{}", "schema_enforcement_failed"), /Antwortformat/],
  ]) {
    const b = await background({ reply: () => r });
    await b.command("ask-selection");
    assert.equal(b.store.history[0].status, "error");
    assert.match(b.store.history[0].answer, re);
    assert.deepEqual(b.copied, []);
    assert.equal(b.store.activeAnswer, undefined);
  }
});

test("Screenshot ohne Content-Script: nichts senden, Systemmeldung zeigen", async () => {
  const b = await background({ onTab: async () => { throw new Error("no receiver"); } });
  await b.command("capture-region");
  assert.equal(b.captures, 0);
  assert.equal(b.requests.length, 0);
  assert.match(b.notes[0], /nichts gesendet/);
});

test("Löschen und Leeren entfernen auch die aktuelle Antwort", async () => {
  const store = () => ({ history: [{ id: "a" }, { id: "b" }], activeAnswer: { id: "a", text: "x" } });
  let b = await background({ store: store() });
  await b.message({ type: "deleteEntry", id: "b" });
  assert.ok(b.store.activeAnswer);
  await b.message({ type: "deleteEntry", id: "a" });
  assert.equal(b.store.activeAnswer, undefined);

  b = await background({ store: store() });
  await b.message({ type: "clearHistory" });
  assert.equal(b.store.activeAnswer, undefined);
  assert.equal(b.store.history.length, 0);
});

const scanOf = (q) => ({ formTitle: "F", formDescription: "", unsupported: [], questions: [{ id: 1, type: "text", question: "Q", ...q }] });

test("Forms: fehlendes Bild wird gemeldet und als unsicher markiert", async () => {
  let sent;
  const b = await background({
    onTab: async (m) => {
      if (m.type === "formsScan") return scanOf({ images: ["https://example.org/x.png"] });
      if (m.type === "formsFill") return (sent = m.answers), { filled: [1] };
    },
    reply: () => msg({ answers: [answer(1, { text: "A" })] }),
  });
  await b.command("fill-forms");
  assert.match(JSON.stringify(b.requests[0].messages), /fehlt mindestens ein Bild: 1/);
  assert.equal(sent[0].confidence, "low");
  assert.match(b.toasts.at(-1).text, /Bild fehlte bei Frage 1/);
});

test("Forms: verlassene Seite wird gemeldet", async () => {
  const b = await background({
    onTab: async (m) => {
      if (m.type === "formsScan") return scanOf();
      if (m.type === "formsFill") throw new Error("weg");
    },
    reply: () => msg({ answers: [answer(1, { text: "A" })] }),
  });
  await b.command("fill-forms");
  assert.match(b.toasts.at(-1).text, /nichts eingetragen/);
  assert.equal(b.store.history[0].status, "done");
});

test("Forms: persönliche Angaben werden geleert", async () => {
  let sent;
  const b = await background({
    onTab: async (m) => {
      if (m.type === "formsScan") return scanOf();
      if (m.type === "formsFill") return (sent = m.answers), { skipped: [1] };
    },
    reply: () => msg({ answers: [answer(1, { text: "Max", personal: true })] }),
  });
  await b.command("fill-forms");
  assert.equal(sent[0].text, "");
  assert.match(b.store.history[0].answer, /persönliche Angabe/);
});

test("Hängengebliebene Einträge werden beim Start abgeschlossen", async () => {
  const b = await background({ store: { history: [{ id: "a", status: "pending" }, { id: "b", status: "done", answer: "x" }] } });
  assert.deepEqual(b.store.history.map((e) => e.status), ["error", "done"]);
});

test("Zeitüberschreitung wird als Fehler gemeldet", async () => {
  const real = AbortSignal.timeout;
  AbortSignal.timeout = () => real.call(AbortSignal, 10);
  try {
    const b = await background({
      reply: (_body, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))),
    });
    const keepAlive = setTimeout(() => {}, 1000);
    await b.command("ask-selection");
    clearTimeout(keepAlive);
    assert.match(b.store.history[0].answer, /Zeitüberschreitung/);
  } finally {
    AbortSignal.timeout = real;
  }
});

test("Forms: doppeltes Auslösen sendet nur eine Anfrage, danach geht es wieder", async () => {
  const b = await background({
    onTab: async (m) => (m.type === "formsScan" ? scanOf() : m.type === "formsFill" ? { filled: [1] } : undefined),
    reply: async () => (await tick(), msg({ answers: [answer(1, { text: "A" })] })),
  });
  await Promise.all([b.command("fill-forms"), b.command("fill-forms")]);
  assert.equal(b.requests.length, 1);
  await b.command("fill-forms");
  assert.equal(b.requests.length, 2);
});
