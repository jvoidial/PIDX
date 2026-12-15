"use strict";

// The chain engine must read Base, not invent numbers.
const fs = require("fs");
const path = require("path");
const { boot, wait, suite, ROOT } = require("./harness");

module.exports = async function run() {
  const s = suite("chain engine");
  const app = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");

  s.ok("fake block counter is gone", !/53318083/.test(app));
  s.ok("engine metrics are not sine waves", !/Math\.sin\(time/.test(app));
  s.ok("engine reads block gas and base fee", /eth_getBlockByNumber/.test(app) && /baseFeePerGas/.test(app));
  s.ok("labels describe real metrics", /Block Regularity/.test(html) && /Gas Used/.test(html) && /Base Fee/.test(html));
  s.ok("bots are labelled as a simulation", /Paper-trading simulation/.test(html));

  const { w } = boot({
    fetch: (url, init) => {
      if (init && init.method === "POST") {
        const body = JSON.parse(init.body);
        if (body.method === "eth_blockNumber") {
          return { ok: true, status: 200, json: async () => ({ result: "0x100" }) };
        }
        if (body.method === "eth_getBlockByNumber") {
          return { ok: true, status: 200, json: async () => ({ result: { number: "0x100", gasUsed: "0x1e8480", baseFeePerGas: "0x3b9aca00" } }) };
        }
        return { ok: true, status: 200, json: async () => ({ result: "0x0" }) };
      }
      return { ok: true, status: 200, json: async () => ([]) };
    }
  });
  await wait(400);

  s.eq("live block is the chain head", w.document.getElementById("live-block").textContent, "256");
  s.eq("gas used is rendered", w.document.getElementById("val-voxels").textContent, "2,000,000 gas");
  s.eq("base fee is rendered", w.document.getElementById("val-energy").textContent, "1.000 gwei");
  s.eq("engine reports LIVE", w.document.getElementById("val-engine").textContent, "LIVE");

  w.PIDX_APP.setLiveBlock(0x101);
  w.PIDX_APP.updateEngineMetrics();
  s.eq("blocks seen advances", w.document.getElementById("val-persistence").textContent, "1 blocks");
  const reg = parseFloat(w.document.getElementById("val-coherence").textContent);
  s.ok("regularity is bounded", reg >= 0 && reg <= 1);

  return s.done();
};
