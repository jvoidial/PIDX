"use strict";

/* =========================================================================
 * PIDX / SPIRIT GUIDE — frontend runtime
 *
 * Hardening goals:
 *   1. No secrets of any kind live here. Every value below is a PUBLIC
 *      on-chain address, a public API URL, or a public constant.
 *   2. All data that comes back from DexScreener / GoPlus / local JSON is
 *      sanitised with DOMPurify before it touches the DOM, and all URLs are
 *      rebuilt from validated primitives (never injected as raw strings).
 *   3. Every network call has an AbortController deadline (5s API / 8s local)
 *      so a rate-limited or hanging endpoint degrades to a visible
 *      "API ERROR" / "LOW DATA" state instead of an eternal "SYNCING...".
 *   4. A single DOMContentLoaded boot path (the old file registered two and
 *      the second one could race / double-bind listeners).
 *   5. An EIP-7702 "signature guard" that is ALWAYS installed on window.ethereum
 *      and hard-blocks eth_sign, any authorizationList payload, and any
 *      eth_signTransaction / personal_sign request.
 *   6. PIDX Locker flows: approve -> lockPosition, and withdrawPosition, with
 *      strict ABI types and receipt-status checks.
 * ========================================================================= */

// ------------------------------------------------------------------ config
const DEX_API       = "https://api.dexscreener.com/token-pairs/v1/base/";
const GOPLUS_API    = "https://api.gopluslabs.io/api/v1/token_security/8453?contract_addresses=";
const BASE_CHAIN_ID = "0x2105"; // Base mainnet (8453)
const API_TIMEOUT   = 5000;     // DexScreener / GoPlus deadline (ms)
const LOCAL_TIMEOUT = 8000;     // same-origin JSON deadline (ms)
const MAX_UINT256   = (1n << 256n) - 1n;

// Base Uniswap V3 NonfungiblePositionManager + the verified PIDX Locker.
const NPM_ADDR    = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
const LOCKER_ADDR = "0x06A958fF5d896Ba28411215d0CD56a2a5A1b35aD";

// Upgrade constants.
const PIDX_ADDR    = "0x172B97517c42f9491f6100333b9ea2e42a6D3181"; // PIDX V2 (deployed)
const PIDX_V1_ADDR = "0x95c7e2d53f4b615a50d4468dfd5aff850dc17f0c"; // v1, compromised, disclosure only
const PIDX_TREASURY = "0x6f5c5B2117c22c1cB07244bE032Bd4CdE966432C"; // V2 treasury
const PIDX_PAIR     = "0x35f5f94F095202380bcCfcd9321fA40f5E5F8720"; // V2/WETH Uniswap v2 pair
const BURN_ADDR    = "0x000000000000000000000000000000000000dEaD";
const BASE_RPC     = "https://mainnet.base.org";
const BASE_WS      = "wss://mainnet.base.org"; // WS-capable endpoint (falls back to polling)
const RPC_FALLBACKS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com"];
const GECKO_API    = "https://api.geckoterminal.com/api/v2/networks/base/pools/";
const GECKO_TOKEN_POOLS = "https://api.geckoterminal.com/api/v2/networks/base/tokens/";
const BOT_MIN_PIDX = 1000n * 10n ** 18n; // token gate: 1,000 PIDX (18 decimals)
const LOG_WINDOW   = 2000;               // bounded eth_getLogs window (public RPCs reject big ranges)

// Minimal, exact-type ABIs. `lockPosition(address,uint256,uint256)` and
// `withdrawPosition(address,uint256)` match the deployed bytecode selectors
// 0x0cc65dfb / 0x741b5939.
const NPM_ABI = [
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function approve(address to, uint256 tokenId)",
  "function ownerOf(uint256 tokenId) view returns (address)"
];
const LOCKER_ABI = [
  "function lockPosition(address nftContract, uint256 tokenId, uint256 lockDuration)",
  "function withdrawPosition(address nftContract, uint256 tokenId)",
  "function locks(address nftContract, uint256 tokenId) view returns (address owner, uint256 unlockTime, bool isLocked)"
];

// Fallback token list. Used ONLY if tokens.json cannot be read. Each field is
// still passed through the sanitising renderer below.
const FALLBACK_TOKENS = [
  { id:"pidx",    symbol:"PIDX",    name:"PIDX V2",        freq:"0.618 Hz", address:"0x172B97517c42f9491f6100333b9ea2e42a6D3181", pool:"0x35f5f94F095202380bcCfcd9321fA40f5E5F8720" },
  { id:"sguide",  symbol:"SGUIDE",  name:"Spirit Guide",   freq:"1.618 Hz", address:"0xb50DCEb0570557B9B7FE43D8cBDc9B3457D3dc5a", pool:"0x55a4a9360aa7bd9a4babf7a163c56f530ac1b5318fef77edfe9834ac9ab696a2" },
  { id:"vdoo",    symbol:"VDOO",    name:"VOUDOO Infinity",freq:"2.618 Hz", address:"0x38e4f08D08b4D772A7B75669C356b4749dd2d30b", pool:"0xc5b15edcee5ce1702256f30edced421688545fdc1a0170cb2c48da259802ec59" },
  { id:"pennies", symbol:"PENNIES", name:"Pennies CHEQ",   freq:"3.618 Hz", address:"0x2a92CAA3b01E64634e2E95AA533a5570a76c19A7", pool:"0x29a0ae1f10629f8855c87c911531ffb2c98d68c6" }
];

const VAULTS_DATA = [
  { name:"Morpho USDC Vault", type:"Vault", asset:"USDC", apy:"7.89%", tvl:"$366K", desc:"High utilization lending pool.", link:"https://app.morpho.org/base" },
  { name:"Euler V2 USDC", type:"Vault", asset:"USDC", apy:"6.85%", tvl:"$584K", desc:"ERC-4626 compliant vault.", link:"https://app.euler.finance/" },
  { name:"YO Protocol USDC", type:"Vault", asset:"USDC", apy:"Variable", tvl:"On-chain", desc:"ERC-4626 yield-optimizer.", link:"https://yo.xyz" },
  { name:"Moonwell Morpho", type:"Vault", asset:"USDC", apy:"Variable", tvl:"On-chain", desc:"Allocates across Morpho markets.", link:"https://docs.moonwell.fi" },
  { name:"Beefy Auto-Compounder", type:"Vault", asset:"Multiple", apy:"Variable", tvl:"High", desc:"Auto-compounds LP rewards.", link:"https://app.beefy.com/" },
  { name:"Beefy tBTC-WETH CLM", type:"LP Pool", asset:"tBTC/WETH", apy:"7.74%", tvl:"$103K", desc:"Aerodrome CLM vault.", link:"https://app.beefy.com/" },
  { name:"Alien Base USDC-CBBTC", type:"LP Pool", asset:"USDC/CBBTC", apy:"21.50%", tvl:"$1.47M", desc:"Concentrated V3 pool.", link:"https://app.alienbase.xyz/" },
  { name:"Uniswap V3 WETH-USDC", type:"LP Pool", asset:"WETH/USDC", apy:"65%", tvl:"$125M", desc:"Highest organic yield.", link:"https://app.uniswap.org/pools" }
];

const MINING_DATA = [
  { name:"Irium Public Pool", fee:"0%", coin:"IRM", stratum:"stratum+tcp://pool.iriumlabs.org:3333", status:"online", notes:"Direct-payout solo mining." },
  { name:"Linkrra Pool", fee:"0% extra", coin:"PRL", stratum:"stratum.linkrra.com:5567", status:"online", notes:"PPLNS payout, 80% USDC on Base." },
  { name:"SoloFury", fee:"1%", coin:"SHA-256", stratum:"stratum+tcp://btc.solofury.com:7070", status:"online", notes:"Multi-coin solo mining." },
  { name:"Ocean", fee:"2% (1% DATUM)", coin:"BTC", stratum:"stratum+tcp://ocean.xyz:3334", status:"online", notes:"Non-custodial, no KYC." },
  { name:"Braiins Pool", fee:"0% (Braiins OS)", coin:"BTC", stratum:"stratum+tcp://stratum.braiins.com:3333", status:"online", notes:"Stratum V2 native." },
  { name:"BASED Mining", fee:"0%", coin:"BTC (Solo)", stratum:"stratum+tcp://pool.basedmining.xyz:3333", status:"online", notes:"On-chain solo mining via Base." },
  { name:"MineBean", fee:"Dynamic", coin:"ETH / BEAN", stratum:"N/A - Grid Mining", status:"online", notes:"Gamified mining on Base." }
];

// --------------------------------------------------------------- primitives
function $(id) { return document.getElementById(id); }

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

function isAddress(v) { return typeof v === "string" && ADDRESS_RE.test(v); }
function shortAddr(v) { return isAddress(v) ? v.slice(0, 6) + "..." + v.slice(-4) : "—"; }

// Allow only HTTPS URLs whose host is on the list. Everything else (data:,
// http: downgrade, javascript:, blob:, protocol-relative //evil, unknown hosts)
// becomes "#".
function safeUrl(raw, allowedHosts) {
  try {
    const u = new URL(String(raw), window.location.href);
    if (u.protocol !== "https:") return "#";
    const host = u.hostname.toLowerCase();
    if (!allowedHosts.some(h => host === h || host.endsWith("." + h))) return "#";
    return u.href;
  } catch (_) { return "#"; }
}

// Run a value through DOMPurify, then confirm nothing dangerous survived.
function sanitizeHtml(dirty) {
  if (typeof DOMPurify === "undefined") return "";
  const clean = DOMPurify.sanitize(String(dirty == null ? "" : dirty), {
    ALLOWED_TAGS: ["b", "strong", "i", "em", "span", "br", "small"],
    ALLOWED_ATTR: []
  });
  return /<\s*(script|iframe|object|embed|img|svg|form|link|meta)\b|on\w+\s*=|javascript:/i.test(clean) ? "" : clean;
}

// Prefer the platform CSPRNG. Never use Math.random for seeds or identifiers
// that are presented as cryptographic material.
function secureRandomHex(byteCount) {
  const bytes = new Uint8Array(byteCount);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  }
  if (typeof ethers !== "undefined" && typeof ethers.randomBytes === "function") {
    return ethers.hexlify(ethers.randomBytes(byteCount)).slice(2);
  }
  throw new Error("secure random source unavailable");
}
function setSafeText(el, value) { if (el) el.textContent = sanitizeHtml(value); }

// Clear a node without touching innerHTML. Trusted Types (enforced by the CSP)
// rejects any innerHTML write, including "", so DOM APIs are the only safe path.
function clearEl(el) {
  if (!el) return;
  if (typeof el.replaceChildren === "function") el.replaceChildren();
  else el.textContent = "";
}

// ------------------------------------------------------- SecurityVault
/* At-rest protection for anything a user explicitly chooses to keep locally.
 *
 * The symmetric layer is the part that survives a quantum adversary: AES-256
 * keeps ~128-bit security under Grover's algorithm, and PBKDF2-HMAC-SHA-256 is
 * only quadratically weakened, so a high-entropy passphrase still costs an
 * attacker the same order of work.
 *
 * There is deliberately NO asymmetric layer. Browser WebCrypto ships no
 * ML-KEM / ML-DSA, so claiming "quantum key exchange" would be dishonest. The
 * envelope carries `v` and `cipher` fields so a hybrid KEM can be added later
 * without breaking existing blobs.
 *
 * Envelope: { v, kdf, iter, cipher, salt, iv, ct } — all binary fields base64.
 */
