"use strict";

// Tokenomics invariants + the rendered V2 panel.
const path = require("path");
const { boot, wait, suite, ROOT } = require("./harness");
const { load, circulatingAt, gateMath, validate } = require("../scripts/tokenomics");

module.exports = async function run() {
  const s = suite("tokenomics");
  const model = load(path.join(ROOT, "tokenomics.json"));

  s.eq("model has no invariant errors", validate(model).length, 0);
  s.ok("supply is fixed", model.mintable === false && model.ownerPowers === false);
  s.eq("deployed V2 address", model.deployed.address, "0x172B97517c42f9491f6100333b9ea2e42a6D3181");
  s.eq("deployed supply matches the model", Number(model.deployed.supply), Number(model.totalSupply));
  s.ok("deployed V2 has no mint or burn", model.deployed.mintable === false && model.deployed.burnable === false);
  s.ok("LP is honestly reported as unlocked", model.deployed.lp_locked === false);
  s.eq("allocations sum to 100%", model.allocations.reduce((a, x) => a + Number(x.percent), 0), 100);
  s.eq("allocations sum to supply",
    model.allocations.reduce((a, x) => a + Number(x.tokens), 0), Number(model.totalSupply));
  s.eq("T0 circulating", circulatingAt(model, 0), 445000000);
  s.eq("12m circulating", circulatingAt(model, 12), 725000000);
  s.eq("24m circulating", circulatingAt(model, 24), 825000000);
  s.eq("36m circulating", circulatingAt(model, 36), 925000000);
  s.eq("42m circulating", circulatingAt(model, 42), 950000000);

  const g = gateMath(model);
  s.eq("gate is $5 at the reference price", Math.round(g.usd * 100) / 100, 5);
  s.eq("gate caps the holder base at 1,000,000 wallets", g.maxWallets, 1000000);
  s.ok("gate is <= 0.01% of the T0 float", g.shareOfT0 <= 0.0001);
  s.ok("liquidity is at least 5% of FDV", g.liquidityPctOfFdv >= 0.05);

  // ---- the panel renders from the model, not from hardcoded HTML ----
  {
    const { w } = boot({
      fetch: (url) => {
        if (String(url).includes("tokenomics.json")) {
          return { ok: true, status: 200, json: async () => model };
        }
        return { ok: true, status: 200, json: async () => ([]) };
      }
    });
    await wait(300);
    const body = w.document.getElementById("tokenomics-body");
    s.ok("panel renders the allocations", body && /Liquidity/.test(body.textContent) && /40\.0/.test(body.textContent));
    s.ok("panel states the gate", body && /Gate: 1,000/.test(body.textContent));
    s.ok("panel states fixed supply", body && /Fixed supply 1,000,000,000/.test(body.textContent));
    s.ok("panel states the deployed address", body && /0x172B97517c42f9491f6100333b9ea2e42a6D3181/.test(body.textContent));
  }

  return s.done();
};
