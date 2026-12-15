"use strict";

// Regression tests for the second hardening pass:
//   - SecurityVault (AES-256-GCM + PBKDF2) real round-trip and tamper rejection
//   - no plaintext PII in localStorage, legacy rows scrubbed
//   - EIP-7702 guard covers typed data, every provider, and re-injection
//   - CSP / Trusted Types invariants and removal of innerHTML sinks
const fs = require("fs");
const path = require("path");
const ethers = require("ethers");
const { boot, wait, suite, ROOT } = require("./harness");

const PASS = "correct horse battery staple";

async function rejects(promise) {
  try { await promise; return false; } catch (_) { return true; }
}

module.exports = async function run() {
  const s = suite("hardening");
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const app = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");

  // ---------------------------------------------------------- static invariants
  {
    s.ok("CSP denies frames", /frame-src 'none'/.test(html));
    s.ok("CSP denies workers", /worker-src 'none'/.test(html));
    s.ok("CSP denies inline event handlers", /script-src-attr 'none'/.test(html));
    s.ok("CSP enforces Trusted Types", /require-trusted-types-for 'script'/.test(html));
    s.ok("CSP allowlists only the DOMPurify policy", /trusted-types\s+dompurify/.test(html));
    s.ok("no innerHTML assignment remains", !/\.innerHTML\s*=/.test(app));
    s.ok("no raw humanId written to the plaintext record",
      /localStorage\.setItem\("ebank_resonance_data", JSON\.stringify\(\{\s*v: 2, freq: freq, band: band, startTime: startTime, isGuest: isGuest\s*\}\)/.test(app));
    s.ok("wallet address is validated before use", /isAddress\(accounts\[0\]\)/.test(app));
    s.ok("no PII prompt for NHS numbers", !/NHS Barcode/i.test(html));
  }

  // ------------------------------------------------------------ SecurityVault
  {
    const { w } = boot({ noBoot: true });
    const V = w.PIDX_APP.SecurityVault;

    const payload = { humanId: "unit-test-identity", freq: "3000.001", nested: { ok: true } };
    const env = await V.seal(payload, PASS);

    s.eq("vault version", env.v, 1);
    s.eq("vault cipher", env.cipher, "AES-256-GCM");
    s.eq("vault kdf", env.kdf, "PBKDF2-SHA256");
    s.eq("vault work factor", env.iter, 600000);
    s.eq("vault salt is 16 bytes", Buffer.from(env.salt, "base64").length, 16);
    s.eq("vault iv is 12 bytes", Buffer.from(env.iv, "base64").length, 12);
    s.ok("ciphertext does not contain the plaintext", !env.ct.includes("unit-test-identity"));

    const opened = await V.open(env, PASS);
    s.eq("round-trip identity", opened.humanId, payload.humanId);
    s.eq("round-trip nested value", opened.nested.ok, true);

    s.ok("wrong passphrase is rejected", await rejects(V.open(env, "wrong passphrase value")));
    s.ok("short passphrase is rejected", await rejects(V.seal({ a: 1 }, "short")));

    const tampered = Object.assign({}, env);
    const ct = Buffer.from(env.ct, "base64");
    ct[0] ^= 0x01;
    tampered.ct = ct.toString("base64");
    s.ok("tampered ciphertext is rejected", await rejects(V.open(tampered, PASS)));

    s.ok("downgraded work factor is rejected", await rejects(V.open(Object.assign({}, env, { iter: 1 }), PASS)));
    s.ok("absurd work factor is rejected", await rejects(V.open(Object.assign({}, env, { iter: 1e12 }), PASS)));
    s.ok("unknown cipher is rejected", await rejects(V.open(Object.assign({}, env, { cipher: "ROT13" }), PASS)));

    const otherSalt = await V.seal(payload, PASS);
    s.ok("seal uses a fresh salt per call", otherSalt.salt !== env.salt);
    s.ok("seal uses a fresh IV per call", otherSalt.iv !== env.iv);
  }

  // -------------------------------------------------------- guard: typed data
  {
    const eth = { request: async () => "0x1" };
    const { w } = boot({ ethereum: eth, noBoot: true });
    const G = w.PIDX_APP.EIP7702Guard;
    G.install();

    for (const m of ["eth_signTypedData", "eth_signTypedData_v1", "eth_signTypedData_v2", "eth_signTypedData_v3", "eth_signTypedData_v4"]) {
      s.ok("guard blocks " + m, !!G.inspect(m, []));
    }
    s.ok("guard blocks wallet_grantPermissions", !!G.inspect("wallet_grantPermissions", []));
    s.ok("guard blocks a Permit payload under a renamed signer",
      !!G.inspect("wallet_sign", [{ types: { Permit: [{ name: "spender", type: "address" }] } }]));
    s.ok("guard blocks a Permit2 payload in eth_sendTransaction",
      !!G.inspect("eth_sendTransaction", [{ types: { PermitSingle: [] } }]));
    s.ok("guard still allows a plain eth_call",
      G.inspect("eth_call", [{ to: "0x95c7e2d53f4b615a50d4468dfd5aff850dc17f0c", data: "0x70a08231" }]) === null);
    s.ok("guard still allows eth_sendTransaction without permits",
      G.inspect("eth_sendTransaction", [{ to: "0x1", value: "0x0" }]) === null);
  }

  // -------------------------------------------------- guard: provider coverage
  {
    const p1 = { request: async () => "0x1" };
    const p2 = { request: async () => "0x1" };
    const eth = { request: async () => "0x1", providers: [p1, p2] };
    const { w } = boot({ ethereum: eth, noBoot: true });
    const G = w.PIDX_APP.EIP7702Guard;
    G.install();

    s.eq("patches window.ethereum plus both multi-providers", G.patchedCount(), 3);

    let secondaryBlocked = false;
    try { await p2.request({ method: "eth_signTypedData_v4", params: [] }); }
    catch (_) { secondaryBlocked = true; }
    s.ok("secondary provider is guarded", secondaryBlocked);

    // Re-injection after boot.
    const p3 = { request: async () => "0x1" };
    w.ethereum = p3;
    s.eq("provider assigned after boot is patched", G.patchedCount(), 4);
    let reinjectedBlocked = false;
    try { await p3.request({ method: "personal_sign", params: [] }); }
    catch (_) { reinjectedBlocked = true; }
    s.ok("re-injected provider is guarded", reinjectedBlocked);

    // EIP-6963 announcement.
    const p4 = { request: async () => "0x1" };
    w.dispatchEvent(new w.CustomEvent("eip6963:announceProvider", { detail: { provider: p4 } }));
    s.eq("announced provider is patched", G.patchedCount(), 5);

    G.install();
    s.eq("install is idempotent", G.patchedCount(), 5);
  }

  // ------------------------------------------------ no plaintext PII persistence
  {
    const { w } = boot({ noBoot: true });
    w.localStorage.setItem("ebank_resonance_data", JSON.stringify({
      humanId: "NHS 123 456 7890", freq: "3000.000", band: "WIFI", startTime: 1, isGuest: true
    }));
    w.PIDX_APP.restoreResonance();

    const stored = JSON.parse(w.localStorage.getItem("ebank_resonance_data"));
    s.ok("legacy plaintext identity is scrubbed", !("humanId" in stored));
    s.eq("non-identifying fields survive the scrub", stored.freq, "3000.000");
    s.ok("identity input is never repopulated from storage",
      w.document.getElementById("resonance-human-id").value === "");
  }

  // --------------------------------------------- resonance: memory-only default
  {
    const { w } = boot({ noBoot: true, globals: { ethers } });
    w.document.getElementById("resonance-human-id").value = "top secret identity 42";
    w.PIDX_APP.initiateResonance();
    await wait(1700);

    const rec = JSON.parse(w.localStorage.getItem("ebank_resonance_data"));
    s.ok("default flow stores no identity", !("humanId" in rec));
    s.eq("default flow records the frequency", rec.v, 2);
    s.eq("identity input is cleared after binding", w.document.getElementById("resonance-human-id").value, "");
    s.eq("no vault is written without opt-in", w.localStorage.getItem("pidx_identity_vault"), null);
  }

  // ------------------------------------- resonance: opt-in encrypted persistence
  {
    const { w } = boot({ noBoot: true, globals: { ethers } });
    w.document.getElementById("resonance-human-id").value = "top secret identity 42";
    w.document.getElementById("resonance-remember").checked = true;
    w.document.getElementById("resonance-passphrase").value = PASS;
    w.PIDX_APP.initiateResonance();
    await wait(1700);

    const rawVault = w.localStorage.getItem("pidx_identity_vault");
    s.ok("opt-in writes an identity vault", !!rawVault);
    s.ok("vault blob does not leak the identity", rawVault && !rawVault.includes("top secret identity 42"));

    const env = JSON.parse(rawVault);
    const opened = await w.PIDX_APP.SecurityVault.open(env, PASS);
    s.eq("vault decrypts to the identity", opened.humanId, "top secret identity 42");

    w.document.getElementById("resonance-passphrase").value = PASS;
    await w.PIDX_APP.unlockIdentity();
    s.ok("unlock rebuilds the resonance card",
      /MHz/.test(w.document.getElementById("resonance-freq").textContent));
  }

  return s.done();
};