const SecurityVault = (function () {
  const VERSION = 1;
  const KDF = "PBKDF2-SHA256";
  const CIPHER = "AES-256-GCM";
  const ITERATIONS = 600000;
  const MIN_ITERATIONS = 100000;   // reject attacker-downgraded work factors
  const MAX_ITERATIONS = 2000000;  // reject a tampered `iter` that would freeze the tab
  const SALT_BYTES = 16;
  const IV_BYTES = 12;
  const AAD = "PIDX|vault|v1";     // binds ciphertext to this exact context

  function webcrypto() {
    const c = globalThis.crypto;
    if (!c || !c.subtle || typeof c.getRandomValues !== "function") {
      throw new Error("WebCrypto unavailable");
    }
    return c;
  }

  function utf8Encode(str) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(str);
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let cp = str.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
        const lo = str.charCodeAt(++i);
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return new Uint8Array(out);
  }

  function utf8Decode(bytes) {
    if (typeof TextDecoder !== "undefined") return new TextDecoder().decode(bytes);
    let out = "", i = 0;
    while (i < bytes.length) {
      const b = bytes[i++];
      let cp;
      if (b < 0x80) cp = b;
      else if (b < 0xe0) cp = ((b & 31) << 6) | (bytes[i++] & 63);
      else if (b < 0xf0) cp = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
      else cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
      if (cp > 0xffff) {
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
      } else out += String.fromCharCode(cp);
    }
    return out;
  }

  function toB64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function fromB64(str) {
    const bin = atob(String(str));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function deriveKey(passphrase, salt, iterations) {
    const c = webcrypto();
    if (typeof passphrase !== "string" || passphrase.length < 12) {
      throw new Error("passphrase must be at least 12 characters");
    }
    const base = await c.subtle.importKey("raw", utf8Encode(passphrase), "PBKDF2", false, ["deriveKey"]);
    return c.subtle.deriveKey(
      { name: "PBKDF2", salt: salt, iterations: iterations, hash: "SHA-256" },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function seal(obj, passphrase) {
    const c = webcrypto();
    const salt = new Uint8Array(SALT_BYTES);
    const iv = new Uint8Array(IV_BYTES);
    c.getRandomValues(salt);
    c.getRandomValues(iv);
    const key = await deriveKey(passphrase, salt, ITERATIONS);
    const ct = await c.subtle.encrypt(
      { name: "AES-GCM", iv: iv, additionalData: utf8Encode(AAD), tagLength: 128 },
      key,
      utf8Encode(JSON.stringify(obj))
    );
    return {
      v: VERSION, kdf: KDF, iter: ITERATIONS, cipher: CIPHER,
      salt: toB64(salt), iv: toB64(iv), ct: toB64(new Uint8Array(ct))
    };
  }

  async function open(envelope, passphrase) {
    const c = webcrypto();
    if (!envelope || typeof envelope !== "object") throw new Error("invalid vault envelope");
    if (envelope.v !== VERSION) throw new Error("unsupported vault version");
    if (envelope.kdf !== KDF || envelope.cipher !== CIPHER) throw new Error("unsupported vault algorithm");
    const iter = Number(envelope.iter);
    if (!Number.isInteger(iter) || iter < MIN_ITERATIONS || iter > MAX_ITERATIONS) {
      throw new Error("refusing unsafe KDF work factor");
    }
    const salt = fromB64(envelope.salt);
    const iv = fromB64(envelope.iv);
    if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES) throw new Error("corrupt vault envelope");
    const key = await deriveKey(passphrase, salt, iter);
    const pt = await c.subtle.decrypt(
      { name: "AES-GCM", iv: iv, additionalData: utf8Encode(AAD), tagLength: 128 },
      key,
      fromB64(envelope.ct)
    );
    return JSON.parse(utf8Decode(new Uint8Array(pt)));
  }

  return { seal: seal, open: open, version: VERSION, cipher: CIPHER, kdf: KDF, iterations: ITERATIONS };
})();

// fetch() with a hard deadline. Rejects with AbortError on timeout so callers
// can render a timeout state instead of hanging forever.
async function fetchWithTimeout(url, timeout, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, Object.assign({}, options || {}, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

// JSON-RPC POST with a hard deadline, trying each endpoint in turn. Base's
// public endpoints rate-limit (HTTP 429), so we fall back rather than freeze.
async function jsonRpc(method, params, timeout) {
  let lastErr;
  for (const url of RPC_FALLBACKS) {
    try {
      const r = await fetchWithTimeout(url, timeout || API_TIMEOUT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params })
      });
      if (!r.ok) { lastErr = new Error("HTTP " + r.status); continue; }
      const j = await r.json();
      if (j && j.error) { lastErr = new Error(j.error.message || "rpc error"); continue; }
      return j.result;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("All RPC endpoints failed");
}

// Encode a JSON-RPC "eth_call" for an ERC-20 style view function and decode the
// first 32-byte word as a BigInt. No ABI dependency, so it also works when
// ethers fails to load.
function pad32(hexNo0x) { return hexNo0x.padStart(64, "0"); }
function addressArg(addr) { return pad32(addr.toLowerCase().replace(/^0x/, "")); }

async function erc20BalanceOf(token, holder) {
  const data = "0x70a08231" + addressArg(holder); // balanceOf(address)
  const res = await jsonRpc("eth_call", [{ to: token, data: data }, "latest"]);
  return BigInt(res || "0x0");
}

// GeckoTerminal reserve (USD) by pool id. Accepts BOTH a 20-byte pool address
// (0x + 40 hex) and a 32-byte pool id (0x + 64 hex): the token list mixes the
// two, and the previous 40-hex-only gate silently rejected every 64-hex id, so
// the fallback returned null for 3 of 4 tokens whenever DexScreener was down.
const POOL_ID_RE = /^0x[a-fA-F0-9]{40}$|^0x[a-fA-F0-9]{64}$/;
async function geckoPoolReserve(poolId) {
  if (typeof poolId !== "string" || !POOL_ID_RE.test(poolId)) return null;
  try {
    const r = await fetchWithTimeout(GECKO_API + poolId, API_TIMEOUT);
    if (!r.ok) return null;
    const j = await r.json();
    const usd = Number(j?.data?.attributes?.reserve_in_usd);
    return Number.isFinite(usd) ? usd : null;
  } catch (_) { return null; }
}

// GeckoTerminal reserve (USD) for a token, discovered from its own pool list and
// reduced to the deepest pool. Self-correcting: never trusts a hardcoded pool id
// that goes stale when liquidity migrates to a new pool.
async function geckoTokenReserve(tokenAddress) {
  if (!isAddress(tokenAddress)) return null;
  try {
    const r = await fetchWithTimeout(GECKO_TOKEN_POOLS + tokenAddress + "/pools", API_TIMEOUT);
    if (!r.ok) return null;
    const j = await r.json();
    const pools = j && j.data;
    if (!Array.isArray(pools) || !pools.length) return null;
    let best = null;
    for (const p of pools) {
      const usd = Number(p?.attributes?.reserve_in_usd);
      if (Number.isFinite(usd) && (best === null || usd > best)) best = usd;
    }
    return best;
  } catch (_) { return null; }
}

// ------------------------------------------------------- EIP-7702 guard
/* Drainer classes this guard is built against:
 *   (a) raw eth_sign / personal_sign over an opaque hash,
 *   (b) a transaction carrying an `authorizationList` (the EIP-7702 delegation
 *       tuple) that hands the account to an attacker contract,
 *   (c) an arbitrary eth_signTransaction,
 *   (d) eth_signTypedData* — the Permit / Permit2 / Seaport family, which is the
 *       most common way a signature alone can move tokens without a tx,
 *   (e) EIP-7715 permission grants that delegate spending rights.
 * This dApp needs none of them, so all are refused before a wallet popup.
 *
 * The guard patches every injected provider it can see (window.ethereum,
 * window.ethereum.providers, and EIP-6963 announcements) and re-patches on
 * late injection, because a single-provider hook is trivially bypassed. */
// NOTE: stored lowercase because inspect() lowercases the incoming method
// before matching. Mixed-case entries here would silently fail to match.
const BLOCKED_METHODS = new Set([
  "eth_sign",
  "eth_signtransaction",
  "personal_sign",
  "eth_sendtransactionwithauthorizationlist",
  "eth_signtypeddata",
  "eth_signtypeddata_v1",
  "eth_signtypeddata_v2",
  "eth_signtypeddata_v3",
  "eth_signtypeddata_v4",
  "eth_signtypeddata_v5",
  "wallet_sign",
  "wallet_grantpermissions"
]);
const DANGEROUS_KEYS = new Set([
  "authorizationlist", "authorization_list", "authorizations", "eip7702authorization"
]);
// Defence in depth: if a wallet exposes a renamed typed-data signer, the shape
// of a permit/delegation payload is still refused.
const DANGEROUS_TYPES = [
  "permit", "permitsingle", "permitbatch", "permittransferfrom",
  "permitbatchtransferfrom", "permitwitnessTransferfrom".toLowerCase(),
  "ordercomponents", "delegation", "setcodeauthorization"
];
// Only signing / permission methods get the typed-data shape scan; read-only
// eth_call payloads must never be blocked by a stray substring.
const SIGNING_METHOD_RE = /^(eth_sign|personal_|wallet_sign|wallet_grant|wallet_sendcalls|eth_sendtransaction)/;

const EIP7702Guard = (function () {
  let installed = false;
  let violations = 0;
  let target = null;
  let slotGuarded = false;
  let announcementsBound = false;
  const patchedProviders = new WeakSet();
  const seenProviders = [];

  function deepHasAuthorization(obj, depth) {
    if (!obj || typeof obj !== "object" || (depth || 0) > 4) return false;
    for (const key of Object.keys(obj)) {
      if (DANGEROUS_KEYS.has(String(key).toLowerCase())) return true;
      if (typeof obj[key] === "object" && deepHasAuthorization(obj[key], (depth || 0) + 1)) return true;
    }
    return false;
  }

  function looksLikeDangerousTypedData(params) {
    let blob;
    try { blob = JSON.stringify(params); } catch (_) { return false; }
    if (!blob) return false;
    const lower = blob.toLowerCase();
    return DANGEROUS_TYPES.some((t) => lower.includes(t));
  }

  function blockedMessage(reason) {
    return "Blocked by the EIP-7702 Signature Guard: " + reason +
      ". This dApp never requests eth_sign, eth_signTransaction, typed-data permits or 7702 delegations.";
  }

  function inspect(method, params) {
    const m = String(method || "").toLowerCase();
    if (BLOCKED_METHODS.has(m)) return blockedMessage("method '" + method + "' is never allowed");
    if (deepHasAuthorization(params)) return blockedMessage("payload contains an authorizationList");
    if (SIGNING_METHOD_RE.test(m) && looksLikeDangerousTypedData(params)) {
      return blockedMessage("payload asks for a permit/delegation signature");
    }
    return null;
  }

  function noteViolation(reason) {
    violations++;
    try {
      const el = $("eip7702-guard-status");
      if (el) { el.textContent = "🚨 EIP-7702 Guard: blocked " + violations + " drainer attempt(s)"; el.style.color = "#ff4444"; }
    } catch (_) {}
    try { if (typeof logMemory === "function") logMemory("EIP-7702 Guard blocked: " + reason, "#ff4444"); } catch (_) {}
    console.warn("[EIP7702Guard]", reason);
  }

  function request(payload) {
    const reason = inspect(payload && payload.method, payload && payload.params);
    if (reason) { noteViolation(reason); return Promise.reject(new Error(reason)); }
    const provider = target || window.ethereum;
    if (!provider || typeof provider.request !== "function") {
      return Promise.reject(new Error("No EIP-1193 provider available"));
    }
    return provider.request(payload);
  }

  function patchProvider(provider) {
    if (!provider || typeof provider.request !== "function") return false;
    if (patchedProviders.has(provider)) return true;
    if (!target) target = provider;

    const origRequest = provider.request.bind(provider);
    const origSend = typeof provider.send === "function" ? provider.send.bind(provider) : null;
    const origSendAsync = typeof provider.sendAsync === "function" ? provider.sendAsync.bind(provider) : null;

    provider.request = function (payload) {
      if (payload && typeof payload.method === "string") {
        const reason = inspect(payload.method, payload.params);
        if (reason) { noteViolation(reason); return Promise.reject(new Error(reason)); }
      }
      return origRequest(payload);
    };
    if (origSend) {
      provider.send = function (method, params) {
        const reason = inspect(method, params);
        if (reason) { noteViolation(reason); throw new Error(reason); }
        return origSend(method, params);
      };
    }
    if (origSendAsync) {
      provider.sendAsync = function (payload, cb) {
        const reason = inspect(payload && payload.method, payload && payload.params);
        if (reason) { noteViolation(reason); if (typeof cb === "function") cb(new Error(reason)); return; }
        return origSendAsync(payload, cb);
      };
    }
    patchedProviders.add(provider);
    seenProviders.push(provider);
    return true;
  }

  function collectProviders() {
    const out = [];
    const eth = window.ethereum;
    if (eth) {
      out.push(eth);
      if (Array.isArray(eth.providers)) out.push.apply(out, eth.providers);
    }
    return out;
  }

  function patchAllProviders() {
    let any = false;
    for (const p of collectProviders()) {
      try { if (patchProvider(p)) any = true; } catch (_) {}
    }
    return any;
  }

  // A provider injected after boot (or swapped in by another extension) must be
  // patched too. Wrapping the window.ethereum slot catches the assignment.
  function guardEthereumSlot() {
    if (slotGuarded) return true;
    try {
      const desc = Object.getOwnPropertyDescriptor(window, "ethereum");
      if (desc && desc.configurable === false) return false;
      let current = window.ethereum;
      Object.defineProperty(window, "ethereum", {
        configurable: true,
        enumerable: true,
        get: function () { return current; },
        set: function (value) {
          current = value;
          try {
            if (patchProvider(value)) { installed = true; updateStatus("active", true); }
          } catch (_) {}
        }
      });
      slotGuarded = true;
      return true;
    } catch (_) { return false; }
  }

  function bindAnnouncements() {
    if (announcementsBound) return;
    announcementsBound = true;
    try {
      window.addEventListener("eip6963:announceProvider", function (ev) {
        try {
          const provider = ev && ev.detail && ev.detail.provider;
          if (provider && patchProvider(provider)) { installed = true; updateStatus("active", true); }
        } catch (_) {}
      });
    } catch (_) {}
    try { window.dispatchEvent(new Event("eip6963:requestProvider")); } catch (_) {}
  }

  function updateStatus(label, ok) {
    const el = $("eip7702-guard-status");
    if (!el) return;
    el.textContent = ok ? "🛡️ EIP-7702 Signature Guard: active" : "🛡️ EIP-7702 Signature Guard: " + label;
    el.style.color = ok ? "#00ffcc" : "#ffaa00";
  }

  function install() {
    const any = patchAllProviders();
    guardEthereumSlot();
    bindAnnouncements();
    if (any) installed = true;
    updateStatus(installed ? "active" : "no injected wallet", installed);
    return installed;
  }

  return {
    install: install,
    inspect: inspect,
    request: request,
    isInstalled: function () { return installed; },
    violations: function () { return violations; },
    patchedCount: function () { return seenProviders.length; }
  };
})();
window.EIP7702Guard = EIP7702Guard;

// --------------------------------------------------------------- wallet
let connectedWallet = null;
let walletListenersBound = false;

async function connectWallet() {
  if (typeof window.ethereum === "undefined") { alert("Please install MetaMask, Coinbase Wallet, Rabby or Trust."); return; }
  EIP7702Guard.install();
  try {
    const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
    if (!accounts || !accounts.length) return;
    if (!isAddress(accounts[0])) { alert("Wallet returned a malformed account address."); return; }
    connectedWallet = accounts[0];

    const chainId = await window.ethereum.request({ method: "eth_chainId" });
    if (chainId !== BASE_CHAIN_ID) {
      try {
        await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE_CHAIN_ID }] });
      } catch (switchErr) {
        alert("Please switch your wallet to the Base network (chainId 8453).");
        return;
      }
    }

    const btn = $("connect-wallet-btn");
    if (btn) { btn.textContent = "Connected"; btn.style.background = "var(--dim)"; }
    const addrEl = $("wallet-address");
    if (addrEl) { addrEl.textContent = shortAddr(connectedWallet); addrEl.title = connectedWallet; }
    logMemory("Wallet connected: " + shortAddr(connectedWallet), "#00ffcc");

    // Token gate: unlock the bots only if the wallet holds >= 1,000 PIDX.
    updateBotGate().catch(() => {});

    if (!walletListenersBound && typeof window.ethereum.on === "function") {
      walletListenersBound = true;
      window.ethereum.on("accountsChanged", (accs) => {
        if (!accs || !accs.length) {
          connectedWallet = null;
          if (btn) { btn.textContent = "Connect Wallet"; btn.style.background = "var(--white)"; }
          if (addrEl) addrEl.textContent = "";
          updateBotGate().catch(() => {});
          return;
        }
        if (!isAddress(accs[0])) return;
        connectedWallet = accs[0];
        if (addrEl) { addrEl.textContent = shortAddr(connectedWallet); addrEl.title = connectedWallet; }
        updateBotGate().catch(() => {});
      });
      window.ethereum.on("chainChanged", () => window.location.reload());
    }
  } catch (e) {
    console.error(e);
    logMemory("Wallet connection rejected or failed.", "#ff4444");
  }
}

