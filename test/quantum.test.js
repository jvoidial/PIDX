"use strict";

// Quantum Control System: invariants, state machine, and enforcement.
const fs = require("fs");
const path = require("path");
const { boot, wait, suite, ROOT } = require("./harness");

const HIGH = "0x1111111111111111111111111111111111111111";

function makeEth() {
  const handlers = {};
  return {
    handlers,
    ethereum: {
      request: async ({ method }) => {
        if (method === "eth_requestAccounts") return [HIGH];
        if (method === "eth_chainId") return "0x2105";
        if (method === "wallet_switchEthereumChain") return null;
        return null;
      },
      on: (ev, fn) => { handlers[ev] = fn; }
    }
  };
}

function makeFetch(code) {
  return (url, init) => {
    if (init && init.method === "POST") {
      const body = JSON.parse(init.body);
      if (body.method === "eth_call") {
        const data = String((body.params[0] || {}).data || "");
        const holder = data.length >= 40 ? data.slice(-40).toLowerCase() : "";
        if (data.startsWith("0x70a08231") && holder === HIGH.slice(2).toLowerCase()) {
          return { ok: true, status: 200, json: async () => ({ result: "0x3635c9adc5dea00000" }) };
        }
        return { ok: true, status: 200, json: async () => ({ result: "0x0" }) };
      }
      if (body.method === "eth_getCode") return { ok: true, status: 200, json: async () => ({ result: code }) };
      if (body.method === "eth_getBlockByNumber") return { ok: true, status: 200, json: async () => ({ result: { number: "0x100", gasUsed: "0x1e8480", baseFeePerGas: "0x3b9aca00" } }) };
      if (body.method === "eth_getLogs") return { ok: true, status: 200, json: async () => ({ result: [] }) };
      return { ok: true, status: 200, json: async () => ({ result: "0x100" }) };
    }
    return { ok: true, status: 200, json: async () => ([]) };
  };
}

module.exports = async function run() {
  const s = suite("quantum control system");
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  s.ok("panel exists", /Quantum Control System/.test(html));
  s.ok("PQC migration guidance is stated", /ML-DSA-65/.test(html) && /ML-KEM-768/.test(html));

  // No wallet: STANDBY, static controls pass.
  {
    const { w } = boot({ fetch: makeFetch("0x") });
    await wait(200);
    s.eq("no wallet is STANDBY", w.PIDX_APP.runQCS(), "STANDBY");
    const controls = w.PIDX_APP.qcsControls();
    s.ok("CSP control passes", controls.find(c => c.id === "csp").state === "pass");
    s.ok("Trusted Types control passes", controls.find(c => c.id === "trusted-types").state === "pass");
    s.ok("vault control passes", controls.find(c => c.id === "vault").state === "pass");
    s.ok("canonical token control passes", controls.find(c => c.id === "canonical").state === "pass");
  }

  // Clean wallet: SECURE.
  {
    const e = makeEth();
    const { w } = boot({ ethereum: e.ethereum, fetch: makeFetch("0x") });
    await wait(50);
    w.document.getElementById("connect-wallet-btn").click();
    await wait(450);
    s.eq("clean wallet is SECURE", w.PIDX_APP.runQCS(), "SECURE");
    const controls = w.PIDX_APP.qcsControls();
    s.ok("guard control passes", controls.find(c => c.id === "guard").state === "pass");
    s.ok("delegation control passes", controls.find(c => c.id === "delegation").state === "pass");
  }

  // Delegated wallet: COMPROMISED and bots forced locked.
  {
    const e = makeEth();
    const code = "0xef0100" + "ab".repeat(20);
    const { w } = boot({ ethereum: e.ethereum, fetch: makeFetch(code) });
    await wait(50);
    w.document.getElementById("connect-wallet-btn").click();
    await wait(500);
    s.eq("delegated wallet is COMPROMISED", w.PIDX_APP.runQCS(), "COMPROMISED");
    await wait(300);
    s.ok("bots are locked when compromised", w.document.getElementById("dca-btn").disabled === true);
    s.ok("panel shows the compromised state", /COMPROMISED/.test(w.document.getElementById("qcs-state").textContent));
  }

  return s.done();
};
