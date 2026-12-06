/* Justice Data Studio desktop: renderer. Talks to the main process only (window.jds). */
"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const n = (x) => Number(x || 0).toLocaleString("en-AU");
const STATUS = { awaiting_payment: "Awaiting payment", queued: "Queued", in_production: "In production", quality_checks: "Quality checks",
  ready: "Ready", delayed: "Delayed: being checked", failed: "Problem", refunded: "Refunded" };
const ACTIVE = new Set(["queued", "in_production", "quality_checks"]);

let OPT = null, ACCT = null, MODE = "pick", PLAN = null, LEDGER = {}, ORDERS = [], DL = {}, quoteSeq = 0, quoteTimer = null;

async function call(fn, ...a) {
  const r = await window.jds[fn](...a);
  if (!r.ok) { const e = new Error(r.error); e.status = r.status; throw e; }
  return r.data;
}
function money(v, cur) { try { return new Intl.NumberFormat("en-AU", { style: "currency", currency: cur.toUpperCase() }).format(v); } catch { return `${v} ${cur}`; } }

// ---------------------------------------------------------------- sign-in
function showSignIn(msg) {
  $("appView").hidden = true; $("who").hidden = true; $("signin").hidden = false;
  $("codeBox").hidden = true; $("signInBtn").disabled = false; $("signinErr").textContent = msg || "";
}
$("signInBtn").onclick = async () => {
  $("signinErr").textContent = ""; $("signInBtn").disabled = true;
  try { await call("signIn"); await start(); }
  catch (e) { showSignIn(e.status === 499 ? "" : e.message); }
};
$("cancelSignIn").onclick = () => call("cancelSignIn").catch(() => {});
window.jds.onSignInCode(({ code }) => { $("code").textContent = code; $("codeBox").hidden = false; });
window.jds.onSignedOut(() => showSignIn("You were signed out. The key for this computer was removed on the website."));
$("keyForm").onsubmit = async (e) => {
  e.preventDefault();
  try { await call("signInWithKey", $("keyInput").value); $("keyInput").value = ""; await start(); }
  catch (err) { $("signinErr").textContent = err.message; }
};
$("signOut").onclick = async () => { await call("signOut"); showSignIn(); };
document.querySelectorAll("[data-web]").forEach((b) => (b.onclick = () => call("openWeb", b.dataset.web)));

// ---------------------------------------------------------------- order form
function jurs() { return [...document.querySelectorAll("input[name=jur]:checked")].map((x) => x.value); }
function picked(name) { return [...document.querySelectorAll(`input[name=${name}]:checked`)].map((x) => x.value); }

function renderForm() {
  const live = OPT.countries.flatMap((c) => c.jurisdictions.filter((j) => j.live));
  $("jurs").innerHTML = live.map((j) => `<label class="chip"><input type="checkbox" name="jur" value="${esc(j.id)}" ${j.id === "nsw" ? "checked" : ""}>${esc(j.label)}</label>`).join("");
  $("voices").innerHTML = OPT.voices.map((v) => `<label class="chip"><input type="checkbox" name="vo" value="${esc(v.id)}" checked>${esc(v.label)}</label>`).join("");
  $("chars").innerHTML = OPT.characteristics.map((c) => `<label class="chip"><input type="checkbox" name="ch" value="${esc(c.id)}">${esc(c.label)}</label>`).join("");
  $("planCols").textContent = OPT.plan_columns.join(", ");
  $("jurs").onchange = renderAreas;
  renderAreas();
  document.querySelector("#appView").addEventListener("input", requote);
  document.querySelector("#appView").addEventListener("change", requote);
}

