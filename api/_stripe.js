// .HOSPIRE PRO — Stripe sans SDK (fetch + form-urlencoded). Stripe Connect « Standard » :
// chaque institut a SON compte Stripe (son dashboard, ses virements) ; l'app agit dessus via l'en-tête Stripe-Account.
// Variables d'environnement : STRIPE_SECRET_KEY (clé de la plateforme .HOSPIRE, test ou live).
const KEY = () => (process.env.STRIPE_SECRET_KEY || "").trim();

function enc(obj, prefix, out) {
  out = out || [];
  Object.keys(obj || {}).forEach(function (k) {
    const v = obj[k]; if (v === undefined || v === null) return;
    const key = prefix ? prefix + "[" + k + "]" : k;
    if (Array.isArray(v)) v.forEach(function (x, i) { if (x !== null && typeof x === "object") enc(x, key + "[" + i + "]", out); else out.push(encodeURIComponent(key + "[" + i + "]") + "=" + encodeURIComponent(String(x))); });
    else if (typeof v === "object") enc(v, key, out);
    else out.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(v)));
  });
  return out;
}
// call("POST", "/v1/checkout/sessions", params, { account: "acct_…", idem: "…" })
async function call(method, path, params, opts) {
  opts = opts || {};
  const k = KEY(); if (!k) return { ok: false, status: 500, data: { error: { message: "STRIPE_SECRET_KEY manquante" } } };
  const h = { Authorization: "Bearer " + k, "Stripe-Version": "2024-06-20" };
  if (opts.account) h["Stripe-Account"] = opts.account;
  if (opts.idem) h["Idempotency-Key"] = opts.idem;
  let url = "https://api.stripe.com" + path, body;
  if (method === "GET") { const q = enc(params || {}).join("&"); if (q) url += (url.indexOf("?") >= 0 ? "&" : "?") + q; }
  else { h["Content-Type"] = "application/x-www-form-urlencoded"; body = enc(params || {}).join("&"); }
  const ctrl = new AbortController(); const to = setTimeout(function () { ctrl.abort(); }, 20000);
  try {
    const r = await fetch(url, { method: method, headers: h, body: body, signal: ctrl.signal });
    const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch (e) { d = { raw: t }; }
    return { ok: r.ok, status: r.status, data: d };
  } catch (e) { return { ok: false, status: 0, data: { error: { message: String(e && e.message || e) } } }; }
  finally { clearTimeout(to); }
}
function errMsg(r) { return (r && r.data && r.data.error && r.data.error.message) || ("Stripe " + (r && r.status)); }
function configured() { return !!KEY(); }
function live() { return /^sk_live_/.test(KEY()); }
// Montant « 139 CHF » / « dès 90 » / « Gratuit » → centimes (null si inconnu)
function cents(price) {
  const s = String(price == null ? "" : price).trim(); if (!s) return null;
  if (/gratuit|free|offert/i.test(s)) return 0;
  const m = s.replace(/'/g, "").match(/(\d+(?:[.,]\d{1,2})?)/); if (!m) return null;
  return Math.round(parseFloat(m[1].replace(",", ".")) * 100);
}
function chf(c) { return (c / 100).toLocaleString("fr-CH", { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 }) + " CHF"; }
module.exports = { call: call, errMsg: errMsg, configured: configured, live: live, cents: cents, chf: chf, enc: enc };
