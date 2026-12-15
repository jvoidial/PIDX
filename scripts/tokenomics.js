"use strict";

// PIDX v2 tokenomics calculator. Single source of truth: tokenomics.json.
// `node scripts/tokenomics.js` prints the schedule and exits non-zero if any
// invariant fails.
const fs = require("fs");
const path = require("path");

function load(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function circulatingAt(m, month) {
  const sum = m.allocations.reduce((acc, a) => {
    if (a.burned) return acc;
    const tokens = Number(a.tokens);
    const lock = Number(a.lockMonths || 0);
    if (month < lock) return acc;
    const t0 = Number(a.t0Percent || 0) / 100;
    const vest = Number(a.vestMonths || 0);
    const elapsed = month - lock;
    const unlocked = vest > 0 ? t0 + (1 - t0) * Math.min(1, elapsed / vest) : t0;
    return acc + tokens * unlocked;
  }, 0);
  return Math.round(sum);
}

function gateMath(m) {
  const min = Number(m.gate.minTokens);
  const total = Number(m.totalSupply);
  const t0 = circulatingAt(m, 0);
  const fdvUsd = total * Number(m.price.publicSaleUsd);
  return {
    minTokens: min,
    usd: min * Number(m.price.publicSaleUsd),
    maxWallets: Math.floor(total / min),
    shareOfT0: min / t0,
    fdvUsd,
    liquidityUsd: Number(m.price.liquidityUsd),
    liquidityPctOfFdv: Number(m.price.liquidityUsd) / fdvUsd,
  };
}

function validate(m) {
  const errors = [];
  const total = Number(m.totalSupply);
  const percentSum = m.allocations.reduce((a, x) => a + Number(x.percent), 0);
  const tokenSum = m.allocations.reduce((a, x) => a + Number(x.tokens), 0);

  if (Math.abs(percentSum - 100) > 1e-9) errors.push("allocations sum to " + percentSum + "%, not 100%");
  if (tokenSum !== total) errors.push("allocations sum to " + tokenSum + " tokens, not " + total);

  for (const a of m.allocations) {
    const expected = total * Number(a.percent) / 100;
    if (Math.abs(Number(a.tokens) - expected) > 1e-6) {
      errors.push(a.name + ": tokens " + a.tokens + " != " + expected + " at " + a.percent + "%");
    }
    if (Number(a.t0Percent) < 0 || Number(a.t0Percent) > 100) errors.push(a.name + ": t0Percent out of range");
    if (Number(a.lockMonths) < 0 || Number(a.vestMonths) < 0) errors.push(a.name + ": negative schedule");
  }

  const burned = m.allocations.filter((a) => a.burned).reduce((a, x) => a + Number(x.tokens), 0);
  if (burned > total * 0.10) errors.push("burned " + burned + " exceeds 10% of supply");

  const t0 = circulatingAt(m, 0);
  if (t0 < total * 0.40) errors.push("only " + t0 + " circulating at T0 (need >= 40%)");

  const g = gateMath(m);
  if (!(g.minTokens > 0)) errors.push("gate minTokens must be positive");
  if (g.shareOfT0 > 0.0001) errors.push("gate is " + (g.shareOfT0 * 100).toFixed(4) + "% of T0 float (need <= 0.01%)");
  if (g.maxWallets < 1000000) errors.push("gate caps the holder base at " + g.maxWallets + " wallets (need >= 1,000,000)");

  if (m.mintable !== false) errors.push("mintable must be false");
  if (m.ownerPowers !== false) errors.push("ownerPowers must be false");
  if (m.deployed) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(m.deployed.address))) errors.push("deployed.address is not an address");
    if (Number(m.deployed.supply) !== total) errors.push("deployed.supply " + m.deployed.supply + " != " + total);
    if (m.deployed.mintable !== false) errors.push("deployed.mintable must be false");
    if (m.deployed.burnable !== false) errors.push("deployed.burnable must be false");
  }
  return errors;
}

function report(m) {
  const total = Number(m.totalSupply);
  const lines = [];
  lines.push(m.symbol + " v" + m.version + " · fixed supply " + total.toLocaleString() + " · mintable=" + m.mintable);
  lines.push("");
  lines.push("ALLOCATION".padEnd(24) + "%".padStart(6) + "TOKENS".padStart(14) + "LOCK".padStart(7) + "T0".padStart(7) + "VEST".padStart(7));
  for (const a of m.allocations) {
    lines.push(
      String(a.name).padEnd(24) +
      Number(a.percent).toFixed(1).padStart(6) +
      Number(a.tokens).toLocaleString().padStart(14) +
      (a.burned ? "burned" : (a.lpLockMonths ? Number(a.lpLockMonths) + "m LP" : Number(a.lockMonths) + "m")).padStart(7) +
      (Number(a.t0Percent) + "%").padStart(7) +
      (Number(a.vestMonths) ? Number(a.vestMonths) + "m" : "—").padStart(7)
    );
  }
  lines.push("");
  for (const month of [0, 6, 12, 24, 36, 42]) {
    const c = circulatingAt(m, month);
    lines.push("circulating at " + String(month).padStart(2) + "m: " + c.toLocaleString().padStart(13) + "  (" + (c / total * 100).toFixed(1) + "%)");
  }
  const g = gateMath(m);
  lines.push("");
  lines.push("gate: " + g.minTokens.toLocaleString() + " PIDX ≈ $" + g.usd.toFixed(2) + " · max gated wallets " + g.maxWallets.toLocaleString() + " · " + (g.shareOfT0 * 100).toFixed(4) + "% of T0 float");
  lines.push("FDV at sale: $" + g.fdvUsd.toLocaleString() + " · liquidity $" + g.liquidityUsd.toLocaleString() + " (" + (g.liquidityPctOfFdv * 100).toFixed(1) + "% of FDV)");
  return lines.join("\n");
}

if (require.main === module) {
  const model = load(path.join(__dirname, "..", "tokenomics.json"));
  console.log(report(model));
  const errors = validate(model);
  if (errors.length) {
    console.error("\nINVALID:");
    errors.forEach((e) => console.error(" - " + e));
    process.exit(1);
  }
  console.log("\nmodel valid");
}

module.exports = { load, circulatingAt, gateMath, validate, report };