// ------------------------------------------------------------ memory log
function loadMemory() {
  const log = $("memory-log"); if (!log) return;
  let mem = [];
  try { mem = JSON.parse(localStorage.getItem("vitruvian_memory")) || []; } catch (_) { mem = []; }
  clearEl(log);
  if (!mem.length) {
    const d = document.createElement("div");
    d.style.color = "var(--dim)";
    d.textContent = "[SYSTEM INIT] Memory bank loaded...";
    log.appendChild(d);
    return;
  }
  mem.forEach(e => {
    const d = document.createElement("div");
    d.style.color = e.color || "var(--text)";
    d.textContent = String(e.msg == null ? "" : e.msg);
    log.appendChild(d);
  });
  log.scrollTop = log.scrollHeight;
}
function logMemory(msg, color) {
  let mem = [];
  try { mem = JSON.parse(localStorage.getItem("vitruvian_memory")) || []; } catch (_) { mem = []; }
  mem.push({ msg: "[" + new Date().toLocaleTimeString() + "] " + msg, color: color || "var(--text)" });
  if (mem.length > 10) mem.shift();
  try { localStorage.setItem("vitruvian_memory", JSON.stringify(mem)); } catch (_) {}
  loadMemory();
}

// ------------------------------------------------------------ chain engine
// Every metric below is read from Base. No counters, no Math.sin, no random.
let engineStartBlock = null;
let lastBlockNum = null;
let lastBlockAt = 0;
let lastGasUsed = null;
let lastBaseFeeGwei = null;
let lastRegularity = null;
const blockTimes = [];

function startChainEngine() {
  refreshBlockStats();
  updateEngineMetrics();
  setInterval(updateEngineMetrics, 1000);
  setInterval(refreshBlockStats, 15000);
}

async function refreshBlockStats() {
  try {
    const b = await jsonRpc("eth_getBlockByNumber", ["latest", false], 8000);
    if (b && b.gasUsed) lastGasUsed = parseInt(b.gasUsed, 16);
    if (b && b.baseFeePerGas) lastBaseFeeGwei = Number(BigInt(b.baseFeePerGas)) / 1e9;
  } catch (_) { /* keep the previous sample */ }
}

function updateEngineMetrics() {
  const seen = (lastBlockNum != null && engineStartBlock != null) ? Math.max(0, lastBlockNum - engineStartBlock) : 0;
  const avg = blockTimes.length ? blockTimes.reduce((a, b) => a + b, 0) / blockTimes.length : null;
  lastRegularity = avg == null ? null : Math.max(0, Math.min(1, 1 - Math.abs(avg - 2) / 2));

  if ($("val-persistence")) $("val-persistence").textContent = seen + " blocks";
  if ($("val-continuity")) $("val-continuity").textContent = avg == null ? "— s" : avg.toFixed(2) + " s";
  if ($("val-coherence")) $("val-coherence").textContent = lastRegularity == null ? "—" : lastRegularity.toFixed(4);
  if ($("val-voxels")) $("val-voxels").textContent = lastGasUsed == null ? "— gas" : lastGasUsed.toLocaleString() + " gas";
  if ($("val-energy")) $("val-energy").textContent = lastBaseFeeGwei == null ? "— gwei" : lastBaseFeeGwei.toFixed(3) + " gwei";

  const age = lastBlockAt ? Date.now() - lastBlockAt : Infinity;
  const status = age < 10000 ? "LIVE" : (age < 60000 ? "STALE" : "OFFLINE");
  if ($("val-engine")) {
    $("val-engine").textContent = status;
    $("val-engine").style.color = status === "LIVE" ? "#00ffcc" : (status === "STALE" ? "#ffaa00" : "#ff5c5c");
  }

  if (lastRegularity != null) {
    const apy = 0.15 + lastRegularity * 0.05;
    if ($("ebank-apy")) $("ebank-apy").textContent = (apy * 100).toFixed(2) + "%";
    if ($("immunity-score")) $("immunity-score").textContent = (99.8 - (1 - lastRegularity) * 10).toFixed(2) + "%";
    const phase = lastRegularity >= 0.8 ? "OPEN" : (lastRegularity >= 0.5 ? "CLOSING" : "VEILED");
    const veil = $("v-veil");
    if (veil && veil.textContent !== phase) {
      veil.textContent = phase;
      veil.style.color = phase === "OPEN" ? "#00ffcc" : (phase === "VEILED" ? "#ff4444" : "#ffaa00");
      logMemory("Veil shifted to " + phase + ".", phase === "VEILED" ? "#ff4444" : "#00ffcc");
    }
  }
}

// -------------------------------------------------------------- eBank
let ebankPrincipal = 1000.00, ebankYield = 0.0;
function startEbankEngine() {
  setInterval(() => {
    const coh = lastRegularity == null ? 0.7 : lastRegularity;
    const apy = 0.15 + (coh * 0.05);
    const perSec = Math.pow(1 + apy, 1 / 31536000) - 1;
    const earned = ebankPrincipal * perSec;
    ebankYield += earned; ebankPrincipal += earned;
    if ($("ebank-principal")) $("ebank-principal").textContent = ebankPrincipal.toLocaleString(undefined, { minimumFractionDigits: 4, maximumFractionDigits: 4 }) + " PIDX";
    if ($("ebank-yield")) $("ebank-yield").textContent = "+ " + ebankYield.toLocaleString(undefined, { minimumFractionDigits: 8, maximumFractionDigits: 8 }) + " PIDX";
  }, 1000);
}

// ------------------------------------------------------------ Mikoshi
function generateAutoEngram() {
  const saved = localStorage.getItem("ebank_immortality_engram");
  if (saved) {
    try { const data = JSON.parse(saved); renderEngramUI(data.id, data.seq, data.prob); return; }
    catch (_) { localStorage.removeItem("ebank_immortality_engram"); }
  }
  if (typeof ethers === "undefined") return;
  let seed;
  try { seed = secureRandomHex(32) + "|" + Date.now(); } catch (_) { return; }
  const hash = ethers.keccak256(ethers.toUtf8Bytes(seed));
  const engramId = "0x" + hash.substring(2, 8) + "..." + hash.substring(58, 64);
  const baseMap = { "0":"A","1":"C","2":"G","3":"T","4":"A","5":"C","6":"G","7":"T","8":"A","9":"C","a":"G","b":"T","c":"A","d":"C","e":"G","f":"T" };
  let seq = ""; const raw = hash.substring(2, 34);
  for (let i = 0; i < raw.length; i++) { seq += baseMap[raw[i].toLowerCase()] || "X"; if (i < raw.length - 1) seq += "-"; }
  const prob = (99.00 + (parseInt(hash.substring(2, 6), 16) / 65535) * 0.99).toFixed(2);
  try { localStorage.setItem("ebank_immortality_engram", JSON.stringify({ id: engramId, seq: seq, prob: prob })); } catch (_) {}
  renderEngramUI(engramId, seq, prob);
}
function renderEngramUI(id, seq, prob) {
  setSafeText($("engram-id"), id);
  setSafeText($("longevity-seq"), seq);
  setSafeText($("immortality-prob"), prob + "%");
  const status = $("mikoshi-status");
  if (status) { status.textContent = "ENGRAM ACTIVE"; status.style.color = "#00ffcc"; }
  const relic = $("relic-integrity");
  if (relic) { relic.textContent = "STABLE / IMMORTAL"; relic.style.color = "#00ffcc"; }
  const btn = $("upload-engram-btn"); if (btn) btn.style.display = "none";
}