function renderAreas() {
  const js = jurs(), short = Object.fromEntries(OPT.countries.flatMap((c) => c.jurisdictions).map((j) => [j.id, j.short]));
  const prev = new Set(picked("mt"));
  const first = !$("areas").dataset.ready;
  $("areas").innerHTML = OPT.areas.map((a) => {
    const mts = a.matter_types.filter((m) => js.includes(m.jurisdiction));
    if (!mts.length) return "";
    return `<details class="area"><summary><input type="checkbox" data-all="${esc(a.id)}">${esc(a.label)}<span class="muted small" data-cnt="${esc(a.id)}"></span></summary>
      <div class="mts">${mts.map((m) => `<label><input type="checkbox" name="mt" data-area="${esc(a.id)}" value="${esc(m.id)}" ${first || prev.has(m.id) ? "checked" : ""}>
        <span>${esc(m.title)}${js.length > 1 ? `<span class="tag">${esc(short[m.jurisdiction] || m.jurisdiction)}</span>` : ""}</span></label>`).join("")}</div></details>`;
  }).join("") || `<p class="muted" style="padding:10px">Choose a jurisdiction.</p>`;
  $("areas").dataset.ready = "1";
  $("areas").querySelectorAll("[data-all]").forEach((b) => {
    b.onclick = (e) => e.stopPropagation();
    b.onchange = () => { $("areas").querySelectorAll(`input[data-area="${b.dataset.all}"]`).forEach((x) => (x.checked = b.checked)); areaCounts(); };
  });
  $("areas").querySelectorAll("input[name=mt]").forEach((x) => (x.onchange = areaCounts));
  areaCounts();
}
function areaCounts() {
  let total = 0;
  $("areas").querySelectorAll("[data-all]").forEach((b) => {
    const all = [...$("areas").querySelectorAll(`input[data-area="${b.dataset.all}"]`)], on = all.filter((x) => x.checked).length;
    total += on;
    b.checked = on === all.length; b.indeterminate = on > 0 && on < all.length;
    $("areas").querySelector(`[data-cnt="${b.dataset.all}"]`).textContent = `${on} of ${all.length}`;
  });
  $("mtCount").textContent = `${total} chosen`;
  requote();
}

function params() {
  const base = { name: $("name").value.trim(), seed: parseInt($("seed").value || "1", 10), include_answer_keys: $("keys").checked };
  if (MODE === "plan") return PLAN ? { ...base, plan_csv: PLAN.text, plan_name: PLAN.name } : null;
  const ch = picked("ch");
  return { ...base, count: parseInt($("count").value || "0", 10), jurisdictions: jurs(), matter_types: picked("mt"),
    voices: picked("vo"), characteristics: ch, edge_case_share: ch.length ? 0.3 : 0, hard_wording_share: 0.5 };
}

document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => {
  MODE = t.dataset.mode;
  document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x === t));
  $("pickMode").hidden = MODE !== "pick"; $("planMode").hidden = MODE !== "plan"; $("countWrap").hidden = MODE === "plan";
  requote();
}));
$("pickPlan").onclick = async () => {
  try { const p = await call("pickPlan"); if (p) { PLAN = p; $("planName").textContent = p.name; requote(); } }
  catch (e) { $("orderErr").textContent = e.message; }
};

function requote() {
  clearTimeout(quoteTimer);
  quoteTimer = setTimeout(async () => {
    const seq = ++quoteSeq, p = params();
    $("generate").disabled = true; $("buy").hidden = true;
    if (!p) { $("quote").textContent = "Choose a coverage plan CSV."; return; }
    try {
      const q = await call("quote", p);
      if (seq !== quoteSeq) return;
      $("orderErr").textContent = "";
      const need = q.credits_needed, have = ACCT?.credits ?? 0;
      $("quote").innerHTML = `<b>${n(q.order.count)} matters</b> · uses <b>${n(need)}</b> credits · you have ${n(have)}`;
      $("generate").disabled = need > have;
      if (need > have) showBuy(need - have);
    } catch (e) { if (seq === quoteSeq) { $("quote").textContent = ""; $("orderErr").textContent = e.message; } }
  }, 250);
}

function showBuy(short) {
  const packs = ACCT?.credit_packs || [];
  $("buy").hidden = false;
  $("buy").innerHTML = `<p class="muted small" style="margin-top:12px">You need ${n(short)} more credits (1 credit = 1 matter). Buy a pack; checkout opens in your browser and credits appear here in a few seconds.</p>
    <div class="offers">${packs.map((o) => `<div class="offer"><b>${esc(o.label)}</b><div class="muted small">${n(o.credits)} credits</div>
      <div style="margin:4px 0;font-weight:700">${esc(money(o.price, o.currency))}</div><button class="btn ghost small" data-pack="${esc(o.id)}">Buy</button></div>`).join("") ||
      `<button class="link" data-web="/studio/orders/">Buy credits on the website</button>`}</div>`;
  $("buy").querySelectorAll("[data-pack]").forEach((b) => (b.onclick = () => call("buy", b.dataset.pack).catch((e) => ($("orderErr").textContent = e.message))));
  $("buy").querySelectorAll("[data-web]").forEach((b) => (b.onclick = () => call("openWeb", b.dataset.web)));
}

