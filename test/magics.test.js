"use strict";

// Magic-constant audit. Every address, chain id, pool id, and endpoint the
// frontend ships must be well-formed and must agree with tokens.json.
const fs = require("fs");
const path = require("path");
const { suite, ROOT } = require("./harness");

module.exports = async function run() {
  const s = suite("magic constants");
  const app = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const tokens = JSON.parse(fs.readFileSync(path.join(ROOT, "tokens.json"), "utf8"));
  const ADDR = /^0x[0-9a-fA-F]{40}$/;

  const get = (name) => {
    const m = new RegExp("const " + name + "\\s*=\\s*\"([^\"]+)\"").exec(app);
    return m ? m[1] : null;
  };

  for (const name of ["PIDX_ADDR", "LOCKER_ADDR", "NPM_ADDR", "BURN_ADDR"]) {
    s.ok(name + " is a 40-hex address", ADDR.test(get(name) || ""));
  }
  s.eq("BASE_CHAIN_ID is Base mainnet", get("BASE_CHAIN_ID"), "0x2105");
  s.ok("BASE_RPC is https", /^https:\/\//.test(get("BASE_RPC") || ""));
  s.ok("BASE_WS is wss", /^wss:\/\//.test(get("BASE_WS") || ""));

  s.eq("token list has four entries", tokens.length, 4);
  for (const t of tokens) {
    s.ok(t.symbol + " address is 40-hex", ADDR.test(t.address || ""));
    s.ok(t.symbol + " pool id is 40 or 64 hex",
      /^0x[0-9a-fA-F]{40}$|^0x[0-9a-fA-F]{64}$/.test(t.pool || ""));
    s.ok(t.symbol + " address is not the zero address",
      (t.address || "").toLowerCase() !== "0x0000000000000000000000000000000000000000");
  }
  const pidx = tokens.find((t) => t.id === "pidx");
  s.ok("token list PIDX matches PIDX_ADDR",
    !!pidx && pidx.address.toLowerCase() === (get("PIDX_ADDR") || "").toLowerCase());

  const attrs = [...html.matchAll(/data-address="([^"]+)"/g)].map((m) => m[1]);
  s.ok("every data-address is 40-hex", attrs.length > 0 && attrs.every((a) => ADDR.test(a)));

  const urls = [...app.matchAll(/"((?:https|wss):\/\/[^"]+)"/g)].map((m) => m[1]);
  s.ok("all endpoints are https or wss",
    urls.length > 0 && urls.every((u) => /^(https|wss):\/\//.test(u)));

  s.ok("banner carries the canonical PIDX address",
    html.includes("0x95c7e2d53f4b615a50d4468dfd5aff850dc17f0c"));
  s.ok("banner warns about the duplicate contract",
    html.includes("0xa36E026FC453880537e10d21fC139439bD2702fc") && /not<\/strong> the ecosystem token/.test(html));
  s.ok("locker badge does not claim ACTIVE before a scan",
    !/id="locker-status"[^>]*>ACTIVE</.test(html));
  s.ok("locker badge is wired to a live status setter", /function setLockerStatus/.test(app));
  s.ok("no-liquidity state exists", /NO LIQUIDITY/.test(app));

  return s.done();
};