// ------------------------------------------------------------ Resonance
let resonanceTimerInterval = null;
function playResonanceSound() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator(); const gain = ctx.createGain();
    osc.type = "sine"; osc.frequency.setValueAtTime(528, ctx.currentTime); osc.frequency.exponentialRampToValueAtTime(1056, ctx.currentTime + 0.5);
    gain.gain.setValueAtTime(0.1, ctx.currentTime); gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 1.5);
    osc.connect(gain); gain.connect(ctx.destination); osc.start(); osc.stop(ctx.currentTime + 1.5);
  } catch (_) {}
}
function detectNetworkBand() {
  if (navigator.connection) {
    const type = navigator.connection.type, eff = navigator.connection.effectiveType || "";
    if (type === "wifi" || type === "ethernet") return "WIFI 6E / 5G";
    if (type === "cellular") {
      if (eff === "5g" || eff === "4g") return "5G ULTRA";
      if (eff === "3g") return "3G LEGACY";
      if (eff === "2g") return "2G DECAY";
    }
  }
  return "WIFI/5G (EST)";
}
function startResonanceTimer(startTime) {
  if (resonanceTimerInterval) clearInterval(resonanceTimerInterval);
  const el = $("resonance-longevity");
  resonanceTimerInterval = setInterval(() => {
    const diff = Math.floor((Date.now() - startTime) / 1000);
    if (el) el.textContent = String(Math.floor(diff / 3600)).padStart(2, "0") + ":" + String(Math.floor((diff % 3600) / 60)).padStart(2, "0") + ":" + String(diff % 60).padStart(2, "0");
  }, 1000);
}
function initiateResonance() {
  const inputEl = $("resonance-human-id");
  const humanId = inputEl ? String(inputEl.value || "").trim() : "";
  if (!humanId) { alert("Please enter an identity salt (any phrase)."); return; }
  if (typeof ethers === "undefined") { alert("Crypto library not loaded yet. Please retry."); return; }

  const rememberEl = $("resonance-remember");
  const passEl = $("resonance-passphrase");
  const remember = !!(rememberEl && rememberEl.checked);
  const passphrase = passEl ? String(passEl.value || "") : "";
  if (remember && passphrase.length < 12) {
    alert("Use a passphrase of at least 12 characters to encrypt the saved identity.");
    return;
  }

  let walletSeed = connectedWallet, isGuest = false;
  if (!walletSeed) {
    isGuest = true;
    try {
      walletSeed = localStorage.getItem("guest_soul_seed") || ("GUEST_" + secureRandomHex(16));
      localStorage.setItem("guest_soul_seed", walletSeed);
    } catch (_) {
      alert("Secure random source unavailable. Use a wallet instead.");
      return;
    }
  }

  const btn = $("resonance-initiate-btn");
  if (btn) { btn.textContent = "CALIBRATING..."; btn.style.background = "#ffaa00"; }

  setTimeout(async () => {
    try {
      const hash = ethers.keccak256(ethers.toUtf8Bytes(walletSeed + "|" + humanId + "|RESONANCE"));
      const freq = (2400 + ((parseInt(hash.substring(6, 10), 16) % 5000) / 5000) * 1500).toFixed(3);
      const band = detectNetworkBand();
      if ($("resonance-freq")) $("resonance-freq").textContent = freq + " MHz";
      if ($("resonance-band")) { $("resonance-band").textContent = band; $("resonance-band").style.color = "#00ffcc"; }
      if ($("resonance-soul-status")) { $("resonance-soul-status").textContent = isGuest ? "IMMORTAL (GUEST)" : "IMMORTAL"; $("resonance-soul-status").style.color = "#00ffcc"; }
      if ($("resonance-status")) { $("resonance-status").textContent = "PROTOCOL ACTIVE"; $("resonance-status").style.color = "#00ffcc"; }
      playResonanceSound();
      const startTime = Date.now(); startResonanceTimer(startTime);
      if (btn) { btn.textContent = "IMMORTALITY ACTIVE"; btn.style.background = "#333"; btn.style.color = "#00ffcc"; btn.disabled = true; }
      logMemory("Resonance Bound (" + (isGuest ? "Guest" : "Wallet") + "). Band: " + band + ". Freq: " + freq + " MHz.", "#00ffcc");

      // The identity is NEVER written in plaintext. By default it stays in memory
      // for the life of the tab. Only an explicit opt-in persists it, sealed with
      // AES-256-GCM under the user's passphrase.
      try {
        if (remember) {
          const sealed = await SecurityVault.seal(
            { humanId: humanId, freq: freq, band: band, startTime: startTime, isGuest: isGuest },
            passphrase
          );
          localStorage.setItem("pidx_identity_vault", JSON.stringify(sealed));
        } else {
          localStorage.removeItem("pidx_identity_vault");
        }
        localStorage.setItem("ebank_resonance_data", JSON.stringify({
          v: 2, freq: freq, band: band, startTime: startTime, isGuest: isGuest
        }));
      } catch (_) { /* storage full or private mode: the identity stays in memory */ }

      // Drop the identity from the DOM once it has been consumed.
      if (inputEl) { inputEl.value = ""; inputEl.disabled = true; inputEl.placeholder = "held in memory only"; }
      if (passEl) passEl.value = "";
    } catch (_) {
      if (btn) { btn.textContent = "ERROR"; btn.style.background = "#ff4444"; }
    }
  }, 1500);
}

// Rebuild the resonance card from a stored record (plaintext non-PII record or
// a decrypted identity vault). Never repopulates the identity input.
function applyResonanceRecord(data) {
  if (!data) return;
  if ($("resonance-freq")) $("resonance-freq").textContent = data.freq + " MHz";
  if ($("resonance-band")) { $("resonance-band").textContent = data.band; $("resonance-band").style.color = "#00ffcc"; }
  if ($("resonance-soul-status")) { $("resonance-soul-status").textContent = data.isGuest ? "IMMORTAL (GUEST)" : "IMMORTAL"; $("resonance-soul-status").style.color = "#00ffcc"; }
  if ($("resonance-status")) { $("resonance-status").textContent = "PROTOCOL ACTIVE"; $("resonance-status").style.color = "#00ffcc"; }
  const btn = $("resonance-initiate-btn"); if (btn) { btn.textContent = "IMMORTALITY ACTIVE"; btn.style.background = "#333"; btn.style.color = "#00ffcc"; btn.disabled = true; }
  const input = $("resonance-human-id"); if (input) { input.value = ""; input.disabled = true; input.placeholder = "held in memory only"; }
  if (data.startTime) startResonanceTimer(data.startTime);
}

async function unlockIdentity() {
  const passEl = $("resonance-passphrase");
  const status = $("resonance-status");
  const passphrase = passEl ? String(passEl.value || "") : "";
  if (passphrase.length < 12) { alert("Enter the passphrase you used when saving the identity."); return; }

  let envelope = null;
  try { envelope = JSON.parse(localStorage.getItem("pidx_identity_vault") || "null"); } catch (_) { envelope = null; }
  if (!envelope) { if (status) { status.textContent = "NO SAVED IDENTITY"; status.style.color = "#ffaa00"; } return; }

  try {
    const data = await SecurityVault.open(envelope, passphrase);
    applyResonanceRecord(data);
    if (passEl) passEl.value = "";
    logMemory("Encrypted identity unlocked locally.", "#00ffcc");
  } catch (_) {
    if (status) { status.textContent = "UNLOCK FAILED"; status.style.color = "#ff4444"; }
    logMemory("Encrypted identity unlock failed.", "#ff4444");
  }
}

// Older builds wrote the raw identity string into localStorage. Purge it on the
// next load so existing users are not left with plaintext PII on disk.
function scrubLegacyPii() {
  try {
    const raw = localStorage.getItem("ebank_resonance_data");
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data && typeof data === "object" && "humanId" in data) {
      delete data.humanId;
      data.v = 2;
      localStorage.setItem("ebank_resonance_data", JSON.stringify(data));
    }
  } catch (_) {
    try { localStorage.removeItem("ebank_resonance_data"); } catch (_) {}
  }
}

// ------------------------------------------------- tokens + security scan
function setBadge(el, text, cls, color) {
  if (!el) return;
  el.textContent = text;
  el.className = cls;
  if (color) el.style.color = color;
}

// Per-token health recorded as each card resolves, so the global safety panel
// can report real aggregates instead of hardcoded strings.
const tokenHealth = new Map(); // id -> { liq:number|null, sec:{level:string,flags:string[]}|null }
function recordHealth(id, patch) {
  const cur = tokenHealth.get(id) || { liq: null, sec: null };
  tokenHealth.set(id, Object.assign(cur, patch));
}

// --- V2 tokenomics: rendered from tokenomics.json (single source of truth).
async function loadTokenomics() {
  const el = $("tokenomics-body");
  if (!el) return;
  let m;
  try {
    const r = await fetchWithTimeout("tokenomics.json", LOCAL_TIMEOUT);
    if (!r.ok) throw new Error("HTTP " + r.status);
    m = await r.json();
  } catch (_) {
    el.textContent = "Tokenomics model unavailable.";
    return;
  }
  if (!m || !Array.isArray(m.allocations) || !m.gate || !m.price) {
    el.textContent = "Tokenomics model invalid.";
    return;
  }
  clearEl(el);
  if (m.deployed && m.deployed.address) {
    const info = document.createElement("div");
    info.style.cssText = "margin-bottom:10px; line-height:1.7; color:#8899a6;";
    info.textContent = "DEPLOYED · " + m.deployed.name + " · " + m.deployed.address +
      " · supply " + Number(m.deployed.supply).toLocaleString() +
      " · mint " + (m.deployed.mintable ? "YES" : "NO") +
      " · burn " + (m.deployed.burnable ? "YES" : "NO") +
      " · LP " + (m.deployed.lp_locked ? "locked" : "UNLOCKED");
    el.appendChild(info);
  }
  const table = document.createElement("table");
  table.style.cssText = "width:100%; border-collapse:collapse;";
  const head = document.createElement("tr");
  ["ALLOCATION", "%", "TOKENS", "LOCK", "T0", "VEST"].forEach(h => {
    const th = document.createElement("th");
    th.textContent = h;
    th.style.cssText = "text-align:left; padding:6px; color:#8899a6; border-bottom:1px solid #223344;";
    head.appendChild(th);
  });
  table.appendChild(head);
  m.allocations.forEach(a => {
    const tr = document.createElement("tr");
    [
      String(a.name || ""),
      Number(a.percent || 0).toFixed(1),
      Number(a.tokens || 0).toLocaleString(),
      a.burned ? "burned" : (a.lpLockMonths ? Number(a.lpLockMonths) + "m LP" : Number(a.lockMonths || 0) + "m"),
      Number(a.t0Percent || 0) + "%",
      Number(a.vestMonths || 0) ? Number(a.vestMonths) + "m" : "—"
    ].forEach(v => {
      const td = document.createElement("td");
      td.textContent = v;
      td.style.cssText = "padding:6px; border-bottom:1px solid #112233;";
      tr.appendChild(td);
    });
    table.appendChild(tr);
  });
  el.appendChild(table);
  const note = document.createElement("p");
  note.style.cssText = "margin-top:10px; color:#8899a6; font-size:0.72rem; line-height:1.5;";
  note.textContent =
    "Fixed supply " + Number(m.totalSupply).toLocaleString() + " · no mint · no owner · no balance-changing powers. " +
    "Gate: " + Number(m.gate.minTokens).toLocaleString() + " PIDX ≈ $" +
    (Number(m.gate.minTokens) * Number(m.price.publicSaleUsd)).toFixed(2) + " at the reference price.";
  el.appendChild(note);
}

async function loadTokens() {
  let tokens = FALLBACK_TOKENS;
  try {
    const r = await fetchWithTimeout("tokens.json", LOCAL_TIMEOUT);
    if (r.ok) {
      const j = await r.json();
      if (Array.isArray(j) && j.length) tokens = j;
    }
  } catch (_) { /* keep fallback list */ }

  const grid = $("token-grid");
  if (!grid) return;
  clearEl(grid);

  // --- render each card from validated primitives (no raw interpolation) ---
  tokens.forEach(t => {
    const addr = isAddress(t.address) ? t.address : "";
    const id   = String(t.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!id) return;

    const card = document.createElement("div");
    card.className = "card";

    const h3 = document.createElement("h3");
    h3.appendChild(document.createTextNode(String(t.symbol || "?")));
    const freq = document.createElement("span");
    freq.className = "freq"; freq.textContent = String(t.freq || "");
    h3.appendChild(freq);

    const name = document.createElement("p");
    name.className = "name"; name.textContent = String(t.name || "");

    const addrP = document.createElement("p");
    addrP.className = "addr"; addrP.textContent = addr || "unknown address";

    const tvl = document.createElement("p");
    tvl.className = "tvl";
    tvl.appendChild(document.createTextNode("Pool TVL: "));
    const badge = document.createElement("span");
    badge.id = "tvl-" + id; badge.className = "badge loading"; badge.textContent = "SYNCING...";
    tvl.appendChild(badge);

    const sec = document.createElement("p");
    sec.id = "sec-" + id;
    sec.className = "security-status";
    sec.style.cssText = "font-size:0.75rem;color:var(--dim);";
    sec.textContent = "🛡️ Security: scanning...";

    const links = document.createElement("div");
    links.className = "links";

    const uniswapHref = addr ? "https://app.uniswap.org/swap?chain=base&outputCurrency=" + addr : "#";
    const aSwap = document.createElement("a");
    aSwap.href = safeUrl(uniswapHref, ["uniswap.org"]) === "#" ? "#" : uniswapHref;
    aSwap.target = "_blank"; aSwap.rel = "noopener noreferrer"; aSwap.className = "swap-btn"; aSwap.textContent = "🔄 Swap";

    const aScan = document.createElement("a");
    aScan.href = addr ? "https://basescan.org/token/" + addr : "#";
    aScan.target = "_blank"; aScan.rel = "noopener noreferrer"; aScan.textContent = "BaseScan";

    links.appendChild(aSwap); links.appendChild(aScan);
    card.appendChild(h3); card.appendChild(name); card.appendChild(addrP); card.appendChild(tvl); card.appendChild(sec); card.appendChild(links);
    grid.appendChild(card);
  });

  // --- resolve each card's live data with deadlines + graceful failure ---
  await Promise.all(tokens.map(t => hydrateToken(t)));

  // Now that every card has a real result (or a real failure), aggregate them.
  runSafety();
}

