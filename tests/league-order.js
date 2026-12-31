"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

async function run() {
  const A = { id: "101", sport: "nfl", name: "Football", season: "2026" };
  const B = { id: "102", sport: "nba", name: "Basketball", season: "2026" };
  const C = { id: "103", sport: "nba", name: "Third league", season: "2026" };
  const hidden = { id: "104", sport: "other", name: "Unsupported" };
  const storage = new Map([["listV2", true], ["leagues", [A, hidden, B, C]]]);
  const writes = [];
  const nodes = new Map();
  const node = sel => {
    if (!nodes.has(sel)) nodes.set(sel, {
      innerHTML: "", textContent: "", setAttribute() {}, removeAttribute() {},
    });
    return nodes.get(sel);
  };
  const handlers = {};
  const DH = {
    fmt: { esc: String }, sleeper: {}, migrateOldSettings() {},
    sports: { nfl: { short: "NFL", label: "Football" }, nba: { short: "NBA", label: "Basketball" } },
    store: {
      get: (k, d) => structuredClone(storage.get(k) ?? d),
      set: (k, value) => { storage.set(k, structuredClone(value)); writes.push(k); },
      league: () => ({ get: (_, d) => d }),
    },
    sync: { subscribe() {}, start() {}, enabled: () => false },
  };
  const env = vm.createContext({
    DH, document: { querySelector: sel => sel.includes("[aria-current]") ? null : node(sel),
      querySelectorAll: () => [], addEventListener: (kind, handler) => { handlers[kind] = handler; } },
    location: { hash: "#/leagues" }, localStorage: { getItem: () => "1" }, addEventListener() {},
  });
  env.window = env;
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../js/app.js"), "utf8"), env);
  const order = () => [...node("#league-tabs").innerHTML.matchAll(/href="#\/(\d+)"/g)].map(m => m[1]);
  const saved = () => storage.get("leagues").map(l => l.id);
  const click = async (dataset) => handlers.click({ target: { closest: () => ({ dataset, hasAttribute: () => false }) } });
  assert.deepEqual(order(), [A.id, B.id, C.id]);
  assert.match(node("#main").innerHTML, /Move Football up" disabled/);
  assert.match(node("#main").innerHTML, /Move Third league down" disabled/);
  await click({ orderLeague: C.id, orderDirection: "up" });
  assert.deepEqual(order(), [A.id, C.id, B.id]);
  assert.deepEqual(saved(), [A.id, hidden.id, C.id, B.id]);
  assert.equal(writes.at(-1), "leagues");
  assert.match(node("[data-league-order-status]").textContent, /position 2 of 3/);
  await click({ orderLeague: C.id, orderDirection: "up" });
  assert.deepEqual(order(), [C.id, A.id, B.id]);
  assert.deepEqual(saved(), [C.id, hidden.id, A.id, B.id]);
  const before = writes.length;
  await click({ orderLeague: C.id, orderDirection: "up" });
  await click({ orderLeague: B.id, orderDirection: "down" });
  await click({ orderLeague: hidden.id, orderDirection: "down" });
  await click({ orderLeague: A.id, orderDirection: "bogus" });
  assert.equal(writes.length, before);
  await click({ remove: C.id });
  await click({ remove: A.id });
  assert.deepEqual(order(), [B.id]);
  assert.doesNotMatch(node("#main").innerHTML, /data-order-league=/);
  console.log("League order, boundary handling and persistence passed");
}
run().catch(e => { console.error(e); process.exitCode = 1; });