$("generate").onclick = async () => {
  const p = params();
  $("generate").disabled = true; $("orderErr").textContent = "";
  try {
    const r = await call("createOrder", p);
    ACCT.credits = r.credits_left; $("credits").textContent = `${n(ACCT.credits)} credits`;
    ORDERS = [r.order, ...ORDERS.filter((o) => o.id !== r.order.id)]; renderOrders();
    requote();
  } catch (e) { $("orderErr").textContent = e.message; $("generate").disabled = false; }
};

// ---------------------------------------------------------------- orders
function orderCard(o) {
  const st = o.status, local = LEDGER[o.id], dl = DL[o.id];
  const pct = st === "ready" ? 100 : Math.max(3, Math.round(((o.progress && o.progress.fraction) || 0) * 100));
  const bar = ACTIVE.has(st) || (st === "ready" && !local)
    ? `<div class="barp"><i style="width:${st === "ready" && dl != null ? Math.round(dl * 100) : pct}%"></i></div>
       <div class="muted small">${st === "ready" ? (dl != null ? `Downloading… ${Math.round(dl * 100)}%` : "Downloading…")
         : o.progress && o.progress.matters_total ? `${n(o.progress.matters_done)} of ${n(o.progress.matters_total)} matters written` : "Usually ready within the hour. You can close the app; it picks up when you reopen it."}</div>` : "";
  return `<div class="order"><div class="top"><div><b>${esc(o.name)}</b><div class="muted small">${n(o.count)} matters · ${esc(new Date(o.created_at).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" }))}</div></div>
    <span class="state ${esc(st)}">${esc(local ? "Saved" : STATUS[st] || st)}</span></div>${bar}
    ${o.error_public ? `<p class="small" style="color:var(--bad)">${esc(o.error_public)}</p>` : ""}
    ${local ? `<p class="small" style="margin:8px 0 0">${n(o.cases_delivered)} matters, ${n(o.files_delivered)} files${o.partial ? " (a few left out after quality checks)" : ""} · <button class="link" data-open="${esc(local.folder)}">Open folder</button></p>` : ""}</div>`;
}
function renderOrders() {
  const list = ORDERS.filter((o) => o.status !== "awaiting_payment");
  $("orders").innerHTML = list.length ? list.map(orderCard).join("") : `<p class="muted">No data sets yet. Choose what you need on the left and press Generate.</p>`;
  $("orders").querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => call("openFolder", b.dataset.open)));
}
window.jds.onOrders(({ orders, ledger }) => { ORDERS = orders; LEDGER = ledger || {}; for (const id in LEDGER) delete DL[id]; renderOrders(); });
window.jds.onProgress(({ id, fraction }) => { DL[id] = fraction; renderOrders(); });
$("refresh").onclick = () => { call("sync").catch((e) => ($("orderErr").textContent = e.message)); refreshAccount(); };
$("openRoot").onclick = () => call("openFolder");
$("changeFolder").onclick = async () => { const d = await call("chooseFolder"); $("openRoot").textContent = d; call("sync").catch(() => {}); };

async function refreshAccount() {
  try { ACCT = await call("account"); $("credits").textContent = `${n(ACCT.credits)} credits`; requote(); } catch {}
}

// ---------------------------------------------------------------- start
async function start() {
  let s;
  try { s = await call("state"); } catch (e) { return showSignIn(e.status === 401 ? "" : e.message); }
  if (!s.signedIn) return showSignIn();
  $("signin").hidden = true; $("appView").hidden = false; $("who").hidden = false;
  $("email").textContent = s.email; $("openRoot").textContent = s.outputDir;
  try {
    [OPT, ACCT] = await Promise.all([call("options"), call("account")]);
    $("credits").textContent = `${n(ACCT.credits)} credits`;
    if (!$("jurs").children.length) renderForm(); else requote();
  } catch (e) { $("orderErr").textContent = e.message; }
  call("sync").catch((e) => ($("orderErr").textContent = e.message));
}
setInterval(() => { if (!$("appView").hidden && document.visibilityState === "visible") refreshAccount(); }, 30_000);
start();
