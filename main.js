// Justice Data Studio desktop app: main process. Holds the API key (encrypted with the OS keychain where available),
// talks to the Studio API and writes finished orders into the customer's chosen folder.
"use strict";
const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const extractZip = require("extract-zip");
const { JdsClient, DEFAULT_SITE, syncReady, readLedger } = require("./lib/client");

const SITE = process.env.JDS_SITE_URL || DEFAULT_SITE;
const CONFIG = () => path.join(app.getPath("userData"), "config.json");
let win = null;
let config = {};
let client = null;
let signIn = null;           // AbortController for a running sign-in
let syncing = false;

function loadConfig() {
  try { config = JSON.parse(fs.readFileSync(CONFIG(), "utf8")); } catch { config = {}; }
  config.outputDir ||= process.env.JDS_OUTPUT_DIR || path.join(app.getPath("documents"), "Justice Data Studio");
  client = new JdsClient({ site: SITE, key: readKey(), userAgent: `JDS-Desktop/${app.getVersion()} (${process.platform})` });
}
function saveConfig() { fs.mkdirSync(path.dirname(CONFIG()), { recursive: true }); fs.writeFileSync(CONFIG(), JSON.stringify(config, null, 2)); }

function readKey() {
  if (!config.key) return null;
  try {
    return config.key.enc === "os" ? safeStorage.decryptString(Buffer.from(config.key.data, "base64")) : config.key.data;
  } catch { return null; }
}
function storeKey(key) {
  if (!key) { delete config.key; }
  else if (safeStorage.isEncryptionAvailable()) config.key = { enc: "os", data: safeStorage.encryptString(key).toString("base64") };
  else config.key = { enc: "none", data: key };
  saveConfig();
}

const send = (ch, data) => win && !win.isDestroyed() && win.webContents.send(ch, data);
const wrap = (fn) => async (_e, ...a) => {
  try { return { ok: true, data: await fn(...a) }; }
  catch (e) {
    if (e.status === 401 && client.key) { client.key = null; storeKey(null); send("signed-out", {}); }
    return { ok: false, error: e.message, status: e.status ?? 0 };
  }
};

async function sync() {
  if (syncing || !client.key) return [];
  syncing = true;
  try {
    const orders = await client.orders();
    send("orders", { orders, ledger: await readLedger(config.outputDir) });
    const got = await syncReady(client, config.outputDir, {
      orders, extract: (zip, dir) => extractZip(zip, { dir }), onProgress: (p) => send("download-progress", p),
    });
    if (got.length) send("orders", { orders, ledger: await readLedger(config.outputDir), fetched: got });
    return got;
  } finally { syncing = false; }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 820, minWidth: 900, minHeight: 600, title: "Justice Data Studio", backgroundColor: "#F6F7FA",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
}

ipcMain.handle("state", wrap(async () => {
  const signedIn = !!client.key;
  let email = null;
  if (signedIn) email = (await client.me()).email;
  return { signedIn, email, site: SITE, outputDir: config.outputDir, version: app.getVersion() };
}));
ipcMain.handle("sign-in", wrap(async () => {
  signIn?.abort();
  signIn = new AbortController();
  const s = await client.startSignIn(`${os.hostname().replace(/\.local$/, "")} (${{ darwin: "Mac", win32: "Windows", linux: "Linux" }[process.platform] || process.platform})`);
  send("sign-in-code", { code: s.user_code, url: s.verification_url });
  shell.openExternal(s.verification_url).catch(() => {});
  const r = await client.waitForApproval(s, { signal: signIn.signal });
  storeKey(r.key);
  return { email: r.email };
}));
ipcMain.handle("sign-in-key", wrap(async (key) => {           // paste a key made on the website (fallback)
  const k = String(key || "").trim();
  if (!/^jds_[a-f0-9]{64}$/.test(k)) throw Object.assign(new Error("That doesn't look like a Justice Data Studio key."), { status: 400 });
  const prev = client.key;
  client.key = k;
  try { const me = await client.me(); storeKey(k); return { email: me.email }; }
  catch (e) { client.key = prev; throw e; }
}));
ipcMain.handle("cancel-sign-in", wrap(async () => { signIn?.abort(); }));
ipcMain.handle("sign-out", wrap(async () => { client.key = null; storeKey(null); }));
ipcMain.handle("options", wrap(() => client.options()));
ipcMain.handle("account", wrap(() => client.account()));
ipcMain.handle("quote", wrap((params) => client.quote(params)));
ipcMain.handle("create-order", wrap(async (params) => { const r = await client.createOrder(params); setTimeout(() => sync().catch(() => {}), 500); return r; }));
ipcMain.handle("sync", wrap(() => sync()));
ipcMain.handle("buy", wrap(async (id) => { const r = await client.buyCredits(id); shell.openExternal(r.checkout_url).catch(() => {}); return true; }));
ipcMain.handle("open-folder", wrap(async (dir) => {
  const target = dir && path.resolve(dir).startsWith(path.resolve(config.outputDir)) ? dir : config.outputDir;
  fs.mkdirSync(target, { recursive: true });
  return shell.openPath(target);
}));
ipcMain.handle("choose-folder", wrap(async () => {
  const r = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"], defaultPath: config.outputDir });
  if (!r.canceled && r.filePaths[0]) { config.outputDir = r.filePaths[0]; saveConfig(); }
  return config.outputDir;
}));
ipcMain.handle("pick-plan", wrap(async () => {
  const r = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "Coverage plan", extensions: ["csv"] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  const st = fs.statSync(r.filePaths[0]);
  if (st.size > 5_000_000) throw new Error("The coverage plan is larger than 5 MB.");
  return { name: path.basename(r.filePaths[0]), text: fs.readFileSync(r.filePaths[0], "utf8") };
}));
ipcMain.handle("open-web", wrap(async (p) => { if (/^\/studio\/[a-z0-9/?=&_.-]*$/i.test(p)) shell.openExternal(SITE + p).catch(() => {}); }));

app.setName("Justice Data Studio");
if (process.env.JDS_USER_DATA) app.setPath("userData", process.env.JDS_USER_DATA);   // tests
if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(() => {
  loadConfig();
  createWindow();
  setInterval(() => sync().catch(() => {}), 10_000);
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