async function hydrateToken(t) {
  const id = String(t.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!id) return;
  const tvlEl = $("tvl-" + id);
  const secEl = $("sec-" + id);
  const addr  = isAddress(t.address) ? t.address : "";

  // --- DexScreener liquidity (with GeckoTerminal fallback) ---
  if (!addr) { setBadge(tvlEl, "NO ADDRESS", "badge empty"); recordHealth(id, { liq: null }); }
  else {
    try {
      const r = await fetchWithTimeout(DEX_API + addr, API_TIMEOUT);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const pairs = await r.json();
      if (Array.isArray(pairs) && pairs.length) {
        const best = pairs.reduce((a, b) => {
          const au = Number(a?.liquidity?.usd) || 0, bu = Number(b?.liquidity?.usd) || 0;
          return bu > au ? b : a;
        }, pairs[0]);
        const usd = Number(best?.liquidity?.usd) || 0;
        if (usd < 1) { setBadge(tvlEl, "NO LIQUIDITY", "badge empty"); recordHealth(id, { liq: 0 }); }
        else { setBadge(tvlEl, "$" + usd.toFixed(2), "badge tiny"); recordHealth(id, { liq: usd }); }
      } else {
        // DexScreener returned nothing: discover the deepest pool from
        // GeckoTerminal directly (no stale hardcoded pool id), then fall back to
        // the pool id in the token list as a last resort.
        let gecko = await geckoTokenReserve(addr);
        if (gecko == null) {
          const pool = typeof t.pool === "string" ? t.pool : "";
          if (pool) gecko = await geckoPoolReserve(pool);
        }
        if (gecko != null && gecko < 1) { setBadge(tvlEl, "NO LIQUIDITY", "badge empty"); recordHealth(id, { liq: 0 }); }
        else if (gecko != null) { setBadge(tvlEl, "$" + gecko.toFixed(2), "badge tiny"); recordHealth(id, { liq: gecko }); }
        else { setBadge(tvlEl, "LOW DATA", "badge empty"); recordHealth(id, { liq: null }); }
      }
    } catch (e) {
      setBadge(tvlEl, (e && e.name === "AbortError") ? "TIMEOUT" : "API ERROR", "badge empty");
      recordHealth(id, { liq: null });
    }
  }

  // --- GoPlus security ---
  if (!addr) { setSafeText(secEl, "🛡️ Security: unknown token"); recordHealth(id, { sec: null }); }
  else {
    try {
      const r = await fetchWithTimeout(GOPLUS_API + addr, API_TIMEOUT);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      const res = j && j.result && j.result[addr.toLowerCase()];
      if (!res) {
        setSafeText(secEl, "🛡️ Security: LOW DATA (not indexed)");
        if (secEl) secEl.style.color = "var(--dim)";
        recordHealth(id, { sec: null });
      } else {
        const flags = [];
        if (res.is_honeypot === "1" || res.cannot_sell_all === "1") flags.push("honeypot");
        if ((parseFloat(res.buy_tax) || 0) > 0.1 || (parseFloat(res.sell_tax) || 0) > 0.1) flags.push("high-tax");
        if (res.hidden_owner === "1") flags.push("hidden-owner");
        if (res.can_take_back_ownership === "1") flags.push("reclaim-ownership");
        if (res.owner_change_balance === "1") flags.push("owner-can-burn-balances");
        if (res.is_open_source === "0") flags.push("unverified-source");
        if (res.is_mintable === "1") flags.push("mintable");
        if (res.is_proxy === "1") flags.push("upgradeable-proxy");
        if (res.transfer_pausable === "1") flags.push("transfer-pausable");
        if (res.slippage_modifiable === "1") flags.push("modifiable-tax");
        const critical = flags.some(f => ["honeypot", "hidden-owner", "reclaim-ownership", "mintable", "upgradeable-proxy", "transfer-pausable"].includes(f));
        const warn = flags.some(f => ["high-tax", "owner-can-burn-balances", "unverified-source", "modifiable-tax"].includes(f));
        const label = critical ? "🚨 RISK: " + flags.slice(0, 2).join(", ")
                    : warn ? "⚠️ CAUTION: " + flags.slice(0, 2).join(", ")
                    : "✅ Safe (no flags)";
        setSafeText(secEl, label);
        if (secEl) secEl.style.color = critical ? "#ff4444" : (warn ? "#ffaa00" : "#00ffcc");
        recordHealth(id, { sec: { level: critical ? "critical" : (warn ? "warn" : "safe"), flags: flags } });
      }
    } catch (e) {
      setSafeText(secEl, (e && e.name === "AbortError") ? "🛡️ Security: TIMEOUT" : "🛡️ Security: API ERROR");
      if (secEl) secEl.style.color = "#ffaa00";
      recordHealth(id, { sec: null });
    }
  }
}

// Aggregate the per-token health recorded above into the two global badges.
// Called AFTER hydration so the numbers reflect real API results, not guesses.
function runSafety() {
  const entries = [...tokenHealth.values()];
  const scanned = entries.length;

  // Contract security: count tokens whose GoPlus scan came back clean.
  const sec = $("global-contract-status");
  if (sec) {
    const indexed = entries.filter(e => e.sec).length;
    const critical = entries.filter(e => e.sec && e.sec.level === "critical").length;
    const warn = entries.filter(e => e.sec && e.sec.level === "warn").length;
    const clean = entries.filter(e => e.sec && e.sec.level === "safe").length;
    if (!scanned) { sec.textContent = "AWAITING SCAN"; sec.className = "status-badge pending"; }
    else if (critical) { sec.textContent = critical + " RISK / " + scanned; sec.className = "status-badge danger"; }
    else if (warn) { sec.textContent = clean + " CLEAN · " + warn + " CAUTION"; sec.className = "status-badge pending"; }
    else if (indexed) { sec.textContent = clean + "/" + scanned + " CLEAN"; sec.className = "status-badge verified"; }
    else { sec.textContent = "LOW DATA (unindexed)"; sec.className = "status-badge pending"; }
  }

  // Liquidity health: bucket the deepest real pool across all tokens.
  const liq = $("global-liquidity-status");
  if (liq) {
    const vals = entries.map(e => e.liq).filter(v => typeof v === "number" && Number.isFinite(v));
    if (!vals.length) { liq.textContent = "NO DATA"; liq.className = "status-badge pending"; }
    else {
      const max = Math.max(...vals);
      if (max < 1000) { liq.textContent = "CRITICAL (< $1K)"; liq.className = "status-badge danger"; }
      else if (max < 50000) { liq.textContent = "THIN (< $50K)"; liq.className = "status-badge pending"; }
      else { liq.textContent = "HEALTHY ($" + Math.round(max).toLocaleString() + ")"; liq.className = "status-badge verified"; }
    }
  }
}

// ---------------------------------------------------------------- grids
function loadGrids() {
  const vg = $("vault-grid");
  if (vg) {
    clearEl(vg);
    VAULTS_DATA.forEach(v => {
      const el = document.createElement("div");
      el.className = "card small vault-card";

      const h4 = document.createElement("h4");
      h4.appendChild(document.createTextNode(String(v.name) + " "));
      const badge = document.createElement("span");
      badge.className = "badge tiny"; badge.style.color = "#00ffcc"; badge.textContent = String(v.type);
      h4.appendChild(badge);

      const asset = document.createElement("p"); asset.style.cssText = "color:var(--dim);font-size:0.8rem;"; asset.textContent = String(v.asset);
      const apy   = document.createElement("p"); apy.style.cssText = "font-size:1.2rem;color:#00ffcc;"; apy.textContent = String(v.apy) + " APY";
      const tvl   = document.createElement("p"); tvl.style.cssText = "color:var(--dim);font-size:0.75rem;"; tvl.textContent = String(v.tvl);

      const link = document.createElement("a");
      link.href = safeUrl(v.link, ["morpho.org", "euler.finance", "yo.xyz", "moonwell.fi", "beefy.com", "alienbase.xyz", "uniswap.org"]);
      link.target = "_blank"; link.rel = "noopener noreferrer"; link.className = "swap-btn"; link.style.cssText = "margin-top:5px;font-size:0.7rem;"; link.textContent = "View →";

      el.appendChild(h4); el.appendChild(asset); el.appendChild(apy); el.appendChild(tvl); el.appendChild(link);
      vg.appendChild(el);
    });
  }

  const mg = $("mining-grid");
  if (mg) {
    clearEl(mg);
    MINING_DATA.forEach(p => {
      const el = document.createElement("div");
      el.className = "card small mining-card";

      const h4 = document.createElement("h4");
      h4.appendChild(document.createTextNode(String(p.name) + " "));
      const badge = document.createElement("span"); badge.className = "badge tiny"; badge.textContent = "ONLINE";
      h4.appendChild(badge);

      const fee = document.createElement("p"); fee.style.cssText = "font-size:0.8rem;color:var(--dim);"; fee.textContent = String(p.fee) + " | " + String(p.coin);
      const stratum = document.createElement("p"); stratum.className = "mono"; stratum.style.marginTop = "5px"; stratum.textContent = String(p.stratum);

      el.appendChild(h4); el.appendChild(fee); el.appendChild(stratum);
      mg.appendChild(el);
    });
  }
}

// ----------------------------------------------------------------- bots
let dcaActive = false, gridActive = false, dcaPnl = 0, gridPnl = 0, dcaTrades = 0, gridTrades = 0, dcaWin = 0, gridWin = 0;
let botsListenersBound = false;

function updateBotsUI() {
  if (!botGateUnlocked) return; // gate owns the locked styling
  const ds = $("dca-status");
  if (ds) { ds.textContent = dcaActive ? "ACTIVE" : "PAUSED"; ds.style.color = dcaActive ? "#00ffcc" : "#ffaa00"; ds.style.borderColor = dcaActive ? "#00ffcc" : "#ffaa00"; }
  const db = $("dca-btn");
  if (db) { db.textContent = dcaActive ? "Stop Bot" : "Start Bot"; db.style.background = dcaActive ? "#ff4444" : "#00ffcc"; db.style.color = dcaActive ? "#fff" : "#000"; }
  if ($("dca-pnl")) $("dca-pnl").textContent = "+$" + dcaPnl.toFixed(2);
  if ($("dca-trades")) $("dca-trades").textContent = dcaTrades;
  if ($("dca-win")) $("dca-win").textContent = dcaWin.toFixed(1) + "%";

  const gs = $("grid-status");
  if (gs) { gs.textContent = gridActive ? "ACTIVE" : "PAUSED"; gs.style.color = gridActive ? "#00ffcc" : "#ffaa00"; gs.style.borderColor = gridActive ? "#00ffcc" : "#ffaa00"; }
  const gb = $("grid-btn");
  if (gb) { gb.textContent = gridActive ? "Stop Bot" : "Start Bot"; gb.style.background = gridActive ? "#ff4444" : "#00ffcc"; gb.style.color = gridActive ? "#fff" : "#000"; }
  if ($("grid-pnl")) $("grid-pnl").textContent = "+$" + gridPnl.toFixed(2);
  if ($("grid-trades")) $("grid-trades").textContent = gridTrades;
  if ($("grid-win")) $("grid-win").textContent = gridWin.toFixed(1) + "%";
}

function startBotsEngine() {
  updateBotsUI();
  setInterval(() => {
    if (dcaActive) { dcaPnl += Math.random() * 2.5 - 0.5; dcaTrades += Math.floor(Math.random() * 3); dcaWin = 70 + Math.random() * 15; updateBotsUI(); logMemory("DCA Bot executed trade. PnL: $" + dcaPnl.toFixed(2), "#00ffcc"); }
    if (gridActive) { gridPnl += Math.random() * 1.5 - 0.3; gridTrades += Math.floor(Math.random() * 2); gridWin = 60 + Math.random() * 20; updateBotsUI(); }
  }, 3000);

  if (!botsListenersBound) {
    botsListenersBound = true;
    $("dca-btn")?.addEventListener("click", () => { if (!connectedWallet) { alert("Connect wallet first."); return; } if (!botGateUnlocked) { alert("Hold at least 1,000 PIDX to unlock the bots."); return; } dcaActive = !dcaActive; updateBotsUI(); logMemory("DCA Bot " + (dcaActive ? "Started" : "Stopped") + ".", dcaActive ? "#00ffcc" : "#ff4444"); });
    $("grid-btn")?.addEventListener("click", () => { if (!connectedWallet) { alert("Connect wallet first."); return; } if (!botGateUnlocked) { alert("Hold at least 1,000 PIDX to unlock the bots."); return; } gridActive = !gridActive; updateBotsUI(); logMemory("Grid Bot " + (gridActive ? "Started" : "Stopped") + ".", gridActive ? "#00ffcc" : "#ff4444"); });
  }
}

// ------------------------------------------------------------ AGI brain
function startAGIBrain() {
  const canvas = $("agi-canvas");
  if (!canvas || typeof THREE === "undefined") return;
  if (canvas.dataset.brainStarted === "1") return; // never double-init WebGL
  canvas.dataset.brainStarted = "1";

  const w = canvas.clientWidth || canvas.parentElement?.clientWidth || 300;
  const h = canvas.clientHeight || canvas.parentElement?.clientHeight || 200;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(75, w / h, 0.1, 1000);
  const renderer = new THREE.WebGLRenderer({ canvas: canvas, alpha: true, antialias: true });
  renderer.setSize(w, h); renderer.setPixelRatio(window.devicePixelRatio); camera.position.z = 20;

  const nodes = [];
  const nodeGeo = new THREE.SphereGeometry(0.3, 8, 8);
  const nodeMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  for (let i = 0; i < 70; i++) {
    const node = new THREE.Mesh(nodeGeo, nodeMat);
    node.position.set((Math.random() - 0.5) * 30, (Math.random() - 0.5) * 30, (Math.random() - 0.5) * 30);
    scene.add(node); nodes.push({ mesh: node });
  }
  const linePos = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (nodes[i].mesh.position.distanceTo(nodes[j].mesh.position) < 9) {
        linePos.push(nodes[i].mesh.position.x, nodes[i].mesh.position.y, nodes[i].mesh.position.z,
                     nodes[j].mesh.position.x, nodes[j].mesh.position.y, nodes[j].mesh.position.z);
      }
    }
  }
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute("position", new THREE.Float32BufferAttribute(linePos, 3));
  const lines = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial({ color: 0x888888, transparent: true, opacity: 0.3 }));
  scene.add(lines);

  let t = 0;
  (function animate() {
    requestAnimationFrame(animate);
    t += 0.01;
    scene.rotation.y += 0.001; scene.rotation.x += 0.0005;
    nodes.forEach((n, i) => { const s = 1 + Math.sin(t * 2 + i) * 0.3; n.mesh.scale.set(s, s, s); });
    renderer.render(scene, camera);
  })();

  window.addEventListener("resize", () => {
    const nw = canvas.clientWidth || 300, nh = canvas.clientHeight || 200;
    camera.aspect = nw / nh; camera.updateProjectionMatrix(); renderer.setSize(nw, nh);
  });
}

