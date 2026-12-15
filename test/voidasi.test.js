"use strict";

// VoidASI: deterministic score, no external model.
const { boot, wait, suite } = require("./harness");

module.exports = async function run() {
  const s = suite("voidasi");
  const model = {
    totalSupply: "1000000000",
    gate: { minTokens: "1000" },
    deployed: {
      address: "0x172B97517c42f9491f6100333b9ea2e42a6D3181",
      name: "PIDX V2",
      supply: 1000000000,
      mintable: false,
      burnable: false,
      owner: null,
      treasury_pct: 99.9997,
      pool_pct: 0.0000386,
      float_tokens: 2564.25,
      lp_locked: false
    }
  };

  const { w } = boot({
    fetch: (url) => {
      if (String(url).includes("tokenomics.json")) {
        return { ok: true, status: 200, json: async () => model };
      }
      return { ok: true, status: 200, json: async () => ([]) };
    }
  });
  await wait(400);

  const A = w.PIDX_APP;
  s.ok("voidasiAssess exported", typeof A.voidasiAssess === "function");

  const base = {
    supply: 1e9,
    treasuryPct: 99.9997,
    poolPct: 0.0000386,
    floatTokens: 2564.25,
    gateMin: 1000,
    blocksSeen: 10,
    blockTimeS: 2,
    mintable: false,
    burnable: false,
    owner: null,
    verifiedSource: true,
    lpLocked: false
  };

  const fragile = A.voidasiAssess(base);
  s.eq("fragile verdict", fragile.verdict, "FRAGILE");
  s.ok("custody near zero", fragile.components.find((c) => c.id === "custody").score < 1);
  s.eq("immutability full", fragile.components.find((c) => c.id === "immutability").score, 100);
  s.ok("liquidity is low", fragile.components.find((c) => c.id === "liquidity").score < 20);
  s.ok("recommends treasury or LP",
    fragile.recommendations.some((r) => /treasury|LP|pool/i.test(r)));

  const healthy = A.voidasiAssess({ ...base, treasuryPct: 20, poolPct: 5, floatTokens: 8e8, lpLocked: true });
  s.eq("healthy verdict", healthy.verdict, "RESILIENT");
  s.ok("unlocked LP caps liquidity",
    A.voidasiAssess({ ...base, treasuryPct: 20, poolPct: 5, floatTokens: 8e8, lpLocked: false })
      .components.find((c) => c.id === "liquidity").score <= 25);
  s.ok("locked LP restores depth",
    healthy.components.find((c) => c.id === "liquidity").score > 25);

  const bad = A.voidasiAssess({ ...base, mintable: true, burnable: true, owner: "0x1" });
  s.eq("powers zero immutability", bad.components.find((c) => c.id === "immutability").score, 0);
  s.eq("powers verdict", bad.verdict, "CRITICAL");
  s.eq("missing inputs are conservative", A.voidasiAssess({}).verdict, "CRITICAL");

  s.ok("score rendered", /\/100/.test(w.document.getElementById("voidasi-score").textContent));
  s.ok("verdict rendered",
    /FRAGILE|DEVELOPING|RESILIENT|CRITICAL/.test(w.document.getElementById("voidasi-verdict").textContent));
  s.ok("components rendered", /Custody/.test(w.document.getElementById("voidasi-components").textContent));
  s.ok("bitcoin table rendered", /21,000,000/.test(w.document.getElementById("voidasi-btc").textContent));

  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const start = src.indexOf("function renderVoidASI");
  const end = src.indexOf("async function startVoidASI");
  s.ok("renderer avoids innerHTML",
    start > -1 && end > start && !/innerHTML|insertAdjacentHTML|eval\(/.test(src.slice(start, end)));

  return s.done();
};
