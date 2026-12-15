"use strict";

// Token-gate ("paid" access) and wallet-safety tests.
// The gate must unlock only on a verified balance, re-check on account switch,
// and fail closed when the RPC cannot answer.
const { boot, wait, suite } = require("./harness");

const HIGH = "0x1111111111111111111111111111111111111111";
const LOW = "0x2222222222222222222222222222222222222222";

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
      if (body.method === "eth_getLogs") return { ok: true, status: 200, json: async () => ({ result: [] }) };
      return { ok: true, status: 200, json: async () => ({ result: "0x100" }) };
    }
    return { ok: true, status: 200, json: async () => ([]) };
  };
}

module.exports = async function run() {
  const s = suite("token gate + wallet safety");

  // ---- unlock, then re-lock when the account switches or disconnects ----
  {
    const { w, handlers } = (() => {
      const e = makeEth();
      return { w: boot({ ethereum: e.ethereum, fetch: makeFetch("0x") }).w, handlers: e.handlers };
    })();
    await wait(50);
    w.document.getElementById("connect-wallet-btn").click();
    await wait(350);
    const dca = w.document.getElementById("dca-btn");
    const grid = w.document.getElementById("grid-btn");
    s.ok("1,000 PIDX unlocks the bots", dca && dca.disabled === false && grid && grid.disabled === false);
    s.ok("safety gate shows the balance", /UNLOCKED/.test(w.document.getElementById("safety-gate").textContent));

    handlers.accountsChanged([LOW]);
    await wait(350);
    s.ok("switching to a low-balance wallet re-locks the bots", dca && dca.disabled === true);
    s.ok("low-balance status says LOCKED", /LOCKED/.test(w.document.getElementById("dca-status").textContent));

    handlers.accountsChanged([]);
    await wait(200);
    s.ok("disconnect locks the bots", dca && dca.disabled === true);
  }

  // ---- 7702 delegation is surfaced ----
  {
    const e = makeEth();
    const { w } = boot({ ethereum: e.ethereum, fetch: makeFetch("0xef0100" + "ab".repeat(20)) });
    await wait(50);
    w.document.getElementById("connect-wallet-btn").click();
    await wait(350);
    s.ok("7702 delegation is detected", /7702 DELEGATED/.test(w.document.getElementById("safety-delegation").textContent));
    s.ok("delegation sets the state to DANGER", /DANGER/.test(w.document.getElementById("safety-state").textContent));
    s.ok("revoke link points at the connected wallet", w.document.getElementById("safety-revoke").href.toLowerCase().includes(HIGH.toLowerCase()));
  }

  // ---- RPC failure must fail closed, never leave a stale unlock ----
  {
    const e = makeEth();
    const { w } = boot({
      ethereum: e.ethereum,
      fetch: (url, init) => {
        if (init && init.method === "POST") return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ([]) };
      }
    });
    await wait(50);
    w.document.getElementById("connect-wallet-btn").click();
    await wait(450);
    s.ok("RPC failure locks the bots", w.document.getElementById("dca-btn").disabled === true);
    s.ok("RPC failure shows UNVERIFIED", /UNVERIFIED/.test(w.document.getElementById("dca-status").textContent));
  }

  return s.done();
};