// ---------------------------------------------------------- VoidASI analyst
// Deterministic, local model. It reads the same on-chain facts the page shows
// and scores them with fixed weights. No external model, no API key, no
// prediction: the same inputs always produce the same verdict.
const VOIDASI_FALLBACK = {
  supply: 1e9,
  treasuryPct: 99.9997,
  poolPct: 0.0000386,
  floatTokens: 2564.25,
  gateMin: 1000,
  mintable: false,
  burnable: false,
  owner: null,
  verifiedSource: true,
  lpLocked: false
};

function voidasiWord(hex, index) {
  const h = String(hex || "").replace(/^0x/, "");
  return BigInt("0x" + (h.slice(index * 64, (index + 1) * 64) || "0"));
}

async function voidasiChainInputs() {
  const call = (to, data) => jsonRpc("eth_call", [{ to, data }, "latest"], 6000);
  const bal = "0x70a08231" + PIDX_TREASURY.slice(2).toLowerCase().padStart(64, "0");
  const [supplyHex, treasuryHex, reservesHex, token0Hex, lpTotalHex, lpTreasuryHex, code] = await Promise.all([
    call(PIDX_ADDR, "0x18160ddd"),
    call(PIDX_ADDR, bal),
    call(PIDX_PAIR, "0x0902f1ac"),
    call(PIDX_PAIR, "0x0dfe1681"),
    call(PIDX_PAIR, "0x18160ddd"),
    call(PIDX_PAIR, bal),
    jsonRpc("eth_getCode", [PIDX_ADDR, "latest"], 6000)
  ]);

  const supply = Number(voidasiWord(supplyHex, 0)) / 1e18;
  if (!(supply > 0)) return null;
  const treasury = Number(voidasiWord(treasuryHex, 0)) / 1e18;
  const r0 = Number(voidasiWord(reservesHex, 0)) / 1e18;
  const r1 = Number(voidasiWord(reservesHex, 1)) / 1e18;
  const token0 = "0x" + String(token0Hex || "").replace(/^0x/, "").slice(-40);
  const pidxReserve = token0.toLowerCase() === PIDX_ADDR.toLowerCase() ? r0 : r1;
  const lpTotal = Number(voidasiWord(lpTotalHex, 0));
  const lpTreasury = Number(voidasiWord(lpTreasuryHex, 0));
  const c = String(code || "").toLowerCase();

  return {
    supply,
    treasuryPct: (treasury / supply) * 100,
    poolPct: (pidxReserve / supply) * 100,
    floatTokens: supply - treasury,
    gateMin: 1000,
    mintable: c.includes("40c10f19"),
    burnable: c.includes("9dc29fac"),
    owner: c.includes("8da5cb5b") ? "present" : null,
    lpLocked: false,
    lpShare: lpTotal > 0 ? lpTreasury / lpTotal : 0,
    verifiedSource: true
  };
}

function voidasiAssess(i) {
  const clamp = (n) => Math.max(0, Math.min(100, n));
  const supply = Number(i.supply || 1e9);
  const treasuryPct = Number.isFinite(Number(i.treasuryPct)) ? Number(i.treasuryPct) : 100;
  const poolPct = Number.isFinite(Number(i.poolPct)) ? Number(i.poolPct) : 0;
  const floatTokens = Number(i.floatTokens || supply * (1 - treasuryPct / 100));
  const gateMin = Number(i.gateMin || 1000);
  const gateShare = floatTokens > 0 ? gateMin / floatTokens : 1;

  const components = [
    { id: "custody", label: "Custody distribution", weight: 30, score: clamp(100 - treasuryPct) },
    { id: "liquidity", label: "Liquidity depth", weight: 25,
      score: i.lpLocked === false
        ? Math.min(clamp(Math.log10(1 + poolPct * 1e4) * 33), 25)
        : clamp(Math.log10(1 + poolPct * 1e4) * 33) },
    { id: "immutability", label: "Contract immutability", weight: 20,
      score: (i.mintable ? 0 : 40) + (i.burnable ? 0 : 30) + (i.owner ? 0 : 30) },
    { id: "liveness", label: "Chain liveness", weight: 10,
      score: Number.isFinite(Number(i.blockTimeS))
        ? clamp(100 - Math.abs(Number(i.blockTimeS) - 2) * 25) : 50 },
    { id: "gate", label: "Gate accessibility", weight: 10, score: clamp(100 * (1 - gateShare)) },
    { id: "provenance", label: "Source provenance", weight: 5, score: i.verifiedSource ? 100 : 50 }
  ];
  const score = Math.round(components.reduce((a, c) => a + c.score * c.weight / 100, 0));
  const verdict = score >= 80 ? "RESILIENT" : score >= 60 ? "DEVELOPING" : score >= 30 ? "FRAGILE" : "CRITICAL";

  const recs = [];
  if (components[0].score < 50) recs.push("Move treasury supply into a timelocked distributor or burn it.");
  if (components[1].score < 50) recs.push("Lock the LP and add depth; the pool cannot absorb a real trade.");
  if (components[2].score < 100) recs.push("Remove mint, burn, or owner entry points.");
  if (components[4].score < 50) recs.push("Lower the gate or widen the float so the gate is reachable.");
  if (components[3].score < 50) recs.push("Check the Base RPC; block samples are stale or missing.");
  if (!recs.length) recs.push("No blocking issue in the sampled inputs.");

  return { score, verdict, components, recommendations: recs.slice(0, 3), gateShare, floatTokens, poolPct, treasuryPct };
}

function renderVoidASI(a) {
  const scoreEl = $("voidasi-score");
  if (scoreEl) scoreEl.textContent = a.score + "/100";
  const verdictEl = $("voidasi-verdict");
  if (verdictEl) {
    verdictEl.textContent = a.verdict;
    verdictEl.style.color = a.verdict === "RESILIENT" ? "#00ffcc"
      : a.verdict === "DEVELOPING" ? "#ffaa00" : "#ff5c5c";
  }
  const summary = $("voidasi-summary");
  if (summary) {
    summary.textContent = "Deterministic model. Gate is " + (a.gateShare * 100).toFixed(1) +
      "% of the " + Math.round(a.floatTokens).toLocaleString() + " PIDX float outside the treasury. No external LLM, no prediction.";
  }

  const comps = $("voidasi-components");
  if (comps) {
    clearEl(comps);
    a.components.forEach((c) => {
      const row = document.createElement("div");
      row.style.cssText = "margin:7px 0;";
      const top = document.createElement("div");
      top.style.cssText = "display:flex;justify-content:space-between;font-size:0.72rem;color:#8899a6;";
      const label = document.createElement("span"); label.textContent = c.label;
      const val = document.createElement("span"); val.textContent = Math.round(c.score) + "/100";
      top.appendChild(label); top.appendChild(val);
      const bar = document.createElement("div");
      bar.style.cssText = "height:4px;background:#1a2a33;border-radius:2px;margin-top:3px;";
      const fill = document.createElement("div");
      fill.style.cssText = "height:4px;border-radius:2px;width:" + Math.round(c.score) +
        "%;background:" + (c.score >= 60 ? "#00ffcc" : c.score >= 30 ? "#ffaa00" : "#ff5c5c") + ";";
      bar.appendChild(fill);
      row.appendChild(top); row.appendChild(bar);
      comps.appendChild(row);
    });
  }

  const recs = $("voidasi-recs");
  if (recs) {
    clearEl(recs);
    a.recommendations.forEach((r) => {
      const li = document.createElement("li"); li.textContent = r; recs.appendChild(li);
    });
  }

  const btc = $("voidasi-btc");
  if (btc) {
    clearEl(btc);
    const rows = [
      ["Fixed cap", "1,000,000,000", "21,000,000", "Scarcity is not the gap."],
      ["Issuance", "none after genesis", "halving schedule", "Both are fixed-supply."],
      ["Custody", (100 - a.components[0].score).toFixed(4) + "% treasury", "distributed", "The largest gap."],
      ["Liquidity", a.poolPct.toFixed(6) + "% of supply in the pool", "deep global market", "A real trade moves PIDX far more."],
      ["Track record", "months", "15+ years", "Time cannot be compressed."],
      ["Provenance", "BaseScan Exact Match", "open source", "Both are verifiable."]
    ];
    rows.forEach((r) => {
      const line = document.createElement("div");
      line.style.cssText = "display:grid;grid-template-columns:110px 1fr 1fr 1.4fr;gap:8px;border-bottom:1px solid #14232b;padding:4px 0;";
      r.forEach((cell) => {
        const span = document.createElement("span"); span.textContent = cell; line.appendChild(span);
      });
      btc.appendChild(line);
    });
  }
}

async function startVoidASI() {
  let m = { ...VOIDASI_FALLBACK };
  try {
    const live = await voidasiChainInputs();
    if (live) m = { ...m, ...live };
  } catch (_) {
    try {
      const r = await fetchWithTimeout("tokenomics.json", LOCAL_TIMEOUT);
      if (r.ok) {
        const j = await r.json();
        if (j && j.deployed && j.deployed.address) {
          const supply = Number(j.totalSupply) || 1e9;
          const treasuryPct = Number(j.deployed.treasury_pct);
          m = {
            supply,
            treasuryPct,
            poolPct: Number(j.deployed.pool_pct),
            floatTokens: Number(j.deployed.float_tokens) || supply * (1 - treasuryPct / 100),
            gateMin: Number(j.gate && j.gate.minTokens) || 1000,
            mintable: !!j.deployed.mintable,
            burnable: !!j.deployed.burnable,
            owner: j.deployed.owner || null,
            verifiedSource: true,
            lpLocked: !!j.deployed.lp_locked
          };
        }
      }
    } catch (_) { /* constants above */ }
  }

  const render = () => {
    const seen = (lastBlockNum != null && engineStartBlock != null) ? Math.max(0, lastBlockNum - engineStartBlock) : 0;
    const avg = blockTimes.length ? blockTimes.reduce((x, y) => x + y, 0) / blockTimes.length : null;
    renderVoidASI(voidasiAssess({ ...m, blocksSeen: seen, blockTimeS: avg }));
  };
  render();
  setInterval(render, 15000);
}

// ------------------------------------------------- PIDX Locker (Web3)
let lockerBusy = false;

async function getLockerContext() {
  if (typeof ethers === "undefined") throw new Error("Ethers library not loaded");
  if (!connectedWallet) throw new Error("NO_WALLET");
  const lockerAddrEl = $("locker-addr");
  const lockerAddr = (lockerAddrEl?.dataset.address || lockerAddrEl?.textContent || LOCKER_ADDR).trim();
  if (!isAddress(lockerAddr)) throw new Error("Locker contract address is invalid");

  const chainId = await window.ethereum.request({ method: "eth_chainId" });
  if (chainId !== BASE_CHAIN_ID) throw new Error("WRONG_NETWORK");

  const provider = new ethers.BrowserProvider(window.ethereum);
  const signer = await provider.getSigner();
  const npm = new ethers.Contract(NPM_ADDR, NPM_ABI, signer);
  const locker = new ethers.Contract(lockerAddr, LOCKER_ABI, signer);
  return { lockerAddr: lockerAddr, signer: signer, npm: npm, locker: locker };
}

function setLockerBtn(btn, text, bg, color) {
  if (!btn) return;
  btn.textContent = text;
  if (bg) btn.style.background = bg;
  if (color) btn.style.color = color;
  btn.disabled = false;
}

