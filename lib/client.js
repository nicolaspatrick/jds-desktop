// Justice Data Studio API client for the desktop app (and scripts). Plain Node, no Electron, so it is tested on its own.
// The app holds only the customer's API key. Generation runs on JDS servers; this client orders, waits and downloads.
"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const DEFAULT_SITE = "https://justicedatastudio.com";
const ACTIVE = new Set(["queued", "in_production", "quality_checks"]);
const STATUS = {
  awaiting_payment: "Awaiting payment", queued: "Queued", in_production: "In production", quality_checks: "Quality checks",
  ready: "Ready", delayed: "Delayed: being checked", failed: "Problem", refunded: "Refunded",
};

class ApiError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

class JdsClient {
  constructor({ site = DEFAULT_SITE, key = null, fetchImpl = globalThis.fetch, userAgent = "JDS-Desktop" } = {}) {
    this.site = String(site).replace(/\/$/, "");
    this.key = key;
    this.fetch = fetchImpl;
    this.userAgent = userAgent;
  }

  async request(p, { method, body, raw = false } = {}) {
    const headers = { "User-Agent": this.userAgent };
    if (this.key) headers.Authorization = `Bearer ${this.key}`;
    const init = { method: method || (body !== undefined ? "POST" : "GET"), headers };
    if (body !== undefined) { headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
    let r;
    try { r = await this.fetch(this.site + p, init); }
    catch (e) { throw new ApiError("Can't reach Justice Data Studio. Check your internet connection.", 0, null); }
    if (raw) {
      if (!r.ok) throw new ApiError(`Download failed (${r.status}).`, r.status, null);
      return r;
    }
    const text = await r.text();
    let j = {};
    try { j = text ? JSON.parse(text) : {}; } catch { j = {}; }
    if (!r.ok && r.status !== 202) throw new ApiError(j.error || `Something went wrong (${r.status}).`, r.status, j);
    return Object.assign(j, Array.isArray(j) ? {} : { _status: r.status });
  }

  // ---- desktop sign-in: the browser approves a short code, the app collects its key
  startSignIn(deviceName) { return this.request("/api/auth/device/start", { body: { device_name: deviceName } }); }

  /** Poll until the code is approved, declined or expired. Resolves with { key, email }. */
  async waitForApproval(start, { signal, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const deadline = Date.now() + start.expires_in * 1000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new ApiError("Sign-in cancelled.", 499, null);
      let r;
      try { r = await this.request("/api/auth/device/poll", { body: { device_code: start.device_code } }); }
      catch (e) { if (e.status === 0) { await sleep(start.interval * 1000); continue; } throw e; }
      if (r.status === "approved") { this.key = r.key; return { key: r.key, email: r.email }; }
      await sleep(start.interval * 1000);
    }
    throw new ApiError("The sign-in code expired. Try again.", 410, null);
  }

  me() { return this.request("/api/auth/me"); }
  account() { return this.request("/api/studio/account"); }
  async options() {
    const r = await this.fetch(this.site + "/studio/options.json", { headers: { "User-Agent": this.userAgent } });
    if (!r.ok) throw new ApiError("Couldn't load the matter catalogue.", r.status, null);
    return r.json();
  }
  quote(params) { return this.request("/api/studio/quote", { body: { params } }); }
  createOrder(params) { return this.request("/api/studio/orders", { body: { params, pay_with: "credits" } }); }
  buyCredits(id) { return this.request("/api/studio/credits", { body: { kind: "pack", id } }); }
  orders() { return this.request("/api/studio/orders"); }
  order(id) { return this.request(`/api/studio/orders/${encodeURIComponent(id)}`); }

  /** Download one zip part to `dest`, checking size and SHA-256 against what the site recorded. */
  async downloadPart(order, part, dest, onBytes) {
    const r = await this.request(`/api/studio/orders/${encodeURIComponent(order.id)}/download?part=${part.part}`, { raw: true });
    const hash = crypto.createHash("sha256");
    let n = 0;
    const tmp = dest + ".partial";
    const meter = async function* (src) { for await (const c of src) { hash.update(c); n += c.length; onBytes?.(n); yield c; } };
    await pipeline(Readable.fromWeb(r.body), meter, fs.createWriteStream(tmp));
    if ((part.bytes && n !== part.bytes) || (part.sha256 && hash.digest("hex") !== part.sha256)) {
      await fsp.rm(tmp, { force: true });
      throw new ApiError(`Part ${part.part} arrived damaged. It will be downloaded again.`, 0, null);
    }
    await fsp.rename(tmp, dest);
    return dest;
  }
}

// ---- local library: where finished orders are unpacked

const LEDGER = ".jds-downloads.json";
const safeName = (s) => String(s || "order").replace(/[^A-Za-z0-9 ._-]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 60) || "order";
const folderFor = (root, o) => path.join(root, `${safeName(o.name)} (${o.id})`);

async function readLedger(root) {
  try { return JSON.parse(await fsp.readFile(path.join(root, LEDGER), "utf8")); } catch { return {}; }
}
async function writeLedger(root, l) {
  await fsp.mkdir(root, { recursive: true });
  await fsp.writeFile(path.join(root, LEDGER), JSON.stringify(l, null, 2));
}

/**
 * Download and unpack every ready order that isn't in `root` yet. `extract(zipPath, dir)` unpacks a zip
 * (the app passes extract-zip). Returns the orders it fetched. Safe to call repeatedly.
 */
async function syncReady(client, root, { orders, extract, keepZips = false, onProgress } = {}) {
  const list = orders ?? (await client.orders());
  const ledger = await readLedger(root);
  const fetched = [];
  for (const o of list) {
    if (o.status !== "ready" || ledger[o.id]) continue;
    const dir = folderFor(root, o);
    await fsp.mkdir(dir, { recursive: true });
    const total = (o.parts || []).reduce((s, p) => s + (p.bytes || 0), 0);
    let before = 0;
    for (const p of o.parts || []) {
      const zip = path.join(dir, `part-${p.part}.zip`);
      await client.downloadPart(o, p, zip, (n) => onProgress?.({ id: o.id, fraction: total ? (before + n) / total : 0 }));
      before += p.bytes || 0;
      await extract(zip, dir);
      if (!keepZips) await fsp.rm(zip, { force: true });
    }
    ledger[o.id] = { folder: dir, at: new Date().toISOString(), matters: o.cases_delivered ?? null };
    await writeLedger(root, ledger);
    fetched.push({ id: o.id, folder: dir });
  }
  return fetched;
}

module.exports = { JdsClient, ApiError, DEFAULT_SITE, ACTIVE, STATUS, syncReady, readLedger, folderFor, safeName };