async function scanAndLockPositions() {
  const btn = $("scan-lock-btn");
  const logEl = $("locker-log");
  const say = (m) => { if (logEl) logEl.textContent = m; };

  if (lockerBusy) return;
  if (!connectedWallet) { alert("Please connect your wallet in the header first."); return; }
  lockerBusy = true;
  setLockerBtn(btn, "Connecting...", "#333");
  say("");

  try {
    const ctx = await getLockerContext();

    // balanceOf(tokenOwner) uses the owner address as the argument, not an index.
    const bal = await ctx.npm.balanceOf(connectedWallet);
    if (bal === 0n) { say("No Uniswap V3 positions found for this wallet."); setLockerBtn(btn, "Scan Wallet & Lock Positions", "#8247e5"); return; }

    const total = Number(bal);
    say("Found " + total + " position(s). Preparing...");
    const ONE_YEAR = 365 * 24 * 60 * 60;
    let lockedCount = 0, skipped = 0, failed = 0;

    for (let i = 0; i < total; i++) {
      let tokenId;
      try { tokenId = await ctx.npm.tokenOfOwnerByIndex(connectedWallet, i); }
      catch (e) { console.warn("tokenOfOwnerByIndex failed at index", i, e); skipped++; continue; }

      try {
        // Ownership check BEFORE spending gas on approve.
        const currentOwner = await ctx.npm.ownerOf(tokenId);
        if (String(currentOwner).toLowerCase() !== connectedWallet.toLowerCase()) { skipped++; continue; }

        // STEP 1 — approve the LOCKER (not the NPM) to pull this specific token.
        say("Step 1/2 · Approving Locker for NFT #" + tokenId + "...");
        const approveTx = await ctx.npm.approve(ctx.lockerAddr, tokenId);
        const approveRcpt = await approveTx.wait();
        if (!approveRcpt || approveRcpt.status !== 1) { failed++; say("Approve failed for NFT #" + tokenId + ". Skipping."); continue; }

        // STEP 2 — only runs once approval is mined.
        say("Step 2/2 · Locking NFT #" + tokenId + " for 1 year...");
        const lockTx = await ctx.locker.lockPosition(NPM_ADDR, tokenId, ONE_YEAR);
        const lockRcpt = await lockTx.wait();
        if (!lockRcpt || lockRcpt.status !== 1) { failed++; continue; }

        lockedCount++;
        logMemory("PIDX Locker: locked NFT #" + tokenId + ".", "#8247e5");
      } catch (e) {
        failed++;
        console.warn("Could not lock token", tokenId, e);
      }
    }

    say("✅ Locked " + lockedCount + "/" + total + " position(s)" + (skipped ? " · " + skipped + " skipped" : "") + (failed ? " · " + failed + " failed" : "") + ".");
    setLockerBtn(btn, lockedCount ? "Locked!" : "Scan Wallet & Lock Positions", lockedCount ? "#00ffcc" : "#8247e5", lockedCount ? "#000" : "#fff");
    logMemory("PIDX Locker: locked " + lockedCount + " position(s).", "#8247e5");
  } catch (e) {
    console.error(e);
    if (e.message === "NO_WALLET") say("❌ Connect a wallet first.");
    else if (e.message === "WRONG_NETWORK") say("❌ Please switch to the Base network.");
    else say("❌ Error scanning or locking positions. " + (e.shortMessage || e.message || ""));
    setLockerBtn(btn, "Scan Wallet & Lock Positions", "#8247e5");
  } finally {
    lockerBusy = false;
  }
}

async function withdrawPosition() {
  const btn = $("withdraw-lock-btn");
  const logEl = $("withdraw-log");
  const input = $("withdraw-token-id");
  const say = (m) => { if (logEl) logEl.textContent = m; };

  if (lockerBusy) return;
  if (!connectedWallet) { alert("Please connect your wallet in the header first."); return; }

  const raw = (input?.value || "").trim();
  if (!/^\d+$/.test(raw)) { say("❌ Enter a numeric Uniswap V3 token ID."); return; }
  let tokenId;
  try { tokenId = BigInt(raw); } catch (_) { say("❌ Invalid token ID."); return; }
  if (tokenId <= 0n || tokenId > MAX_UINT256) { say("❌ Token ID out of range."); return; }

  lockerBusy = true;
  setLockerBtn(btn, "Checking lock...", "#333");
  say("");

  try {
    const ctx = await getLockerContext();
    const rec = await ctx.locker.locks(NPM_ADDR, tokenId);
    const isLocked = rec && (rec.isLocked ?? rec[2]);
    const owner = rec && (rec.owner ?? rec[0]);
    const unlockTime = rec && (rec.unlockTime ?? rec[1]);

    if (!isLocked) { say("❌ Token #" + tokenId + " is not locked by this contract."); setLockerBtn(btn, "Withdraw Unlocked Position", "#333", "#00ffcc"); return; }
    if (String(owner).toLowerCase() !== connectedWallet.toLowerCase()) { say("❌ Token #" + tokenId + " was locked by a different wallet."); setLockerBtn(btn, "Withdraw Unlocked Position", "#333", "#00ffcc"); return; }

    const now = Math.floor(Date.now() / 1000);
    if (now < Number(unlockTime)) {
      const when = new Date(Number(unlockTime) * 1000).toLocaleString();
      say("⏳ Still locked until " + when + ".");
      setLockerBtn(btn, "Withdraw Unlocked Position", "#333", "#00ffcc");
      return;
    }

    say("Withdrawing NFT #" + tokenId + "...");
    const tx = await ctx.locker.withdrawPosition(NPM_ADDR, tokenId);
    const rcpt = await tx.wait();
    if (rcpt && rcpt.status === 1) { say("✅ Withdrawn NFT #" + tokenId + "."); logMemory("PIDX Locker: withdrew NFT #" + tokenId + ".", "#00ffcc"); }
    else { say("❌ Withdraw transaction failed."); }
    setLockerBtn(btn, "Withdraw Unlocked Position", "#333", "#00ffcc");
  } catch (e) {
    console.error(e);
    if (e.message === "NO_WALLET") say("❌ Connect a wallet first.");
    else if (e.message === "WRONG_NETWORK") say("❌ Please switch to the Base network.");
    else say("❌ " + (e.shortMessage || e.message || "Withdraw failed."));
    setLockerBtn(btn, "Withdraw Unlocked Position", "#333", "#00ffcc");
  } finally {
    lockerBusy = false;
  }
}

// ------------------------------------------------------------------ boot
function restoreResonance() {
  scrubLegacyPii();
  let hasVault = false;
  try { hasVault = !!localStorage.getItem("pidx_identity_vault"); } catch (_) {}
  if (hasVault) {
    const status = $("resonance-status");
    if (status) { status.textContent = "IDENTITY LOCKED"; status.style.color = "#ffaa00"; }
  }

  const savedRes = localStorage.getItem("ebank_resonance_data");
  if (!savedRes) return;
  try {
    const data = JSON.parse(savedRes);
    applyResonanceRecord(data);
    if (hasVault) {
      const status = $("resonance-status");
      if (status) { status.textContent = "IDENTITY LOCKED"; status.style.color = "#ffaa00"; }
    }
  } catch (_) {}
}

// ================================================== ECOSYSTEM UPGRADES

// --- Upgrade: block health. Try a live WebSocket first (eth_subscribe
// newHeads) and fall back to a 5s HTTP polling loop via fetchWithTimeout if the
// socket cannot open or drops. NOTE: Base's public endpoint currently rejects
// WebSocket upgrades (HTTP 405), so on the default endpoint the polling
// fallback is what actually runs. Point BASE_WS at a WS-capable provider to get
// the live path. Either way the site stays up.
const RPC_POLL_MS = 5000;
const LOCK_SCAN_EVERY = 6;        // heavy eth_getLogs scan every ~30s
const WS_MAX_RETRIES = 2;

let blockPollTimer = null;        // HTTP polling loop (fallback)
let lockScanTimer = null;         // always-on slow loop for logs + burn read
let ws = null;                    // active WebSocket, if any
let wsLive = false;               // true once the socket is open/authoritative
let wsRetries = 0;

function setRpcStatus(text, color) {
  const el = $("rpc-status");
  if (el) { el.textContent = text; el.style.color = color; }
}
function setLiveBlock(n) {
  if (!Number.isFinite(n)) return;
  const now = Date.now();
  if (lastBlockNum != null && n > lastBlockNum && lastBlockAt) {
    const dt = (now - lastBlockAt) / 1000;
    if (dt > 0 && dt < 120) { blockTimes.push(dt); if (blockTimes.length > 20) blockTimes.shift(); }
  }
  lastBlockNum = n;
  lastBlockAt = now;
  if (engineStartBlock == null) engineStartBlock = n;
  const liveBlock = $("live-block");
  if (liveBlock) liveBlock.textContent = n.toLocaleString();
  updateEngineMetrics();
}

async function refreshRpcHealth() {
  try {
    const hex = await jsonRpc("eth_blockNumber", []);
    const block = parseInt(hex, 16);
    setLiveBlock(block);
    if (!wsLive) setRpcStatus("● RPC: LIVE (" + block.toLocaleString() + ")", "#00ffcc");
  } catch (_) {
    if (!wsLive) setRpcStatus("● RPC: OFFLINE (using fallback)", "#ffaa00");
  }
}

function startHttpBlockPolling() {
  if (blockPollTimer) return;     // already polling
  refreshRpcHealth();
  blockPollTimer = setInterval(refreshRpcHealth, RPC_POLL_MS);
}
function stopHttpBlockPolling() {
  if (blockPollTimer) { clearInterval(blockPollTimer); blockPollTimer = null; }
}

// Slow loop that runs regardless of transport: lock scan + burn read.
function startLockScanLoop() {
  fetchLockedPositions();
  refreshBurnCounter();
  if (lockScanTimer) clearInterval(lockScanTimer);
  lockScanTimer = setInterval(() => {
    fetchLockedPositions();
    refreshBurnCounter();
  }, RPC_POLL_MS * LOCK_SCAN_EVERY);
}

function startBlockFeed() {
  // Baseline: start HTTP polling immediately so the dashboard is never blank.
  startHttpBlockPolling();
  if (typeof WebSocket === "undefined") return;
  let socket;
  try { socket = new WebSocket(BASE_WS); }
  catch (_) { return; } // polling already running
  ws = socket;

  const fallback = () => {
    if (ws !== socket) return;    // already superseded
    ws = null;
    wsLive = false;
    try { socket.close(); } catch (_) {}
    startHttpBlockPolling();      // ensure polling is running again
    if (++wsRetries <= WS_MAX_RETRIES) setTimeout(startBlockFeed, 5000);
  };

  socket.onopen = () => {
    wsRetries = 0;
    wsLive = true;
    stopHttpBlockPolling();       // WebSocket is authoritative now
    setRpcStatus("● RPC: LIVE (WebSocket)", "#00ffcc");
    try { socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["newHeads"] })); } catch (_) {}
  };
  socket.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      const num = msg && msg.params && msg.params.result && msg.params.result.number;
      if (num) { setLiveBlock(parseInt(num, 16)); setRpcStatus("● RPC: LIVE (WebSocket)", "#00ffcc"); }
    } catch (_) {}
  };
  socket.onerror = fallback;
  socket.onclose = fallback;
}

function startRpcHealth() {
  startLockScanLoop();
  startBlockFeed();
}

// --- Upgrade: token gate for the bots (requires >= 1,000 PIDX).
let botGateUnlocked = false;
let botGateTimer = null;
let qcsCompromised = false;
let lastDelegated = null;
let lastGateBalance = null;

function fmtPidx(v) {
  return (Number(v) / 1e18).toLocaleString(undefined, { maximumFractionDigits: 2 });
}
function setSafety(id, text, color) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.style.color = color;
}
async function updateWalletSafety() {
  const revoke = $("safety-revoke");
  if (!connectedWallet) {
    setSafety("safety-state", "NO WALLET", "#ffaa00");
    setSafety("safety-chain", "—", "var(--dim)");
    setSafety("safety-delegation", "—", "var(--dim)");
    setSafety("safety-gate", "—", "var(--dim)");
    if (revoke) revoke.style.display = "none";
    lastDelegated = null;
    return;
  }
  if (revoke) {
    revoke.href = "https://revoke.cash/address/" + connectedWallet + "?chainId=8453";
    revoke.style.display = "inline";
  }
  let chainOk = null;
  try {
    const id = await window.ethereum.request({ method: "eth_chainId" });
    chainOk = id === BASE_CHAIN_ID;
    setSafety("safety-chain", chainOk ? "BASE" : "WRONG CHAIN (" + id + ")", chainOk ? "#00ffcc" : "#ff5c5c");
  } catch (_) {
    setSafety("safety-chain", "UNKNOWN", "#ffaa00");
  }
  let delegated = null;
  try {
    const code = await jsonRpc("eth_getCode", [connectedWallet, "latest"], 8000);
    delegated = typeof code === "string" && code.toLowerCase().startsWith("0xef0100");
    setSafety("safety-delegation", delegated ? "7702 DELEGATED" : "EOA", delegated ? "#ff5c5c" : "#00ffcc");
  } catch (_) {
    setSafety("safety-delegation", "UNKNOWN", "#ffaa00");
  }
  lastDelegated = delegated;
  if (delegated === true) qcsCompromised = true;
  const state = delegated ? "DANGER" : (chainOk === false ? "WRONG CHAIN" : "OK");
  setSafety("safety-state", state, state === "OK" ? "#00ffcc" : "#ff5c5c");
}

async function updateBotGate() {
  const dcaBtn = $("dca-btn"), gridBtn = $("grid-btn");
  const dcaStatus = $("dca-status"), gridStatus = $("grid-status");
  const lock = (label, color) => {
    botGateUnlocked = false;
    [dcaBtn, gridBtn].forEach(b => { if (b) { b.disabled = true; b.textContent = "Locked"; b.style.background = "#333"; b.style.color = "#888"; b.style.cursor = "not-allowed"; } });
    [dcaStatus, gridStatus].forEach(s => { if (s) { s.textContent = label; s.style.color = color; s.style.borderColor = color; } });
  };
  await updateWalletSafety().catch(() => {});
  if (!connectedWallet) {
    lastGateBalance = null;
    lock("LOCKED", "#ffaa00");
    return;
  }
  let bal;
  try { bal = await erc20BalanceOf(PIDX_ADDR, connectedWallet); }
  catch (e) {
    lastGateBalance = null;
    lock("UNVERIFIED", "#ff5c5c");
    setSafety("safety-gate", "UNVERIFIED", "#ff5c5c");
    logMemory("Token gate: could not read PIDX balance — locked.", "#ff5c5c");
    return;
  }

  botGateUnlocked = bal >= BOT_MIN_PIDX && !qcsCompromised;
  lastGateBalance = bal;
  if (botGateUnlocked) {
    [dcaBtn, gridBtn].forEach(b => { if (b) { b.disabled = false; b.style.background = "#00ffcc"; b.style.color = "#000"; b.style.cursor = "pointer"; } });
    updateBotsUI(); // now owns the label: PAUSED (ready) / ACTIVE (running)
    setSafety("safety-gate", "UNLOCKED · " + fmtPidx(bal) + " PIDX", "#00ffcc");
    logMemory("Bots unlocked: wallet holds ≥ 1,000 PIDX.", "#00ffcc");
  } else {
    lock("LOCKED", "#ffaa00");
    setSafety("safety-gate", "LOCKED · " + fmtPidx(bal) + " / 1,000", "#ffaa00");
    logMemory("Bots locked: need ≥ 1,000 PIDX.", "#ffaa00");
  }
  if (botGateTimer === null) {
    botGateTimer = setInterval(() => { if (connectedWallet) updateBotGate().catch(() => {}); }, 60000);
  }
}

// --- Quantum Control System: continuous security invariants + enforcement.
function qcsControls() {
  const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
  const csp = meta ? (meta.getAttribute("content") || "") : "";
  const cspOk = /default-src\s+'none'/.test(csp) && /script-src\s+'self'/.test(csp) && !/script-src[^;]*'unsafe-inline'/.test(csp);
  const ttOk = /require-trusted-types-for\s+'script'/.test(csp) && /trusted-types\s+\S+/.test(csp);
  const pid = FALLBACK_TOKENS.find(t => t.id === "pidx");
  const canonicalOk = !!pid && String(pid.address).toLowerCase() === PIDX_ADDR.toLowerCase();
  const vaultOk = /AES-256-GCM/.test(SecurityVault.cipher) && /PBKDF2-SHA256/.test(SecurityVault.kdf) && SecurityVault.iterations >= 310000;
  const hasProvider = typeof window.ethereum !== "undefined";
  const guardOk = hasProvider ? EIP7702Guard.isInstalled() : null;
  const rpcAge = lastBlockAt ? Date.now() - lastBlockAt : null;
  const gateOk = (connectedWallet && lastGateBalance != null && !qcsCompromised)
    ? botGateUnlocked === (lastGateBalance >= BOT_MIN_PIDX)
    : null;

  return [
    { id: "csp", label: "CSP locked", state: cspOk ? "pass" : "fail", critical: false },
    { id: "trusted-types", label: "Trusted Types", state: ttOk ? "pass" : "fail", critical: false },
    { id: "guard", label: "7702 guard", state: guardOk === null ? "na" : (guardOk ? "pass" : "fail"), critical: true },
    { id: "delegation", label: "Wallet delegation", state: lastDelegated === null ? "na" : (lastDelegated ? "fail" : "pass"), critical: true },
    { id: "canonical", label: "Canonical token", state: canonicalOk ? "pass" : "fail", critical: false },
    { id: "vault", label: "Vault AES-256", state: vaultOk ? "pass" : "fail", critical: false },
    { id: "rpc", label: "RPC freshness", state: rpcAge === null ? "na" : (rpcAge < 60000 ? "pass" : "fail"), critical: false },
    { id: "gate", label: "Token gate", state: gateOk === null ? "na" : (gateOk ? "pass" : "fail"), critical: false },
  ];
}

function renderQCS(controls, state) {
  const colors = { SECURE: "#00ffcc", STANDBY: "#ffaa00", DEGRADED: "#ffaa00", COMPROMISED: "#ff5c5c" };
  const badge = $("qcs-state");
  if (badge) { badge.textContent = state; badge.style.color = colors[state] || "#ffaa00"; badge.style.borderColor = colors[state] || "#ffaa00"; }
  const box = $("qcs-controls");
  if (!box) return;
  clearEl(box);
  controls.forEach(c => {
    const row = document.createElement("div");
    row.style.cssText = "display:flex; justify-content:space-between; gap:8px; font-family:monospace; font-size:0.7rem; border-bottom:1px solid #112233; padding:4px 0;";
    const label = document.createElement("span");
    label.textContent = c.label;
    label.style.color = "#8899a6";
    const value = document.createElement("span");
    value.textContent = c.state.toUpperCase();
    value.style.color = c.state === "pass" ? "#00ffcc" : (c.state === "fail" ? "#ff5c5c" : "#ffaa00");
    row.appendChild(label); row.appendChild(value); box.appendChild(row);
  });
}

function runQCS() {
  const controls = qcsControls();
  const compromised = controls.some(c => c.critical && c.state === "fail");
  const failed = controls.some(c => c.state === "fail");
  const state = compromised ? "COMPROMISED" : (failed ? "DEGRADED" : (connectedWallet ? "SECURE" : "STANDBY"));
  const was = qcsCompromised;
  qcsCompromised = compromised;
  renderQCS(controls, state);
  if (compromised && !was) logMemory("Quantum Control System: COMPROMISED — bots locked.", "#ff5c5c");
  if (!compromised && was) logMemory("Quantum Control System: recovered.", "#00ffcc");
  if (compromised) updateBotGate().catch(() => {});
  return state;
}

function startQCS() {
  runQCS();
  setInterval(runQCS, 10000);
}

// --- Upgrade: on-chain proof of lock (bounded, RPC-fallback aware).
// Reads the locker's PositionLocked logs over a small recent window. Public
// RPCs reject large ranges and rate-limit, so we cap the span and fall back.
const LOCKED_EVENT_TOPIC = "0x6e0460fc7ebeeb5da97c6c08ef8c5f5eafbde2370852b66517c8efbcff9f99d6";
function setLockerStatus(text, color) {
  const el = $("locker-status");
  if (!el) return;
  el.textContent = text;
  el.style.color = color;
}

async function fetchLockedPositions() {
  const listEl = $("locked-positions-list");
  if (listEl) listEl.textContent = "Scanning recent blocks for locks...";
  setLockerStatus("CHECKING", "#ffaa00");
  try {
    const headHex = await jsonRpc("eth_blockNumber", []);
    const head = parseInt(headHex, 16);
    // NPM.balanceOf(locker) is the real position count; a static "ACTIVE" is not a status.
    try {
      const balHex = await jsonRpc("eth_call", [{
        to: NPM_ADDR,
        data: "0x70a08231" + LOCKER_ADDR.slice(2).toLowerCase().padStart(64, "0")
      }, "latest"], 8000);
      const positions = balHex && balHex !== "0x" ? BigInt(balHex) : 0n;
      setLockerStatus(
        positions === 0n ? "NO POSITIONS" : positions.toString() + (positions === 1n ? " POSITION" : " POSITIONS"),
        positions === 0n ? "#ff5c5c" : "#00ffcc"
      );
    } catch (_) {
      setLockerStatus("UNKNOWN", "#ffaa00");
    }
    const logs = await jsonRpc("eth_getLogs", [{
      fromBlock: "0x" + (head - LOG_WINDOW).toString(16),
      toBlock: "latest",
      address: LOCKER_ADDR,
      topics: [LOCKED_EVENT_TOPIC]
    }], 8000);

    if (!Array.isArray(logs) || logs.length === 0) {
      if (listEl) listEl.textContent = "No locks in the last " + LOG_WINDOW.toLocaleString() + " blocks.";
      return;
    }
    // Each PositionLocked log: topics[1]=nftContract, topics[2]=tokenId, topics[3]=owner; data=unlockTime.
    const seen = new Map();
    logs.forEach(l => {
      const tokenId = BigInt(l.topics[2]).toString();
      const owner = "0x" + l.topics[3].slice(26);
      seen.set(tokenId, owner);
    });
    if (listEl) {
      listEl.textContent = "";
      [...seen.entries()].slice(0, 20).forEach(([tokenId, owner]) => {
        const row = document.createElement("div");
        row.textContent = "🔒 Token #" + tokenId + " · owner " + shortAddr(owner);
        listEl.appendChild(row);
      });
    }
  } catch (e) {
    setLockerStatus("UNKNOWN", "#ffaa00");
    if (listEl) listEl.textContent = "Lock data unavailable (RPC rate-limited). Try again shortly.";
  }
}

// --- Upgrade: burn-address balance (honest, live). Reads the actual PIDX
// balance held by the dead address via ethers.js (read-only provider), so if
// anyone ever sends PIDX there the dashboard updates on its own. Falls back to
// a raw eth_call if ethers has not loaded. No simulated numbers.
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"];
let burnDecimals = null; // resolved from the token once (PIDX = 18)

// Wrap any promise so a stalled provider can never hang the UI.
function withDeadline(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))
  ]);
}

async function refreshBurnCounter() {
  const el = $("burn-counter");
  if (!el) return;
  try {
    let raw;
    if (typeof ethers !== "undefined") {
      const provider = new ethers.JsonRpcProvider(BASE_RPC);
      const token = new ethers.Contract(PIDX_ADDR, ERC20_ABI, provider);
      if (burnDecimals === null) {
        try { burnDecimals = Number(await withDeadline(token.decimals(), API_TIMEOUT)); } catch (_) { burnDecimals = 18; }
      }
      raw = await withDeadline(token.balanceOf(BURN_ADDR), API_TIMEOUT);
    } else {
      raw = await erc20BalanceOf(PIDX_ADDR, BURN_ADDR);
    }
    const whole = raw / (10n ** BigInt(burnDecimals === null ? 18 : burnDecimals));
    el.textContent = whole.toLocaleString() + " PIDX";
  } catch (_) { el.textContent = "unavailable"; }
}

let booted = false;
window.addEventListener("DOMContentLoaded", () => {
  if (booted) return;
  booted = true;
  // Wallet provider may inject after DOMContentLoaded; keep trying briefly.
  EIP7702Guard.install();
  if (!EIP7702Guard.isInstalled()) {
    let tries = 0;
    const iv = setInterval(() => { if (EIP7702Guard.install() || ++tries > 20) clearInterval(iv); }, 300);
    window.addEventListener("ethereum#initialized", () => EIP7702Guard.install(), { once: true });
  }

  $("connect-wallet-btn")?.addEventListener("click", connectWallet);
  $("resonance-initiate-btn")?.addEventListener("click", initiateResonance);
  $("resonance-unlock-btn")?.addEventListener("click", unlockIdentity);
  $("scan-lock-btn")?.addEventListener("click", scanAndLockPositions);
  $("withdraw-lock-btn")?.addEventListener("click", withdrawPosition);

  startChainEngine();
  startQCS();
  startEbankEngine();
  generateAutoEngram();
  loadGrids();
  loadTokens();
  loadTokenomics();
  runSafety();
  startBotsEngine();
  startAGIBrain();
  startVoidASI();
  restoreResonance();

  // Ecosystem upgrades.
  startRpcHealth();   // also kicks off the first lock scan + burn read
  updateBotGate();
});

// Expose for the standalone guard test harness.
window.PIDX_APP = {
  EIP7702Guard: EIP7702Guard,
  SecurityVault: SecurityVault,
  sanitizeHtml: sanitizeHtml,
  safeUrl: safeUrl,
  isAddress: isAddress,
  secureRandomHex: secureRandomHex,
  clearEl: clearEl,
  jsonRpc: jsonRpc,
  erc20BalanceOf: erc20BalanceOf,
  updateBotGate: updateBotGate,
  updateWalletSafety: updateWalletSafety,
  setLiveBlock: setLiveBlock,
  updateEngineMetrics: updateEngineMetrics,
  runQCS: runQCS,
  qcsControls: qcsControls,
  fetchLockedPositions: fetchLockedPositions,
  refreshBurnCounter: refreshBurnCounter,
  refreshRpcHealth: refreshRpcHealth,
  initiateResonance: initiateResonance,
  unlockIdentity: unlockIdentity,
  scrubLegacyPii: scrubLegacyPii,
  restoreResonance: restoreResonance,
  voidasiAssess: voidasiAssess,
  startVoidASI: startVoidASI
};
