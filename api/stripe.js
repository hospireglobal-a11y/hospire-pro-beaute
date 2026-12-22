// .HOSPIRE PRO — Paiements en ligne (beauté) via Stripe Connect « Standard ».
// GET  ?action=status&b=            → { enabled, live, pay:{mode,depositPct,noShowPct,hours,terms} }   (public, widget)
// POST {action:"quote", blogId, items:[noms], gift?}          → ce qui sera encaissé (public)
// POST {action:"checkout", blogId, booking:{…}, gift?, lang}  → bloque la place (30 min) + Stripe Checkout → { url } | { direct:true }
// GET  ?action=session&b=&s=        → après retour de Stripe : finalise si payé (idempotent) → récap
// POST webhook Stripe (Connect)     → événement re-lu chez Stripe (pas de secret de signature nécessaire) → finalise
// POST {action:"gift", blogId, amount, buyer, email, to, toEmail, message, lang} → Checkout carte cadeau
// GET  ?action=giftCheck&b=&code=   → solde d'une carte cadeau (public)
// Propriétaire (token = session Supabase) : connect, connectStatus, noshow, refund, giftList
const S = require("./_stripe.js");
const crypto = require("crypto");
const BASE_URL = (process.env.PUBLIC_BASE_URL || "https://pro-beaute.hospireclub.com").trim().replace(/\/+$/, "");

function json(res, code, obj) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  res.status(code).json(obj);
}
async function sb(URL_, KEY, path, opts) {
  opts = opts || {};
  const r = await fetch(URL_ + "/rest/v1/" + path, { method: opts.method || "GET", headers: Object.assign({ apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" }, opts.headers || {}), body: opts.body });
  const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch (e) { d = t; }
  return { ok: r.ok, status: r.status, data: d };
}
function nkey(s) { return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim(); }
function esc(s) { return String(s == null ? "" : s).replace(/[<>&"]/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]; }); }
// OAuth Connect : état signé (blog + horodatage, 1 h) avec la clé secrète ; échange code → acct_ chez connect.stripe.com
function oauthStateMake(blog) { const ts = Date.now(); const sig = crypto.createHmac("sha256", (process.env.STRIPE_SECRET_KEY || "")).update(blog + "|" + ts).digest("hex").slice(0, 32); return Buffer.from(blog + "|" + ts + "|" + sig).toString("base64url"); }
function oauthStateRead(state) {
  let s = ""; try { s = Buffer.from(String(state || ""), "base64url").toString("utf8"); } catch (e) { return null; }
  const p = s.split("|"); if (p.length !== 3 || !p[0] || !/^\d+$/.test(p[1])) return null;
  const sig = crypto.createHmac("sha256", (process.env.STRIPE_SECRET_KEY || "")).update(p[0] + "|" + p[1]).digest("hex").slice(0, 32);
  if (sig.length !== p[2].length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(p[2]))) return null;
  if (Date.now() - Number(p[1]) > 3600000) return null;
  return { blog: p[0] };
}
async function oauthToken(code) {
  try {
    const r = await fetch("https://connect.stripe.com/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: S.enc({ client_secret: (process.env.STRIPE_SECRET_KEY || "").trim(), grant_type: "authorization_code", code: code }).join("&") });
    const d = await r.json().catch(function () { return {}; });
    if (!r.ok || !d.stripe_user_id) return { ok: false, error: (d.error_description || d.error || ("Stripe " + r.status)) };
    return { ok: true, account: d.stripe_user_id };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}
function giftCode() { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let s = ""; const b = crypto.randomBytes(8); for (let i = 0; i < 8; i++) s += A[b[i] % A.length]; return s.slice(0, 4) + "-" + s.slice(4); }
// appel interne de api/book.js (même processus, jamais par HTTP)
async function bookCall(body, query) {
  const book = require("./book.js");
  const r = { code: 200, body: null, setHeader() {}, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, send(t) { this.body = t; return this; }, end() { return this; } };
  await book({ method: body ? "POST" : "GET", query: query || {}, body: body || {}, headers: {} }, r);
  return r;
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") return json(res, 200, {});
  const URL_ = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!URL_ || !KEY) return json(res, 500, { error: "Config Supabase manquante" });
  const q = req.query || {};
  let b = req.body; if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = {}; } } b = b || {};
  const action = String(q.action || b.action || (b.type && b.id ? "webhook" : "")).trim();

  // ---------- Webhook Stripe (Connect) : on ne fait confiance qu'à l'événement relu chez Stripe ----------
  if (action === "webhook") {
    const id = String(b.id || ""), acct = String(b.account || "");
    if (!/^evt_/.test(id) || !/^acct_/.test(acct)) return json(res, 200, { ignored: true });
    const ev = await S.call("GET", "/v1/events/" + encodeURIComponent(id), null, { account: acct });
    if (!ev.ok) return json(res, 200, { ignored: true });
    const E = ev.data, obj = (E.data && E.data.object) || {};
    if (E.type === "checkout.session.completed" || E.type === "checkout.session.async_payment_succeeded") {
      const out = await finalize(URL_, KEY, acct, obj);
      return json(res, 200, { ok: true, result: out });
    }
    if (E.type === "invoice.paid" || E.type === "invoice.payment_failed" || E.type === "customer.subscription.deleted" || E.type === "customer.subscription.updated") {
      const out = await clubEvent(URL_, KEY, acct, E.type, obj);
      return json(res, 200, { ok: true, result: out });
    }
    if (E.type === "checkout.session.expired" || E.type === "checkout.session.async_payment_failed") {
      const m = obj.metadata || {};
      if (m.kind === "booking" && m.resa) await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(m.resa) + "&blog_id=eq." + encodeURIComponent(m.blog) + "&status=eq.awaiting_payment", { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelled", cancel_reason: "paiement non effectué" }) });
      return json(res, 200, { ok: true });
    }
    return json(res, 200, { ignored: true });
  }

  // ---------- Retour OAuth Stripe Connect (compte Standard existant) : ?action=oauth&code=&state= ----------
  if (action === "oauth" && req.method === "GET") {
    const st = oauthStateRead(String(q.state || ""));
    const fail = function (msg) { res.setHeader("Cache-Control", "no-store"); res.setHeader("Content-Type", "text/html; charset=utf-8"); res.status(200).send("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><body style='font-family:system-ui;padding:40px;max-width:520px;margin:auto;color:#4A333A'><h2>Connexion Stripe non terminée</h2><p>" + esc(msg) + "</p><p><a href='" + BASE_URL + "/'>Retour à l'app</a></p>"); };
    if (!st) return fail("Lien invalide ou expiré. Recommence depuis l'app (Paiements en ligne → Connecter).");
    if (q.error) return fail(String(q.error_description || q.error));
    if (!q.code) return fail("Code manquant.");
    const tk = await oauthToken(String(q.code));
    if (!tk.ok) return fail(tk.error);
    const acct = tk.account;
    const a = await S.call("GET", "/v1/accounts/" + encodeURIComponent(acct));
    const en = !!(a.ok && a.data.charges_enabled && a.data.details_submitted);
    const r = await sb(URL_, KEY, "etab_config?on_conflict=blog_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ blog_id: st.blog, stripe_account: acct, stripe_enabled: en, updated_at: new Date().toISOString() }) });
    if (!r.ok) return fail("Compte connecté chez Stripe mais non enregistré côté app (" + r.status + "). Préviens .HOSPIRE.");
    res.setHeader("Cache-Control", "no-store"); res.statusCode = 302; res.setHeader("Location", BASE_URL + "/?stripe=done"); return res.end();
  }

  const blogId = String(q.b || q.blogId || b.blogId || "").trim();
  if (!blogId) return json(res, 400, { error: "blogId requis" });
  const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(blogId) + "&select=data");
  const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
  if (cfg.mode !== "beauty") return json(res, 404, { error: "Paiement en ligne non disponible" });
  const ecR = await sb(URL_, KEY, "etab_config?blog_id=eq." + encodeURIComponent(blogId) + "&select=stripe_account,stripe_enabled");
  const ec = (ecR.ok && Array.isArray(ecR.data) && ecR.data[0]) || {};
  const ACCT = ec.stripe_account || "";
  const ENABLED = !!(ACCT && ec.stripe_enabled && S.configured());
  const PAY = Object.assign({ mode: "card", depositPct: 30, noShowPct: 10, hours: 24, terms: "" }, cfg.pay || {});
  const PACKS = (Array.isArray(cfg.packs) ? cfg.packs : []).filter(function (p) { return p && p.id && p.name; });
  const PROMOS = (Array.isArray(cfg.promos) ? cfg.promos : []).filter(function (p) { return p && p.code; });
  function promoRow(code) {
    const k = String(code || "").toUpperCase().replace(/\s+/g, ""); if (!k) return null;
    const p = PROMOS.filter(function (x) { return String(x.code).toUpperCase().replace(/\s+/g, "") === k && !x.off; })[0];
    if (!p) return null;
    if (p.expires && new Date(p.expires + "T23:59:59").getTime() < Date.now()) return null;
    if (p.maxUses > 0 && (p.used || 0) >= p.maxUses) return null;
    return { code: String(p.code).toUpperCase(), label: p.label || "", pct: parseInt(p.pct, 10) || 0, chf: parseInt(p.chf, 10) || 0, items: Array.isArray(p.items) ? p.items : [] };
  }
  async function promoCount(code) {
    const ps = (Array.isArray(cfg.promos) ? cfg.promos : []).map(function (x) { return (x && String(x.code).toUpperCase() === String(code).toUpperCase()) ? Object.assign({}, x, { used: (parseInt(x.used, 10) || 0) + 1 }) : x; });
    await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(blogId), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ data: Object.assign({}, cfg, { promos: ps }) }) });
  }
  const PRODUCTS = (Array.isArray(cfg.products) ? cfg.products : []).filter(function (p) { return p && p.id && p.name; });
  function pubProduct(p) { return { id: String(p.id), name: p.name, price: parseInt(p.price, 10) || 0, desc: p.desc || "", cat: p.cat || "" }; }
  function pubPack(p) { return { id: String(p.id), name: p.name, sessions: parseInt(p.sessions, 10) || 1, price: parseInt(p.price, 10) || 0, months: parseInt(p.months, 10) || 12, items: Array.isArray(p.items) ? p.items : [], desc: p.desc || "" }; }
  // Privilege Club : resa_config.data.clubs[] = {id,name,price (CHF/mois),tagline,months (engagement),pct,pctProducts,incl:[{name,qty}],perks[],off}
  const CLUBS = (Array.isArray(cfg.clubs) ? cfg.clubs : []).filter(function (c) { return c && c.id && c.name; });
  function pubClub(c) { return { id: String(c.id), name: c.name, price: parseInt(c.price, 10) || 0, tagline: c.tagline || "", months: parseInt(c.months, 10) || 3, pct: parseInt(c.pct, 10) || 0, pctProducts: parseInt(c.pctProducts, 10) || 0, incl: (Array.isArray(c.incl) ? c.incl : []).map(function (i) { return { name: String(i && i.name || "").trim(), qty: Math.max(1, parseInt(i && i.qty, 10) || 1) }; }).filter(function (i) { return i.name; }), perks: (Array.isArray(c.perks) ? c.perks : []).map(String).filter(Boolean) }; }
  const brand = String(cfg.name || "").trim() || "L'institut";
  const reqL = String(b.lang || q.lang || "").toLowerCase();
  const lang = reqL === "en" ? "en" : (reqL === "fr" ? "fr" : (cfg.lang === "en" ? "en" : "fr"));
  const L = lang === "en" ? {
    deposit: "Deposit", full: "Payment", card: "Card guarantee", gift: "Gift card", noShow: "No-show fee", refund: "Refund",
    payDeposit: function (p) { return p + "% deposit paid online, balance at the salon"; }, payFull: "Paid online", payCard: "Card registered as guarantee", payGift: "Paid with gift card",
    giftSubj: "Your gift card", giftTo: "You've received a gift card",
    payPack: function (n, used, tot, left) { return "Pack " + n + " · session " + used + "/" + tot + " used · " + left + " left"; }, member: function (club, no, k) { return club + " · " + no + " · " + k + " included treatment(s)"; }, packSubj: "Your session pack",
    voucher: "Partner voucher", promo: "Promo code", promoSalon: "to apply at the salon", order: "Order"
  } : {
    deposit: "Acompte", full: "Paiement", card: "Carte en garantie", gift: "Carte cadeau", noShow: "Frais de non-présentation", refund: "Remboursement",
    payDeposit: function (p) { return "Acompte de " + p + " % payé en ligne, solde au salon"; }, payFull: "Payé en ligne", payCard: "Carte enregistrée en garantie", payGift: "Payé avec une carte cadeau",
    giftSubj: "Votre carte cadeau", giftTo: "Vous avez reçu une carte cadeau",
    payPack: function (n, used, tot, left) { return "Pack " + n + " · séance " + used + "/" + tot + " utilisée · reste " + left; }, member: function (club, no, k) { return club + " · " + no + " · " + k + " soin(s) inclus"; }, packSubj: "Votre pack de séances",
    voucher: "Bon partenaire", promo: "Code promo", promoSalon: "à appliquer au salon", order: "Commande"
  };

  // ---------- Public ----------
  if (action === "status" && req.method === "GET") {
    return json(res, 200, { enabled: ENABLED, live: S.live(), pay: { mode: PAY.mode, depositPct: PAY.depositPct, noShowPct: PAY.noShowPct, hours: PAY.hours, terms: PAY.terms || "" }, clubs: CLUBS.filter(function (c) { return !c.off; }).map(pubClub), clubTerms: String(cfg.clubTerms || ""), giftAmounts: Array.isArray(cfg.giftAmounts) && cfg.giftAmounts.length ? cfg.giftAmounts : [50, 100, 200, 300, 500], giftTiers: giftTiers(cfg), packs: PACKS.filter(function (p) { return !p.off; }).map(pubPack), products: PRODUCTS.filter(function (p) { return !p.off; }).map(pubProduct) });
  }

  // carte + règle de paiement pour un panier
  async function carteItems() {
    const sc = await sb(URL_, KEY, "site_content?blog_id=eq." + encodeURIComponent(blogId) + "&select=data");
    const d = (sc.data && sc.data[0] && sc.data[0].data) || {};
    return Array.isArray(d.carte) ? d.carte : [];
  }
  // soins qu'on peut offrir : visibles, avec un prix, hors offres spéciales (liste restreinte possible via cfg.giftServices)
  function giftable(carte) {
    const only = Array.isArray(cfg.giftServices) && cfg.giftServices.length ? cfg.giftServices.map(nkey) : null;
    return carte.filter(function (d) { return d && d.name && !d.off && !d.promo && S.cents(d.price) > 0 && !/offres?\s+sp[ée]ciales?/i.test(String(d.menu || "")) && (!only || only.indexOf(nkey(d.name)) >= 0); });
  }
  function quoteFor(carte, names) {
    const items = names.map(function (n) { const k = nkey(n); return carte.filter(function (d) { return d && nkey(d.name) === k; })[0] || { name: n, price: "" }; });
    let total = 0, unknown = false, kind = "none";
    items.forEach(function (d) { const c = S.cents(d.price); if (c == null) unknown = true; else total += c; });
    const pays = items.map(function (d) { return d.pay || (d.promo ? "full" : PAY.mode); });
    if (pays.indexOf("full") >= 0) kind = "full"; else if (pays.indexOf("deposit") >= 0) kind = "deposit"; else if (pays.indexOf("card") >= 0) kind = "card";
    let due = 0;
    if (kind === "full") due = total; else if (kind === "deposit") due = Math.round(total * (parseInt(PAY.depositPct, 10) || 30) / 100);
    return { items: items.map(function (d) { return d.name; }), total: total, kind: kind, due: due, unknown: unknown, pct: parseInt(PAY.depositPct, 10) || 30 };
  }
  async function giftRow(code) {
    if (!code) return null;
    const g = await sb(URL_, KEY, "gift_cards?blog_id=eq." + encodeURIComponent(blogId) + "&code=eq." + encodeURIComponent(String(code).toUpperCase().replace(/\s+/g, "")) + "&select=*");
    const x = g.ok && Array.isArray(g.data) && g.data[0];
    if (!x || x.status !== "active") return null;
    if (x.expires_at && new Date(x.expires_at).getTime() < Date.now()) return null;
    return x;
  }
  async function packRow(code) {
    if (!code) return null;
    const g = await sb(URL_, KEY, "client_packs?blog_id=eq." + encodeURIComponent(blogId) + "&code=eq." + encodeURIComponent(String(code).toUpperCase().replace(/\s+/g, "")) + "&select=*");
    const x = g.ok && Array.isArray(g.data) && g.data[0];
    if (x && cfg.ui === "v2") await packSync(URL_, KEY, blogId, [x]);
    if (!x || x.status !== "active" || !(x.left > 0)) return null;
    if (x.expires_at && new Date(x.expires_at).getTime() < Date.now()) return null;
    return x;
  }
  // Privilege Club : n° de membre (HC-2026-0001) saisi dans le champ code ; mois en cours payé
  async function memberRow(code) {
    const k = String(code || "").toUpperCase().replace(/\s+/g, ""); if (!/^HC-\d{4}-\d{3,6}$/.test(k)) return null;
    const g = await sb(URL_, KEY, "members?blog_id=eq." + encodeURIComponent(blogId) + "&number=eq." + encodeURIComponent(k) + "&select=*");
    const x = g.ok && Array.isArray(g.data) && g.data[0];
    if (!x || x.status !== "active") return null;
    if (x.period_end && new Date(x.period_end).getTime() < Date.now()) return null;
    return x;
  }
  // soins de la carte acceptés pour une inclusion : son nom + incl[].items du club (correspondances)
  function inclNames(mb, inc) {
    const c0 = CLUBS.filter(function (c) { return String(c.id) === String(mb.club_id); })[0];
    const ci = c0 && Array.isArray(c0.incl) ? c0.incl.filter(function (i) { return i && nkey(i.name) === nkey(inc.name); })[0] : null;
    return [inc.name].concat(ci && Array.isArray(ci.items) ? ci.items : []).map(nkey);
  }
  function splitMember(names, mb) {
    const left = (Array.isArray(mb.incl) ? mb.incl : []).map(function (i) { return { i: i, left: Math.max(0, (parseInt(i.qty, 10) || 0) - (parseInt(i.used, 10) || 0)), ok: inclNames(mb, i) }; });
    const covered = [], rest = [], use = [];
    names.forEach(function (n) { const k = nkey(n); const it = left.filter(function (x) { return x.left > 0 && x.ok.indexOf(k) >= 0; })[0]; if (it) { it.left--; covered.push(n); use.push(it.i.name); } else rest.push(n); });
    return { covered: covered, rest: rest, use: use };
  }
  // un code peut être une carte cadeau, un pack, un code promo ou un n° de membre
  async function codeRow(code) {
    const g = await giftRow(code); if (g) return { type: "gift", row: g };
    const p = await packRow(code); if (p) return { type: "pack", row: p };
    const pr = promoRow(code); if (pr) return { type: "promo", row: pr };
    const mb = await memberRow(code); if (mb) return { type: "member", row: mb };
    return null;
  }
  // remise d'un code promo sur un devis (sur les soins éligibles, ou tout le panier)
  function applyPromo(qt, carte, names, pr) {
    if (!pr) return qt;
    const elig = pr.items.length ? names.filter(function (n) { return pr.items.map(nkey).indexOf(nkey(n)) >= 0; }) : names;
    const base = pr.items.length ? quoteFor(carte, elig).total : qt.total;
    let off = pr.pct ? Math.round(base * pr.pct / 100) : Math.min(base, pr.chf * 100);
    if (!elig.length || off <= 0) return Object.assign(qt, { promoNo: true });
    qt.promoCode = pr.code; qt.promoLabel = pr.label; qt.promoOff = off; qt.promoPct = pr.pct || 0;
    if (qt.kind === "full") qt.due = Math.max(0, qt.total - off);
    else if (qt.kind === "deposit") qt.due = Math.round(Math.max(0, qt.total - off) * qt.pct / 100);
    if (qt.due === 0 && (qt.kind === "full" || qt.kind === "deposit")) { qt.promoOnly = true; }
    return qt;
  }
  // retire du panier les soins couverts par le pack (1 séance par soin éligible, dans la limite du solde)
  function splitPack(names, pk) {
    const elig = (Array.isArray(pk.items) ? pk.items : []).map(nkey);
    let left = pk.left, covered = [], rest = [];
    names.forEach(function (n) { if (left > 0 && elig.indexOf(nkey(n)) >= 0) { covered.push(n); left--; } else rest.push(n); });
    return { covered: covered, rest: rest };
  }
  function applyGift(qt, g) {
    if (!g || !(g.balance > 0)) return Object.assign({}, qt, { giftUse: 0 });
    const base = qt.kind === "card" ? qt.total : qt.due;
    const use = Math.min(g.balance, base);
    const out = Object.assign({}, qt, { giftUse: use, giftCode: g.code, giftBalance: g.balance });
    if (qt.kind === "card") { if (use >= qt.total) { out.kind = "gift"; out.due = 0; } }
    else { out.due = qt.due - use; if (out.due <= 0) { out.due = 0; out.kind = qt.kind === "deposit" ? "deposit" : "full"; out.giftOnly = true; } }
    return out;
  }
  // Soins qu'on peut offrir (page cadeau.html, onglet « Un soin »)
  if (action === "giftSoins" && req.method === "GET") {
    return json(res, 200, { ok: true, soins: giftable(await carteItems()).map(function (d) { return { name: d.name, price: S.cents(d.price), menu: d.menu || "", dur: d.dur || 0 }; }) });
  }
  // Bon cadeau imprimable (bon.html?b=&g=<id.signature>) : champs explicites, jamais les e-mails
  if (action === "giftView" && req.method === "GET") {
    const id = giftTokRead(String(q.g || ""), blogId); if (!id) return json(res, 404, { error: "Lien invalide" });
    const r = await sb(URL_, KEY, "gift_cards?id=eq." + encodeURIComponent(id) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=code,amount,balance,status,service,to_name,buyer_name,message,expires_at,lang,created_at");
    const x = r.ok && Array.isArray(r.data) && r.data[0]; if (!x) return json(res, 404, { error: "Carte introuvable" });
    return json(res, 200, { ok: true, brand: brand, phone: cfg.phone || "", book: BASE_URL + "/reserver.html?b=" + encodeURIComponent(blogId) + "&v=beauty&name=" + encodeURIComponent(brand) + "&gift=" + encodeURIComponent(x.code), code: x.code, amount: x.amount, balance: x.balance, status: x.status, service: x.service || "", to_name: x.to_name || "", buyer_name: x.buyer_name || "", message: x.message || "", expires_at: x.expires_at, lang: x.lang || "", tier: x.service ? null : tierFor(cfg, x.amount) });
  }
  // ---------- Dossiers sur mesure (Royal Getaway, Bespoke…) : lien de paiement public ----------
  if ((action === "bespokeView" && req.method === "GET") || (action === "bespokeCheckout" && req.method === "POST")) {
    const P = req.method === "GET" ? q : b;
    const rid = String(P.r || ""), qid = String(P.q || "");
    if (!rid || !qid || bespokeTok(rid, qid, blogId) !== String(P.t || "")) return json(res, 404, { error: "Lien invalide" });
    const xr = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(rid) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=id,name,email,date_time,status,bespoke");
    const x = xr.ok && Array.isArray(xr.data) && xr.data[0]; const bk = x && x.bespoke;
    const rq = bk && Array.isArray(bk.requests) ? bk.requests.filter(function (z) { return z && z.id === qid; })[0] : null;
    if (!x || !rq) return json(res, 404, { error: "Lien invalide" });
    const blang = bk.lang === "en" ? "en" : "fr";
    if (action === "bespokeView") return json(res, 200, { ok: true, brand: brand, title: bk.title || "", label: rq.label || "", amount: rq.amount, status: x.status === "cancelled" ? "cancelled" : rq.status, name: String(x.name || "").split(" ")[0], date: x.date_time, lang: blang, phone: cfg.phone || "" });
    if (!ENABLED || !ACCT) return json(res, 400, { error: blang === "en" ? "Online payment is not available." : "Le paiement en ligne n'est pas disponible." });
    if (x.status === "cancelled") return json(res, 400, { error: blang === "en" ? "This booking has been cancelled." : "Cette réservation a été annulée." });
    if (rq.status === "paid") return json(res, 400, { error: blang === "en" ? "Already paid, thank you." : "Déjà payé, merci." });
    const back = BASE_URL + "/paye.html?b=" + encodeURIComponent(blogId) + "&r=" + encodeURIComponent(rid) + "&q=" + encodeURIComponent(qid) + "&t=" + encodeURIComponent(String(P.t));
    const meta = { kind: "bespoke", blog: blogId, resa: rid, req: qid, lang: blang };
    const ss = await S.call("POST", "/v1/checkout/sessions", {
      mode: "payment", locale: blang, metadata: meta, customer_email: x.email || undefined,
      line_items: [{ quantity: 1, price_data: { currency: "chf", unit_amount: rq.amount, product_data: { name: (brand + " · " + (bk.title || "") + " · " + (rq.label || "")).slice(0, 120) } } }],
      payment_intent_data: { metadata: meta, description: (brand + " · " + (bk.title || "") + " · " + (rq.label || "")).slice(0, 200) },
      success_url: back + "&paid=1&s={CHECKOUT_SESSION_ID}", cancel_url: back + "&cancelled=1"
    }, { account: ACCT });
    if (!ss.ok) return json(res, 502, { error: S.errMsg(ss) });
    return json(res, 200, { ok: true, url: ss.data.url });
  }
  if (action === "giftCheck" && req.method === "GET") {
    const c = await codeRow(q.code);
    if (!c) return json(res, 200, { ok: false });
    if (c.type === "gift") return json(res, 200, { ok: true, type: "gift", balance: c.row.balance, amount: c.row.amount, expires: c.row.expires_at, service: c.row.service || "" });
    if (c.type === "pack") return json(res, 200, { ok: true, type: "pack", name: c.row.pack_name, left: c.row.left, sessions: c.row.sessions, items: c.row.items || [], expires: c.row.expires_at });
    if (c.type === "member") return json(res, 200, { ok: true, type: "member", club: c.row.club_name, pct: c.row.pct || 0, incl: (Array.isArray(c.row.incl) ? c.row.incl : []).map(function (i) { return { name: i.name, left: Math.max(0, (i.qty || 0) - (i.used || 0)) }; }) });
    return json(res, 200, { ok: true, type: "promo", label: c.row.label, pct: c.row.pct, chf: c.row.chf });
  }
  // devis complet : panier + code (carte cadeau ou pack)
  async function fullQuote(names, code, voucher, email) {
    const carte = await carteItems();
    if (String(voucher || "").trim()) { const q0 = quoteFor(carte, names); return Object.assign(q0, { kind: "voucher", due: 0, voucher: String(voucher).trim().slice(0, 80), giftUse: 0 }); }
    const c = await codeRow(code);
    if (c && c.type === "promo") return applyPromo(quoteFor(carte, names), carte, names, c.row);
    if (c && c.type === "member") {
      const mb = c.row;
      if (email && String(mb.email || "").toLowerCase().trim() !== String(email).toLowerCase().trim()) return Object.assign(quoteFor(carte, names), { giftUse: 0, memberNo: "email" });
      const sp = splitMember(names, mb);
      const all = quoteFor(carte, names), qt = quoteFor(carte, sp.rest), restTotal = qt.total;
      // remise membre sur les soins additionnels (hors offres déjà remisées)
      const eligRest = sp.rest.filter(function (n) { const d = carte.filter(function (x) { return x && nkey(x.name) === nkey(n); })[0]; return !(d && d.promo); });
      const off = mb.pct ? Math.round(quoteFor(carte, eligRest).total * mb.pct / 100) : 0;
      qt.total = all.total; qt.items = all.items; qt.unknown = qt.unknown || all.unknown;
      Object.assign(qt, { giftUse: 0, memberNo: mb.number, memberClub: mb.club_name, memberUse: sp.covered.length, memberItems: sp.covered, memberIncl: sp.use, memberValue: quoteFor(carte, sp.covered).total, memberPct: mb.pct || 0, memberOff: off, memberPrio: CLUBS.some(function (c) { return String(c.id) === String(mb.club_id) && c.priority; }) });
      if (qt.kind === "full") qt.due = Math.max(0, restTotal - off);
      else if (qt.kind === "deposit") qt.due = Math.round(Math.max(0, restTotal - off) * qt.pct / 100);
      if (!sp.rest.length) { qt.kind = "member"; qt.due = 0; }
      if (!sp.covered.length && !off) qt.memberNone = true;
      return qt;
    }
    if (c && c.type === "pack") {
      const sp = splitPack(names, c.row);
      const all = quoteFor(carte, names), qt = quoteFor(carte, sp.rest);
      qt.total = all.total; qt.items = all.items; qt.unknown = qt.unknown || all.unknown;
      qt.packCode = c.row.code; qt.packName = c.row.pack_name; qt.packUse = sp.covered.length; qt.packLeft = c.row.left; qt.packItems = sp.covered;
      qt.packValue = quoteFor(carte, sp.covered).total;
      if (!sp.covered.length) { qt.packUse = 0; qt.packNo = true; }
      if (!sp.rest.length) { qt.kind = "pack"; qt.due = 0; }
      return Object.assign(qt, { giftUse: 0 });
    }
    return applyGift(quoteFor(carte, names), c ? c.row : null);
  }
  if (action === "quote" && req.method === "POST") {
    if (!ENABLED) return json(res, 200, { enabled: false, kind: "none", due: 0 });
    const qt = await fullQuote(Array.isArray(b.items) ? b.items : [], b.gift, b.voucher, String(b.email || "").trim());
    return json(res, 200, Object.assign({ enabled: true, noShowPct: PAY.noShowPct, hours: PAY.hours }, qt));
  }
  async function usePack(code, n, resaId, service) {
    const pk = await packRow(code); if (!pk || !n) return null;
    const left = Math.max(0, pk.left - n);
    const log = (Array.isArray(pk.log) ? pk.log : []).concat([{ at: new Date().toISOString(), n: n, resa: resaId || null, service: service || "" }]);
    await sb(URL_, KEY, "client_packs?id=eq." + encodeURIComponent(pk.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ left: left, status: left > 0 ? "active" : "used", log: log, updated_at: new Date().toISOString() }) });
    return { name: pk.pack_name, left: left, sessions: pk.sessions, used: pk.sessions - left };
  }

  if (action === "checkout" && req.method === "POST") {
    if (!ENABLED) return json(res, 200, { direct: true });
    const bk = b.booking || {};
    const names = String(bk.service || "").split(" + ").map(function (s) { return s.trim(); }).filter(Boolean);
    const qt = await fullQuote(names, b.gift, b.voucher, String(bk.email || "").trim() || "-");
    const g = qt.giftUse ? await giftRow(b.gift) : null;
    if (qt.memberNo === "email") return json(res, 400, { error: lang === "en" ? "This membership number is linked to another email address. Please book with the email of your membership." : "Ce numéro de membre est lié à une autre adresse e-mail. Réserve avec l'e-mail de ton adhésion." });
    if ((qt.kind === "none" && !qt.packUse && !qt.promoCode && !qt.memberUse && !qt.memberOff) || qt.unknown) return json(res, 200, { direct: true });
    if (!bk.terms) return json(res, 400, { error: lang === "en" ? "Please accept the booking conditions." : "Merci d'accepter les conditions de réservation." });
    // 1) bloque la place
    const hold = await bookCall(Object.assign({}, bk, { blogId: blogId, hold: true, lang: lang }));
    if (hold.code !== 200 || !hold.body || !hold.body.ok) return json(res, hold.code || 409, hold.body || { error: "Créneau indisponible" });
    const resaId = String(hold.body.id);
    const giftSet = Object.assign({}, qt.giftUse ? { gift_code: qt.giftCode, gift_amount: qt.giftUse } : {}, qt.packUse ? { pack_code: qt.packCode, pack_uses: qt.packUse } : {}, qt.promoCode ? { promo_code: qt.promoCode, promo_amount: qt.promoOff } : {}, qt.voucher ? { voucher: qt.voucher } : {}, qt.memberNo && qt.memberNo !== "email" ? { member_no: qt.memberNo, member_incl: qt.memberIncl || [], member_off: qt.memberOff || 0, member_prio: !!qt.memberPrio } : {});
    // 2*) tout couvert par les soins inclus du Privilege Club → confirmation immédiate, inclusions décomptées
    const memberOk = qt.memberNo && qt.memberNo !== "email";
    if (memberOk && (qt.kind === "member" || qt.kind === "none" || (qt.due === 0 && (qt.kind === "full" || qt.kind === "deposit")))) {
      if (qt.memberIncl && qt.memberIncl.length) await consumeMember(URL_, KEY, blogId, qt.memberNo, qt.memberIncl || [], resaId);
      const payLine = L.member(qt.memberClub, qt.memberNo, qt.memberUse) + (qt.memberOff ? " · −" + qt.memberPct + " % (" + S.chf(qt.memberOff) + ")" + (qt.kind !== "member" && qt.due === 0 && qt.total - (qt.memberValue || 0) - qt.memberOff > 0 ? (lang === "en" ? " · balance at the salon" : " · solde au salon") : "") : "");
      const fin = await bookCall({ blogId: blogId, action: "paid", id: resaId, _secret: KEY, payLine: payLine, set: Object.assign({ pay_status: "member", pay_amount: 0, pay_currency: "chf", paid_at: new Date().toISOString() }, giftSet) });
      return json(res, 200, { ok: true, paid: true, id: resaId, staff: hold.body.staff, manage: (fin.body && fin.body.manage) || "", kind: "member", payLine: payLine });
    }
    // 2-) bon partenaire (BuyClub, DeinDeal…) : déjà payé ailleurs → confirmation directe, sans carte
    if (qt.kind === "voucher") {
      const payLine = L.voucher + " " + qt.voucher;
      const fin = await bookCall({ blogId: blogId, action: "paid", id: resaId, _secret: KEY, payLine: payLine, set: Object.assign({ pay_status: "voucher", pay_amount: 0, pay_currency: "chf", paid_at: new Date().toISOString() }, giftSet) });
      return json(res, 200, { ok: true, paid: true, id: resaId, staff: hold.body.staff, manage: (fin.body && fin.body.manage) || "", kind: "voucher", payLine: payLine });
    }
    // 2+) code promo qui couvre tout (offre 100 % remisée) → confirmation directe
    if (qt.promoOnly) {
      await promoCount(qt.promoCode);
      const payLine = L.promo + " " + qt.promoCode + " (−" + S.chf(qt.promoOff) + ")";
      const fin = await bookCall({ blogId: blogId, action: "paid", id: resaId, _secret: KEY, payLine: payLine, set: Object.assign({ pay_status: "paid", pay_amount: 0, pay_currency: "chf", paid_at: new Date().toISOString() }, giftSet) });
      return json(res, 200, { ok: true, paid: true, id: resaId, staff: hold.body.staff, manage: (fin.body && fin.body.manage) || "", kind: "full", payLine: payLine });
    }
    // 2a) tout couvert par le pack → confirmation immédiate, séance(s) décomptée(s)
    if (qt.kind === "pack") {
      const u = await usePack(qt.packCode, qt.packUse, resaId, names.join(" + "));
      const payLine = L.payPack(u ? u.name : qt.packName, u ? u.used : qt.packUse, u ? u.sessions : 0, u ? u.left : 0);
      const fin = await bookCall({ blogId: blogId, action: "paid", id: resaId, _secret: KEY, payLine: payLine, set: Object.assign({ pay_status: "pack", pay_amount: 0, pay_currency: "chf", paid_at: new Date().toISOString() }, giftSet) });
      return json(res, 200, { ok: true, paid: true, id: resaId, staff: hold.body.staff, manage: (fin.body && fin.body.manage) || "", kind: "pack", payLine: payLine, packLeft: u ? u.left : 0 });
    }
    // 2b) tout couvert par la carte cadeau → confirmation immédiate, sans Stripe
    if (qt.due === 0 && qt.giftUse) {
      await sb(URL_, KEY, "gift_cards?id=eq." + encodeURIComponent(g.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ balance: g.balance - qt.giftUse, status: g.balance - qt.giftUse > 0 ? "active" : "used", updated_at: new Date().toISOString() }) });
      const payLine = (qt.kind === "deposit" ? L.payDeposit(qt.pct) : L.payGift) + " · " + L.gift + " " + qt.giftCode;
      const fin = await bookCall({ blogId: blogId, action: "paid", id: resaId, _secret: KEY, payLine: payLine, set: Object.assign({ pay_status: qt.kind === "deposit" ? "deposit" : "paid", pay_amount: qt.giftUse, pay_currency: "chf", paid_at: new Date().toISOString() }, giftSet) });
      return json(res, 200, { ok: true, paid: true, id: resaId, staff: hold.body.staff, manage: (fin.body && fin.body.manage) || "", kind: qt.kind, giftUse: qt.giftUse });
    }
    // 3) Stripe Checkout sur le compte de l'institut
    const back = BASE_URL + "/reserver.html?b=" + encodeURIComponent(blogId) + "&v=beauty&name=" + encodeURIComponent(String(bk.brandName || brand)) + (lang === "en" ? "&lang=en" : "");
    const meta = Object.assign({ kind: "booking", blog: blogId, resa: resaId, pay: qt.kind, lang: lang }, qt.giftUse ? { gift: qt.giftCode, giftUse: String(qt.giftUse) } : {}, qt.packUse ? { pack: qt.packCode, packUse: String(qt.packUse) } : {}, qt.promoCode ? { promo: qt.promoCode, promoOff: String(qt.promoOff), promoPct: String(qt.promoPct || 0) } : {}, qt.memberNo && qt.memberNo !== "email" ? { member: qt.memberNo, mUse: JSON.stringify(qt.memberIncl || []).slice(0, 480), mOff: String(qt.memberOff || 0) } : {});
    if (qt.promoCode) await promoCount(qt.promoCode);
    const common = {
      success_url: back + "&paid=1&s={CHECKOUT_SESSION_ID}", cancel_url: back + "&cancelled=1&s={CHECKOUT_SESSION_ID}",
      customer_email: String(bk.email || ""), metadata: meta, locale: lang === "en" ? "en" : "fr",
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60
    };
    let params;
    if (qt.kind === "card") {
      params = Object.assign({ mode: "setup", payment_method_types: ["card"], setup_intent_data: { metadata: meta, description: brand + " · " + names.join(" + ") } }, common);
    } else {
      const label = (qt.kind === "deposit" ? L.deposit + " " + qt.pct + " % · " : "") + names.join(" + ") + (qt.promoCode ? " · " + qt.promoCode : "") + (qt.memberNo && qt.memberNo !== "email" ? " · Privilege Club " + qt.memberNo : "");
      params = Object.assign({
        mode: "payment", line_items: [{ quantity: 1, price_data: { currency: "chf", unit_amount: qt.due, product_data: { name: label.slice(0, 120), description: (brand + " · " + new Date(hold.body.sUtc).toLocaleString(lang === "en" ? "en-GB" : "fr-CH", { timeZone: cfg.tz || "Europe/Zurich", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })).slice(0, 200) } } }],
        payment_intent_data: { metadata: meta, description: brand + " · " + names.join(" + ") }
      }, common);
    }
    const ss = await S.call("POST", "/v1/checkout/sessions", params, { account: ACCT, idem: "cs_" + resaId });
    if (!ss.ok) {
      await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(resaId), { method: "DELETE" });
      return json(res, 502, { error: S.errMsg(ss) });
    }
    await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(resaId), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(Object.assign({ stripe_session: ss.data.id, pay_due: qt.due, pay_kind: qt.kind }, giftSet)) });
    return json(res, 200, { ok: true, url: ss.data.url, id: resaId, kind: qt.kind, due: qt.due });
  }

  if (action === "session" && req.method === "GET") {
    const sid = String(q.s || ""); if (!/^cs_/.test(sid) || !ACCT) return json(res, 400, { error: "session invalide" });
    const ss = await S.call("GET", "/v1/checkout/sessions/" + encodeURIComponent(sid), null, { account: ACCT });
    if (!ss.ok) return json(res, 404, { error: "session introuvable" });
    const sess = ss.data, m = sess.metadata || {};
    if (m.blog !== blogId) return json(res, 403, { error: "session invalide" });
    const done = (sess.mode === "setup" && sess.status === "complete") || (sess.mode === "payment" && sess.payment_status === "paid") || (sess.mode === "subscription" && sess.status === "complete");
    if (!done) return json(res, 200, { ok: true, state: sess.status === "expired" ? "expired" : "pending", kind: m.kind });
    const out = await finalize(URL_, KEY, ACCT, sess);
    return json(res, 200, Object.assign({ ok: true, state: "paid", kind: m.kind }, out || {}));
  }

  if (action === "abandon" && req.method === "GET") {
    const sid = String(q.s || ""); if (!/^cs_/.test(sid) || !ACCT) return json(res, 200, { ok: false });
    const ss = await S.call("GET", "/v1/checkout/sessions/" + encodeURIComponent(sid), null, { account: ACCT });
    const sess = ss.ok ? ss.data : null, m = (sess && sess.metadata) || {};
    if (!sess || m.blog !== blogId || sess.status !== "open") return json(res, 200, { ok: false });
    await S.call("POST", "/v1/checkout/sessions/" + encodeURIComponent(sid) + "/expire", {}, { account: ACCT });
    if (m.kind === "booking" && m.resa) await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(m.resa) + "&blog_id=eq." + encodeURIComponent(blogId) + "&status=eq.awaiting_payment", { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelled", cancel_reason: "paiement annulé" }) });
    return json(res, 200, { ok: true });
  }

  if (action === "gift" && req.method === "POST") {
    if (!ENABLED) return json(res, 400, { error: lang === "en" ? "Gift cards are not available online yet." : "Les cartes cadeaux ne sont pas encore disponibles en ligne." });
    let amt = Math.round(parseFloat(b.amount) || 0) * 100, service = "";
    if (b.service) {
      // carte cadeau « soin » : le prix est celui de la carte au moment de l'achat
      const d = giftable(await carteItems()).filter(function (x) { return nkey(x.name) === nkey(b.service); })[0];
      if (!d) return json(res, 400, { error: lang === "en" ? "This treatment cannot be offered online." : "Ce soin ne peut pas être offert en ligne." });
      amt = S.cents(d.price); service = d.name;
    } else {
      const allowed = (Array.isArray(cfg.giftAmounts) && cfg.giftAmounts.length ? cfg.giftAmounts : [50, 100, 200, 300, 500]).map(function (x) { return Math.round(x) * 100; });
      if (allowed.indexOf(amt) < 0) return json(res, 400, { error: "Montant invalide" });
    }
    const email = String(b.email || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: lang === "en" ? "A valid email is required." : "Un e-mail valide est requis." });
    const meta = { kind: "gift", blog: blogId, lang: lang, buyer: String(b.buyer || "").slice(0, 80), to: String(b.to || "").slice(0, 80), toEmail: String(b.toEmail || "").slice(0, 120), message: String(b.message || "").slice(0, 300), service: service.slice(0, 200) };
    const back = BASE_URL + "/cadeau.html?b=" + encodeURIComponent(blogId) + (lang === "en" ? "&lang=en" : "");
    const ss = await S.call("POST", "/v1/checkout/sessions", {
      mode: "payment", customer_email: email, locale: lang === "en" ? "en" : "fr", metadata: meta,
      line_items: [{ quantity: 1, price_data: { currency: "chf", unit_amount: amt, product_data: { name: ((lang === "en" ? "Gift card " : "Carte cadeau ") + brand + " · " + (service ? service : S.chf(amt))).slice(0, 120) } } }],
      payment_intent_data: { metadata: meta, description: (lang === "en" ? "Gift card " : "Carte cadeau ") + brand },
      success_url: back + "&paid=1&e=" + encodeURIComponent(email) + "&s={CHECKOUT_SESSION_ID}", cancel_url: back + "&cancelled=1"
    }, { account: ACCT });
    if (!ss.ok) return json(res, 502, { error: S.errMsg(ss) });
    return json(res, 200, { ok: true, url: ss.data.url });
  }

  if (action === "pack" && req.method === "POST") {
    if (!ENABLED) return json(res, 400, { error: lang === "en" ? "Packs are not available online yet." : "Les packs ne sont pas encore disponibles en ligne." });
    const pk = PACKS.filter(function (p) { return String(p.id) === String(b.packId) && !p.off; }).map(pubPack)[0];
    if (!pk || !(pk.price > 0)) return json(res, 400, { error: "Pack introuvable" });
    const email = String(b.email || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: lang === "en" ? "A valid email is required." : "Un e-mail valide est requis." });
    const meta = { kind: "pack", blog: blogId, lang: lang, packId: pk.id, buyer: String(b.buyer || "").slice(0, 80), phone: String(b.phone || "").slice(0, 40) };
    const back = BASE_URL + "/pack.html?b=" + encodeURIComponent(blogId) + (lang === "en" ? "&lang=en" : "");
    const ss = await S.call("POST", "/v1/checkout/sessions", {
      mode: "payment", customer_email: email, locale: lang === "en" ? "en" : "fr", metadata: meta,
      line_items: [{ quantity: 1, price_data: { currency: "chf", unit_amount: pk.price * 100, product_data: { name: (pk.name + " · " + pk.sessions + (lang === "en" ? " sessions" : " séances")).slice(0, 120), description: (brand + " · " + (lang === "en" ? "valid " : "valable ") + pk.months + (lang === "en" ? " months" : " mois")).slice(0, 200) } } }],
      payment_intent_data: { metadata: meta, description: brand + " · Pack " + pk.name },
      success_url: back + "&paid=1&e=" + encodeURIComponent(email) + "&s={CHECKOUT_SESSION_ID}", cancel_url: back + "&cancelled=1"
    }, { account: ACCT });
    if (!ss.ok) return json(res, 502, { error: S.errMsg(ss) });
    return json(res, 200, { ok: true, url: ss.data.url });
  }

  // ---------- Privilege Club : adhésion (abonnement mensuel Stripe sur le compte de l'institut) ----------
  if (action === "club" && req.method === "POST") {
    if (!ENABLED) return json(res, 400, { error: lang === "en" ? "Memberships are not available online yet." : "Les abonnements ne sont pas encore disponibles en ligne." });
    const cl = CLUBS.filter(function (c) { return String(c.id) === String(b.clubId) && !c.off; }).map(pubClub)[0];
    if (!cl || !(cl.price > 0)) return json(res, 400, { error: "Club introuvable" });
    const email = String(b.email || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: lang === "en" ? "A valid email is required." : "Un e-mail valide est requis." });
    if (!b.terms) return json(res, 400, { error: lang === "en" ? "Please accept the membership conditions." : "Merci d'accepter les conditions d'adhésion." });
    const meta = { kind: "club", blog: blogId, lang: lang, clubId: cl.id, name: String(b.name || "").slice(0, 80), phone: String(b.phone || "").slice(0, 40), bday: bdayNorm(b.birthday) || "" };
    const back = BASE_URL + "/club.html?b=" + encodeURIComponent(blogId) + (lang === "en" ? "&lang=en" : "");
    const ss = await S.call("POST", "/v1/checkout/sessions", {
      mode: "subscription", customer_email: email, locale: lang === "en" ? "en" : "fr", metadata: meta,
      line_items: [{ quantity: 1, price_data: { currency: "chf", unit_amount: cl.price * 100, recurring: { interval: "month" }, product_data: { name: (cl.name + " · " + brand).slice(0, 120), description: (lang === "en" ? "Monthly membership · minimum " : "Abonnement mensuel · engagement minimum ") + cl.months + (lang === "en" ? " months" : " mois") } } }],
      subscription_data: { metadata: meta, description: brand + " · " + cl.name },
      success_url: back + "&paid=1&e=" + encodeURIComponent(email) + "&s={CHECKOUT_SESSION_ID}", cancel_url: back + "&cancelled=1"
    }, { account: ACCT });
    if (!ss.ok) return json(res, 502, { error: S.errMsg(ss) });
    return json(res, 200, { ok: true, url: ss.data.url });
  }
  // Suivi d'un pack par la cliente (page publique mon-pack.html?b=&p=<id.signature>) : solde et dates, rien de personnel
  if (action === "packView" && req.method === "GET") {
    const id = packTokRead(String(q.p || ""), blogId); if (!id) return json(res, 404, { error: "Lien invalide" });
    const r = await sb(URL_, KEY, "client_packs?id=eq." + encodeURIComponent(id) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const p = r.ok && Array.isArray(r.data) && r.data[0]; if (!p) return json(res, 404, { error: "Pack introuvable" });
    if (cfg.ui === "v2") await packSync(URL_, KEY, blogId, [p]);
    const u = await packUses(URL_, KEY, blogId, [p]);
    return json(res, 200, { ok: true, brand: brand, phone: cfg.phone || "", name: p.pack_name, sessions: p.sessions, left: p.left, status: p.status, items: Array.isArray(p.items) ? p.items : [], expires_at: p.expires_at, created_at: p.created_at, code: p.code, lang: p.lang || "",
      uses: u[p.id].map(function (x) { return { when: x.when, service: x.service, planned: Date.parse(x.when) > Date.now() }; }) });
  }
  // Carte de membre (page publique membre.html?b=&m=<id.signature>)
  if (action === "member" && req.method === "GET") {
    const id = memberTokRead(String(q.m || ""), blogId); if (!id) return json(res, 404, { error: "Lien invalide" });
    const r = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(id) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=number,club_name,name,status,period_start,period_end,min_until,cancel_at,incl,pct,pct_products,started_at,lang");
    const mb = r.ok && Array.isArray(r.data) && r.data[0]; if (!mb) return json(res, 404, { error: "Membre introuvable" });
    return json(res, 200, { ok: true, brand: brand, terms: String(cfg.clubTerms || ""), phone: cfg.phone || "", number: mb.number, club_name: mb.club_name, name: mb.name || "", status: mb.status, period_start: mb.period_start, period_end: mb.period_end, min_until: mb.min_until, cancel_at: mb.cancel_at, incl: Array.isArray(mb.incl) ? mb.incl : [], pct: mb.pct || 0, pct_products: mb.pct_products || 0, lang: mb.lang || "" });
  }

  if (action === "order" && req.method === "POST") {
    if (!ENABLED) return json(res, 400, { error: lang === "en" ? "The shop is not available online yet." : "La boutique n'est pas encore disponible en ligne." });
    const email = String(b.email || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: lang === "en" ? "A valid email is required." : "Un e-mail valide est requis." });
    const cart = (Array.isArray(b.items) ? b.items : []).map(function (it) { const p = PRODUCTS.filter(function (x) { return String(x.id) === String(it.id) && !x.off; }).map(pubProduct)[0]; const q = Math.min(20, Math.max(0, parseInt(it.qty, 10) || 0)); return p && q && p.price > 0 ? { id: p.id, name: p.name, price: p.price, qty: q } : null; }).filter(Boolean);
    if (!cart.length) return json(res, 400, { error: lang === "en" ? "Your basket is empty." : "Votre panier est vide." });
    const meta = { kind: "order", blog: blogId, lang: lang, buyer: String(b.buyer || "").slice(0, 80), phone: String(b.phone || "").slice(0, 40), note: String(b.note || "").slice(0, 200), cart: JSON.stringify(cart.map(function (c) { return [c.id, c.qty]; })).slice(0, 450) };
    const back = BASE_URL + "/boutique.html?b=" + encodeURIComponent(blogId) + (lang === "en" ? "&lang=en" : "");
    const ss = await S.call("POST", "/v1/checkout/sessions", {
      mode: "payment", customer_email: email, locale: lang === "en" ? "en" : "fr", metadata: meta,
      line_items: cart.map(function (c) { return { quantity: c.qty, price_data: { currency: "chf", unit_amount: c.price * 100, product_data: { name: c.name.slice(0, 120), description: (brand + " · " + (lang === "en" ? "pickup at the salon" : "retrait au salon")).slice(0, 200) } } }; }),
      payment_intent_data: { metadata: meta, description: brand + " · " + L.order },
      success_url: back + "&paid=1&e=" + encodeURIComponent(email) + "&s={CHECKOUT_SESSION_ID}", cancel_url: back + "&cancelled=1"
    }, { account: ACCT });
    if (!ss.ok) return json(res, 502, { error: S.errMsg(ss) });
    return json(res, 200, { ok: true, url: ss.data.url });
  }

  // ---------- Praticienne (lien perso, sans mot de passe) : encaisser SES rendez-vous, voir SA journée, rien d'autre ----------
  let ME = null;
  if (!b.token && b.st) {
    if (cfg.ui !== "v2" || cfg.staffTill === false) return json(res, 403, { error: "L'encaissement par l'équipe est désactivé" });
    const tk = Buffer.from(String(b.st)), sr = tk.length < 16 ? { ok: false } : await sb(URL_, KEY, "resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name,token");
    const f = (sr.ok && Array.isArray(sr.data) ? sr.data : []).filter(function (x) { const t = Buffer.from(String(x.token || "")); return t.length === tk.length && crypto.timingSafeEqual(t, tk); })[0];
    if (!f) return json(res, 403, { error: "Lien invalide" });
    if (["staffTill", "staffDay", "saleCreate", "clubStart", "saleStatus", "saleCancel"].indexOf(action) < 0) return json(res, 403, { error: "Réservé à la responsable" });
    ME = { id: String(f.id), name: f.name }; b._email = "staff:" + ME.id;
  }
  // ---------- Propriétaire ----------
  if (!ME) {
  if (!b.token) return json(res, 401, { error: "Session requise" });
  try {
    const ur = await fetch(URL_ + "/auth/v1/user", { headers: { apikey: KEY, Authorization: "Bearer " + b.token } });
    const u = await ur.json().catch(function () { return {}; });
    if (!ur.ok) return json(res, 401, { error: "Session invalide" });
    const meta = (u && u.user_metadata) || {};
    if (meta.admin !== true && String(meta.blogId || "") !== blogId) return json(res, 403, { error: "Accès refusé pour cette marque" });
    b._email = u.email || "";
  } catch (e) { return json(res, 401, { error: "Auth invalide" }); }
  }
  if (!S.configured()) return json(res, 500, { error: "Stripe n'est pas configuré côté .HOSPIRE (STRIPE_SECRET_KEY)." });

  async function saveEc(set) {
    const r = await sb(URL_, KEY, "etab_config?on_conflict=blog_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(Object.assign({ blog_id: blogId, updated_at: new Date().toISOString() }, set)) });
    return r.ok;
  }
  async function refreshAccount(acct) {
    const a = await S.call("GET", "/v1/accounts/" + encodeURIComponent(acct));
    if (!a.ok) return { ok: false, error: S.errMsg(a) };
    const en = !!(a.data.charges_enabled && a.data.details_submitted);
    await saveEc({ stripe_enabled: en });
    return { ok: true, enabled: en, chargesEnabled: !!a.data.charges_enabled, detailsSubmitted: !!a.data.details_submitted, payoutsEnabled: !!a.data.payouts_enabled, email: a.data.email || "", live: S.live() };
  }
  if (action === "connect") {
    let acct = ACCT;
    const CID = (process.env.STRIPE_CLIENT_ID || "").trim();
    if (!acct && /^ca_/.test(CID)) {
      // Flux OAuth : l'institut se connecte avec son compte Stripe EXISTANT (ou en crée un sur place), rien à ressaisir.
      const u = "https://connect.stripe.com/oauth/authorize?response_type=code&scope=read_write&client_id=" + encodeURIComponent(CID) + "&redirect_uri=" + encodeURIComponent(BASE_URL + "/api/stripe?action=oauth") + "&state=" + encodeURIComponent(oauthStateMake(blogId)) + "&stripe_user[country]=CH&stripe_user[business_name]=" + encodeURIComponent(brand) + "&stripe_landing=login";
      return json(res, 200, { ok: true, url: u, oauth: true });
    }
    if (!acct) {
      const a = await S.call("POST", "/v1/accounts", { type: "standard", country: "CH", email: String(b.email || b._email || ""), business_profile: { name: brand }, metadata: { blog: blogId } });
      if (!a.ok) return json(res, 502, { error: S.errMsg(a) });
      acct = a.data.id; await saveEc({ stripe_account: acct, stripe_enabled: false });
    }
    const ret = BASE_URL + "/?stripe=done";
    const lk = await S.call("POST", "/v1/account_links", { account: acct, type: "account_onboarding", refresh_url: BASE_URL + "/?stripe=retry", return_url: ret });
    if (!lk.ok) return json(res, 502, { error: S.errMsg(lk) });
    return json(res, 200, { ok: true, url: lk.data.url, account: acct });
  }
  if (action === "connectStatus") {
    if (!ACCT) return json(res, 200, { ok: true, connected: false, live: S.live() });
    const st = await refreshAccount(ACCT);
    return json(res, 200, Object.assign({ connected: true, account: ACCT }, st));
  }
  if (action === "dashboard") {
    return json(res, 200, { ok: true, url: "https://dashboard.stripe.com/" + (S.live() ? "" : "test/") + "dashboard" });
  }
  if (action === "noshow") {
    if (!ACCT) return json(res, 400, { error: "Stripe non connecté" });
    const xr = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(String(b.id)) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const x = xr.ok && Array.isArray(xr.data) && xr.data[0];
    if (!x) return json(res, 404, { error: "Réservation introuvable" });
    if (x.noshow_at) return json(res, 200, { ok: true, already: true, amount: x.noshow_amount });
    const carte = await carteItems();
    const qt = quoteFor(carte, String(x.service || "").split(" + "));
    let amount = Math.round(parseFloat(b.amount) * 100) || 0;
    if (!amount) amount = x.pay_status === "deposit" ? 0 : Math.round(qt.total * (parseInt(PAY.noShowPct, 10) || 10) / 100);
    if (x.pay_status === "deposit" || x.pay_status === "paid" || x.pay_status === "pack" || x.pay_status === "voucher") {
      // l'acompte / le paiement est conservé : rien à encaisser
      await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(x.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ noshow_at: new Date().toISOString(), noshow_amount: 0, status: "no_show" }) });
      return json(res, 200, { ok: true, kept: x.pay_amount, amount: 0 });
    }
    if (!x.stripe_customer || !x.stripe_pm) return json(res, 400, { error: "Aucune carte enregistrée pour cette réservation." });
    if (amount < 100) return json(res, 400, { error: "Montant trop faible" });
    const pi = await S.call("POST", "/v1/payment_intents", { amount: amount, currency: "chf", customer: x.stripe_customer, payment_method: x.stripe_pm, off_session: true, confirm: true, description: brand + " · " + L.noShow + " · " + (x.service || ""), metadata: { kind: "noshow", blog: blogId, resa: String(x.id) } }, { account: ACCT, idem: "ns_" + x.id });
    if (!pi.ok) return json(res, 402, { error: S.errMsg(pi) });
    await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(x.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ noshow_at: new Date().toISOString(), noshow_amount: amount, noshow_pi: pi.data.id, status: "no_show" }) });
    return json(res, 200, { ok: true, amount: amount, status: pi.data.status });
  }
  if (action === "refund") {
    if (!ACCT) return json(res, 400, { error: "Stripe non connecté" });
    const xr = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(String(b.id)) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const x = xr.ok && Array.isArray(xr.data) && xr.data[0];
    if (!x) return json(res, 404, { error: "Réservation introuvable" });
    const pi = x.stripe_pi || x.noshow_pi;
    if (!pi) return json(res, 400, { error: "Aucun paiement Stripe sur cette réservation." });
    const amt = Math.round(parseFloat(b.amount) * 100) || 0;
    const rf = await S.call("POST", "/v1/refunds", Object.assign({ payment_intent: pi, metadata: { blog: blogId, resa: String(x.id) } }, amt ? { amount: amt } : {}), { account: ACCT });
    if (!rf.ok) return json(res, 402, { error: S.errMsg(rf) });
    await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(x.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ refund_amount: (x.refund_amount || 0) + rf.data.amount, refunded_at: new Date().toISOString() }) });
    return json(res, 200, { ok: true, amount: rf.data.amount });
  }
  if (action === "orderList") {
    const g = await sb(URL_, KEY, "orders?blog_id=eq." + encodeURIComponent(blogId) + "&select=id,number,items,amount,status,buyer_name,buyer_email,buyer_phone,note,lang,created_at,ready_at,picked_at&order=created_at.desc&limit=500");
    return json(res, 200, { ok: true, orders: g.ok ? g.data : [] });
  }
  if (action === "orderStatus") {
    const st = String(b.status || ""); if (["to_prepare", "ready", "picked", "cancelled"].indexOf(st) < 0) return json(res, 400, { error: "Statut inconnu" });
    const oR = await sb(URL_, KEY, "orders?id=eq." + encodeURIComponent(String(b.id)) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const o = oR.ok && Array.isArray(oR.data) && oR.data[0];
    if (!o) return json(res, 404, { error: "Commande introuvable" });
    const set = { status: st, updated_at: new Date().toISOString() };
    if (st === "ready") set.ready_at = new Date().toISOString(); if (st === "picked") set.picked_at = new Date().toISOString();
    await sb(URL_, KEY, "orders?id=eq." + encodeURIComponent(o.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(set) });
    if (st === "ready" && !o.ready_at) await sendOrderEmail(Object.assign({}, o, { brand: brand, replyTo: cfg.email || "", blog: blogId, address: cfg.address || "", phone: cfg.phone || "" }), "ready");
    return json(res, 200, { ok: true, status: st });
  }
  if (action === "packList") {
    const g = await sb(URL_, KEY, "client_packs?blog_id=eq." + encodeURIComponent(blogId) + "&select=id,code,pack_name,sessions,left,amount,status,items,buyer_name,buyer_email,buyer_phone,expires_at,created_at,log&order=created_at.desc&limit=500");
    if (g.ok && cfg.ui === "v2") { await packSync(URL_, KEY, blogId, g.data); const u = await packUses(URL_, KEY, blogId, g.data); g.data.forEach(function (p) { p.uses = u[p.id]; p.link = packUrl(p.id, blogId); }); }
    return json(res, 200, { ok: true, packs: g.ok ? g.data : [] });
  }
  if (action === "packUse") {
    // décompte manuel ; avec resaId, le RDV existant passe en « réglé par pack » (abonnement payé d'avance)
    const resaId = String(b.resaId || "").trim();
    const u = await usePack(String(b.code || ""), 1, resaId || null, String(b.service || b.note || "au salon"));
    if (!u) return json(res, 400, { error: "Pack introuvable, épuisé ou expiré" });
    if (resaId) {
      const rr = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(resaId) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=id,pack_uses");
      const x = rr.ok && Array.isArray(rr.data) && rr.data[0];
      if (x) await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(resaId), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ pay_status: "pack", pack_code: String(b.code || "").toUpperCase().replace(/\s+/g, ""), pack_uses: (parseInt(x.pack_uses, 10) || 0) + 1 }) });
    }
    return json(res, 200, Object.assign({ ok: true }, u));
  }
  if (action === "packSell") {
    // pack vendu au salon (encaissé à la caisse) : même code / même e-mail que l'achat en ligne, séances décomptées pareil
    let pk = (Array.isArray(cfg.packs) ? cfg.packs : []).filter(function (p) { return p && String(p.id) === String(b.packId || ""); })[0];
    // « Autre » : soin, traitement ou produit payé d'avance, hors packs définis (date d'achat + dates d'utilisation gardées dans log)
    if (!pk && b.custom) { const nm = String(b.custom).trim().slice(0, 80); if (!nm) return json(res, 400, { error: "Indique la désignation" }); pk = { id: "custom", name: nm, sessions: Math.min(50, Math.max(1, parseInt(b.qty, 10) || 1)), price: 0, months: 12, items: [] }; }
    if (!pk) return json(res, 400, { error: "Pack introuvable" });
    const email = String(b.email || "").trim(); if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: "E-mail invalide" });
    const sessions = Math.max(1, parseInt(pk.sessions, 10) || 1), months = Math.min(36, Math.max(1, parseInt(b.months, 10) || parseInt(pk.months, 10) || 12));
    const amt = b.amount !== undefined && b.amount !== "" ? Math.round((parseFloat(b.amount) || 0) * 100) : (parseInt(pk.price, 10) || 0) * 100;
    const lang = b.packLang === "en" || b.packLang === "fr" ? b.packLang : (cfg.lang === "en" ? "en" : "fr");
    const row = { blog_id: blogId, code: giftCode(), pack_id: String(pk.id), pack_name: pk.name || "Pack", sessions: sessions, left: sessions, amount: amt, currency: "chf", status: "active", buyer_name: String(b.buyer || "").slice(0, 80), buyer_email: email, buyer_phone: String(b.phone || "").slice(0, 40), items: Array.isArray(pk.items) ? pk.items : [], lang: lang, stripe_session: null, stripe_pi: null, expires_at: new Date(Date.now() + months * 30.5 * 86400000).toISOString(), log: [{ at: new Date().toISOString(), ev: "sold", via: String(b.via || "salon").slice(0, 30) }] };
    let ins = await sb(URL_, KEY, "client_packs", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    if (!ins.ok) { row.code = giftCode(); ins = await sb(URL_, KEY, "client_packs", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) }); }
    const x = ins.ok && Array.isArray(ins.data) && ins.data[0]; if (!x) return json(res, 500, { error: "Pack non créé" });
    let mailed = false;
    if (email) { try { mailed = !!(await sendPackEmail(Object.assign({}, row, { id: ins.data && ins.data[0] && ins.data[0].id, brand: brand, replyTo: cfg.email || "", blog: blogId }))); } catch (e) { mailed = false; } }
    return json(res, 200, { ok: true, pack: x, mailed: mailed });
  }
  if (action === "packSend") {
    // la gérante envoie à la cliente le lien de suivi de son pack
    const r = await sb(URL_, KEY, "client_packs?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*"), p = r.ok && Array.isArray(r.data) && r.data[0];
    if (!p) return json(res, 404, { error: "Pack introuvable" }); if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(p.buyer_email || "").trim())) return json(res, 400, { error: "Pas d'e-mail sur ce pack : copie le lien et envoie-le par message." });
    const ok = await sendPackEmail(Object.assign({}, p, { brand: brand, replyTo: cfg.email || "", blog: blogId, follow: true })); if (!ok) return json(res, 502, { error: "E-mail non envoyé, réessaie" });
    return json(res, 200, { ok: true, to: p.buyer_email });
  }
  if (action === "packBack") {
    // RDV annulé ou supprimé par le salon : ses séances reviennent sur le(s) pack(s), une seule fois
    const resaId = String(b.resaId || "").trim(); if (!/^[0-9a-f-]{36}$/i.test(resaId)) return json(res, 400, { error: "RDV invalide" });
    const g = await sb(URL_, KEY, "client_packs?blog_id=eq." + encodeURIComponent(blogId) + "&log=cs." + encodeURIComponent(JSON.stringify([{ resa: resaId }])) + "&select=*");
    if (!g.ok) return json(res, 502, { error: "Pack illisible, réessaie" });
    let back = 0; const packs = [];
    // la gérante garde la séance décomptée (annulation tardive) : noté dans le journal, plus jamais rendue d'office
    if (b.keep) { for (const pk of (Array.isArray(g.data) ? g.data : [])) await sb(URL_, KEY, "client_packs?id=eq." + encodeURIComponent(pk.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ log: (Array.isArray(pk.log) ? pk.log : []).concat([{ at: new Date().toISOString(), ev: "kept", resa: resaId }]) }) }); return json(res, 200, { ok: true, back: 0, kept: true }); }
    for (const pk of (Array.isArray(g.data) ? g.data : [])) { const n = await packGiveBack(URL_, KEY, pk, [resaId]); if (n) { back += n; packs.push({ code: pk.code, name: pk.pack_name, left: pk.left, sessions: pk.sessions }); } }
    if (back) await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(resaId) + "&blog_id=eq." + encodeURIComponent(blogId), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ pack_uses: 0 }) });
    return json(res, 200, { ok: true, back: back, packs: packs });
  }
  if (action === "packCreate") {
    // nouveau pack depuis le rendez-vous ou la caisse : ajouté au catalogue sans passer par la Configuration
    const it = (await carteItems()).filter(function (x) { return x && nkey(x.name) === nkey(b.service); })[0]; if (!it) return json(res, 400, { error: "Choisis un soin de la carte" });
    const n = parseInt(b.sessions, 10) || 0, pr = Math.round(parseFloat(b.price) || 0), mo = parseInt(b.months, 10) || 12;
    if (n < 1 || n > 50) return json(res, 400, { error: "Nombre de séances : entre 1 et 50" });
    if (pr < 1 || pr > 20000) return json(res, 400, { error: "Indique le prix du pack" });
    const pack = { id: "pk" + Date.now().toString(36), name: (String(b.name || "").trim() || it.name + " ×" + n).slice(0, 80), sessions: n, price: pr, months: Math.min(36, Math.max(1, mo)), items: [it.name], off: !b.online };
    const u = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(blogId), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ data: Object.assign({}, cfg, { packs: (Array.isArray(cfg.packs) ? cfg.packs : []).concat([pack]) }) }) });
    if (!u.ok) return json(res, 502, { error: "Pack non enregistré" });
    return json(res, 200, { ok: true, pack: pack });
  }
  if (action === "packVoid") {
    const r = await sb(URL_, KEY, "client_packs?blog_id=eq." + encodeURIComponent(blogId) + "&code=eq." + encodeURIComponent(String(b.code || "").toUpperCase()), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "void", updated_at: new Date().toISOString() }) });
    return json(res, 200, { ok: r.ok });
  }
  // ---------- Dossiers sur mesure : fiche, demandes de paiement, confirmation ----------
  if (action === "bespokeSave" || action === "bespokeRequest" || action === "bespokeEmail" || action === "bespokeCancelRequest") {
    const xr = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const x = xr.ok && Array.isArray(xr.data) && xr.data[0];
    if (!x) return json(res, 404, { error: "Réservation introuvable" });
    const cur = (x.bespoke && typeof x.bespoke === "object") ? x.bespoke : {};
    const s2 = function (v, n) { return String(v == null ? "" : v).slice(0, n || 300); };
    if (action === "bespokeSave") {
      const d = b.data || {};
      const nb = Object.assign({}, cur, {
        title: s2(d.title, 120), lang: d.lang === "en" ? "en" : "fr", total: Math.max(0, Math.round((parseFloat(d.total) || 0) * 100)),
        itin: { hotel: s2(d.hotel, 200), checkin: s2(d.checkin, 120), limo: s2(d.limo, 300), dinner: s2(d.dinner, 300), extra: s2(d.extra, 1500) },
        terms: s2(d.terms, 1000), internal: s2(d.internal, 1500),
        check: { hotel: !!(d.check && d.check.hotel), limo: !!(d.check && d.check.limo), dinner: !!(d.check && d.check.dinner), extra: !!(d.check && d.check.extra) },
        requests: Array.isArray(cur.requests) ? cur.requests : [], updated_at: new Date().toISOString()
      });
      const u = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(x.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ bespoke: nb }) });
      return json(res, u.ok ? 200 : 500, u.ok ? { ok: true, bespoke: bespokePublic(nb, x.id, blogId) } : { error: "Enregistrement impossible" });
    }
    if (action === "bespokeRequest") {
      const amt = Math.round((parseFloat(b.amount) || 0) * 100);
      if (!(amt >= 100) || amt > 2000000) return json(res, 400, { error: "Montant invalide" });
      const reqs = (Array.isArray(cur.requests) ? cur.requests : []).slice();
      const rq = { id: "q" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex"), label: s2(b.label || "Paiement", 80), amount: amt, status: "open", created_at: new Date().toISOString() };
      reqs.push(rq);
      const nb = Object.assign({}, cur, { requests: reqs });
      const u = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(x.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ bespoke: nb }) });
      if (!u.ok) return json(res, 500, { error: "Enregistrement impossible" });
      return json(res, 200, { ok: true, request: Object.assign({}, rq, { url: bespokeUrl(x.id, rq.id, blogId) }), bespoke: bespokePublic(nb, x.id, blogId) });
    }
    if (action === "bespokeCancelRequest") {
      const reqs = (Array.isArray(cur.requests) ? cur.requests : []).map(function (z) { return z && z.id === String(b.req) && z.status === "open" ? Object.assign({}, z, { status: "void" }) : z; });
      const nb = Object.assign({}, cur, { requests: reqs });
      await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(x.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ bespoke: nb }) });
      return json(res, 200, { ok: true, bespoke: bespokePublic(nb, x.id, blogId) });
    }
    // bespokeEmail : confirmation personnalisée à la cliente (+ copie à l'institut)
    if (!x.email) return json(res, 400, { error: "Pas d'e-mail pour cette réservation." });
    const ok = await sendBespokeEmail(Object.assign({}, x, { bespoke: cur }), { brand: brand, replyTo: cfg.email || "", ownerEmail: b.copy === false ? "" : (cfg.email || ""), phone: cfg.phone || "", address: cfg.address || "", tz: cfg.tz || "Europe/Zurich", blog: blogId, theme: await siteTheme(URL_, KEY, blogId) }, "confirm");
    if (ok) await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(x.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ bespoke: Object.assign({}, cur, { sent_at: new Date().toISOString() }) }) });
    return json(res, ok ? 200 : 502, ok ? { ok: true } : { error: "Envoi impossible" });
  }
  if (action === "bespokeGet") {
    const xr = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=id,bespoke");
    const x = xr.ok && Array.isArray(xr.data) && xr.data[0]; if (!x) return json(res, 404, { error: "Réservation introuvable" });
    return json(res, 200, { ok: true, bespoke: bespokePublic(x.bespoke || {}, x.id, blogId) });
  }
  // ---------- Privilege Club : gestion des membres ----------
  const ownerCtx = { brand: brand, replyTo: cfg.email || "", ownerEmail: cfg.email || "", ownerLang: cfg.ownerLang === "en" ? "en" : "fr", blog: blogId, terms: String(cfg.clubTerms || ""), phone: cfg.phone || "" };
  if (action === "memberList") {
    const g = await sb(URL_, KEY, "members?blog_id=eq." + encodeURIComponent(blogId) + "&select=id,number,club_id,club_name,price,name,email,phone,status,pay_mode,period_start,period_end,min_until,cancel_at,incl,pct,pct_products,notes,log,created_at,birthday&order=created_at.desc&limit=500");
    const list = (g.ok ? g.data : []).map(function (m) { const c0 = CLUBS.filter(function (c) { return String(c.id) === String(m.club_id); })[0]; return Object.assign({}, m, { prio: !!(c0 && c0.priority), card: BASE_URL + "/membre.html?b=" + encodeURIComponent(blogId) + "&m=" + encodeURIComponent(memberTokMake(m.id, blogId)) }); });
    return json(res, 200, { ok: true, members: list });
  }
  if (action === "memberAdd") {
    // Adhésion au salon : paiement manuel (virement / TWINT) ; le mois en cours démarre aujourd'hui (ou à la date donnée)
    const cl = CLUBS.filter(function (c) { return String(c.id) === String(b.clubId); }).map(pubClub)[0];
    if (!cl) return json(res, 400, { error: "Club introuvable" });
    const email = String(b.email || "").trim(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: "E-mail valide requis" });
    const start = /^\d{4}-\d{2}-\d{2}$/.test(String(b.start || "")) ? new Date(b.start + "T12:00:00Z") : new Date();
    // Transfert (ex. Salonkee) : date d'adhésion d'origine → ancienneté et engagement minimum conservés
    const since = /^\d{4}-\d{2}-\d{2}$/.test(String(b.since || "")) ? new Date(b.since + "T12:00:00Z") : null;
    if (since && since > start) return json(res, 400, { error: "« Membre depuis » doit être avant le début du mois en cours" });
    const mb = await createMember(URL_, KEY, blogId, { since: since, club: cl, name: String(b.name || "").slice(0, 80), email: email, phone: String(b.phone || "").slice(0, 40), birthday: bdayNorm(b.birthday), lang: (b.memberLang === "en" || b.memberLang === "fr" ? b.memberLang : (cfg.lang === "en" ? "en" : "fr")), pay_mode: "manual", start: start, via: String(b.via || "manuel"), paid: b.paid !== false });
    if (!mb) return json(res, 500, { error: "Membre non créé" });
    await sendClubEmails(Object.assign({}, mb, ownerCtx), "welcome");
    return json(res, 200, { ok: true, member: mb });
  }
  if (action === "memberPay") {
    // Paiement manuel reçu (virement / TWINT) → nouveau mois d'abonnement
    const r = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const mb = r.ok && Array.isArray(r.data) && r.data[0]; if (!mb) return json(res, 404, { error: "Membre introuvable" });
    const cl = CLUBS.filter(function (c) { return String(c.id) === String(mb.club_id); }).map(pubClub)[0];
    const ps = mb.period_end && new Date(mb.period_end) > new Date() ? new Date(mb.period_end) : new Date();
    const pe = new Date(ps); pe.setMonth(pe.getMonth() + 1);
    const set = rollPeriod(mb, cl, ps, pe, String(b.via || "virement"), mb.price || (cl ? cl.price * 100 : 0));
    const u = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(mb.id), { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(set) });
    return json(res, 200, { ok: u.ok, member: u.ok && u.data && u.data[0] });
  }
  if (action === "memberUse") {
    // Une inclusion consommée au salon
    const r = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const mb = r.ok && Array.isArray(r.data) && r.data[0]; if (!mb) return json(res, 404, { error: "Membre introuvable" });
    const u = useInclusion(mb, String(b.name || ""), String(b.note || "au salon"));
    if (!u) return json(res, 400, { error: "Rien à décompter pour ce soin ce mois-ci" });
    const w = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(mb.id), { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(u) });
    return json(res, 200, { ok: w.ok, member: w.ok && w.data && w.data[0] });
  }
  if (action === "memberCancel") {
    // Résiliation : date de fin (après l'engagement minimum + préavis) ; Stripe : cancel_at sur l'abonnement
    const r = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const mb = r.ok && Array.isArray(r.data) && r.data[0]; if (!mb) return json(res, 404, { error: "Membre introuvable" });
    const at = /^\d{4}-\d{2}-\d{2}$/.test(String(b.at || "")) ? new Date(b.at + "T23:59:59Z") : null;
    if (!at) return json(res, 400, { error: "Date de fin requise" });
    if (mb.pay_mode === "stripe" && mb.stripe_sub) {
      const r2 = await S.call("POST", "/v1/subscriptions/" + encodeURIComponent(mb.stripe_sub), { cancel_at: Math.floor(at.getTime() / 1000) }, { account: ACCT });
      if (!r2.ok) return json(res, 502, { error: S.errMsg(r2) });
    }
    const set = { cancel_at: at.toISOString(), status: at <= new Date() ? "ended" : mb.status, updated_at: new Date().toISOString(), log: (Array.isArray(mb.log) ? mb.log : []).concat([{ at: new Date().toISOString(), ev: "cancel", until: at.toISOString() }]) };
    const u = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(mb.id), { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(set) });
    return json(res, 200, { ok: u.ok, member: u.ok && u.data && u.data[0] });
  }
  if (action === "memberNote") {
    const u = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(Object.assign(b.birthday !== undefined ? { birthday: bdayNorm(b.birthday) } : {}, b.notes !== undefined || b.birthday === undefined ? { notes: String(b.notes || "").slice(0, 1000) } : {}, { updated_at: new Date().toISOString() })) });
    return json(res, 200, { ok: u.ok });
  }
  if (action === "memberCard") {
    // Renvoyer l'e-mail de bienvenue / carte
    const r = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const mb = r.ok && Array.isArray(r.data) && r.data[0]; if (!mb) return json(res, 404, { error: "Membre introuvable" });
    const ok = await sendClubEmails(Object.assign({}, mb, ownerCtx, { ownerEmail: "" }), "welcome");
    return json(res, 200, { ok: ok });
  }
  if (action === "giftList") {
    const g = await sb(URL_, KEY, "gift_cards?blog_id=eq." + encodeURIComponent(blogId) + "&select=id,code,amount,balance,status,buyer_name,buyer_email,to_name,to_email,expires_at,created_at,service,via&order=created_at.desc&limit=500");
    return json(res, 200, { ok: true, cards: (g.ok ? g.data : []).map(function (x) { return Object.assign({}, x, { bon: bonUrl(x.id, blogId) }); }) });
  }
  if (action === "giftAdd") {
    // carte cadeau vendue au salon (encaissée à la caisse) : montant libre ou soin de la carte ; bon imprimable + e-mail optionnel
    let amt = Math.round((parseFloat(b.amount) || 0) * 100), service = "";
    if (b.service) { const d = giftable(await carteItems()).filter(function (x) { return nkey(x.name) === nkey(b.service); })[0]; if (!d) return json(res, 400, { error: "Soin introuvable (ou sans prix)" }); amt = S.cents(d.price); service = d.name; }
    if (!(amt > 0) || amt > 500000) return json(res, 400, { error: "Montant invalide" });
    const email = String(b.email || "").trim(); if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: "E-mail invalide" });
    const months = Math.min(36, Math.max(1, parseInt(b.months, 10) || 12));
    const row = { blog_id: blogId, code: giftCode(), amount: amt, balance: amt, currency: "chf", status: "active", buyer_name: String(b.buyer || "").slice(0, 80), buyer_email: email, to_name: String(b.to || "").slice(0, 80), to_email: "", message: String(b.message || "").slice(0, 300), service: service || null, via: String(b.via || "salon").slice(0, 30), lang: b.giftLang === "en" || b.giftLang === "fr" ? b.giftLang : (cfg.lang === "en" ? "en" : "fr"), expires_at: new Date(Date.now() + months * 30.44 * 86400000).toISOString() };
    let ins = await sb(URL_, KEY, "gift_cards", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    if (!ins.ok) { row.code = giftCode(); ins = await sb(URL_, KEY, "gift_cards", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) }); }
    const x = ins.ok && Array.isArray(ins.data) && ins.data[0]; if (!x) return json(res, 500, { error: "Carte non créée" });
    const bon = bonUrl(x.id, blogId);
    if (email) await sendGiftEmails(Object.assign({}, row, { brand: brand, replyTo: cfg.email || "", blog: blogId, bon: bon, theme: await siteTheme(URL_, KEY, blogId), tier: service ? null : tierFor(cfg, amt) }));
    return json(res, 200, { ok: true, card: Object.assign({}, x, { bon: bon }) });
  }
  // ---------- Caisse (tickets au comptoir) : prix recalculés ici, effets appliqués une seule fois ----------
  async function staffRows() { const r = await sb(URL_, KEY, "resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&select=id,name,active&order=sort.asc"); return r.ok && Array.isArray(r.data) ? r.data.map(function (x) { return { id: String(x.id), name: x.name, active: x.active !== false }; }) : []; }
  // RDV à encaisser : existe, pas déjà réglé ; pour une praticienne : le sien, aujourd'hui, non annulé
  async function saleResa(id) {
    id = String(id || "").trim();
    const r = id ? await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(id) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*") : null;
    const x = r && r.ok && Array.isArray(r.data) && r.data[0];
    if (!x) return ME ? { code: 403, error: "Rendez-vous introuvable" } : { x: null };
    if (ME) {
      if (x.staff_pending || [x.staff_id, x.staff2_id].map(String).indexOf(ME.id) < 0) return { code: 403, error: "Ce rendez-vous n'est pas le tien" };
      if (x.status === "cancelled" || x.status === "noshow") return { code: 400, error: "Ce rendez-vous est annulé" };
      if (Date.parse(x.date_time) > Date.now() + 18 * 36e5) return { code: 400, error: "Ce rendez-vous n'est pas aujourd'hui" };
    }
    if (["paid", "pack", "voucher"].indexOf(x.pay_status || "") >= 0) return { code: 400, error: "Ce rendez-vous est déjà réglé" };
    return { x: x };
  }
  // un QR resté ouvert pour ce RDV : payé → on s'arrête ; sinon annulé avant d'encaisser autrement
  async function saleOpenQr(resaId) {
    const r = await sb(URL_, KEY, "sales?blog_id=eq." + encodeURIComponent(blogId) + "&resa_id=eq." + encodeURIComponent(resaId) + "&status=eq.pending&select=*");
    for (const o of (r.ok && Array.isArray(r.data) ? r.data : [])) {
      if (o.stripe_session && ACCT) {
        const cs = await S.call("GET", "/v1/checkout/sessions/" + encodeURIComponent(o.stripe_session), null, { account: ACCT });
        if (cs.ok && cs.data.payment_status === "paid") { await finalize(URL_, KEY, ACCT, cs.data); return "La cliente vient de payer par QR"; }
        await S.call("POST", "/v1/checkout/sessions/" + encodeURIComponent(o.stripe_session) + "/expire", {}, { account: ACCT });
      }
      await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(o.id) + "&status=eq.pending", { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelled", updated_at: new Date().toISOString() }) });
    }
    return "";
  }
  function saleCredits(x) {
    if (!x || ["paid", "pack", "member", "voucher"].indexOf(x.pay_status || "") >= 0) return [];
    const n = function (v) { return Math.max(0, parseInt(v, 10) || 0); }, out = [];
    const add = function (name, v) { if (v > 0) out.push({ k: "credit", name: name, unit: -v }); };
    if (x.pay_status === "deposit") add("Acompte déjà payé", n(x.pay_amount) - n(x.refund_amount));
    add("Carte cadeau déjà utilisée", n(x.gift_amount)); add("Code promo" + (x.promo_code ? " " + x.promo_code : ""), n(x.promo_amount)); add("Remise Privilege Club", n(x.member_off));
    return out;
  }
  function clientPacks(rows, x) {
    const em = nkey(x.email), nm = nkey(x.name);
    return (rows || []).filter(function (p) { return p.status === "active" && p.left > 0 && !(p.expires_at && Date.parse(p.expires_at) < Date.now()) && ((em && nkey(p.buyer_email) === em) || (nm && nkey(p.buyer_name) === nm)); });
  }
  async function packsOf(x) { const g = await sb(URL_, KEY, "client_packs?blog_id=eq." + encodeURIComponent(blogId) + "&status=eq.active&select=*&limit=1000"); return clientPacks(g.ok && Array.isArray(g.data) ? g.data : [], x); }
  // qui a fait quoi : soin du RDV → ses praticiennes (duo : les deux) ; soin ajouté par une praticienne → elle ; pack, produit, carte, abonnement → qui encaisse
  function attribute(lines, x, ticketStaff) {
    const rs = x && !x.staff_pending ? [x.staff_id, x.staff2_id].filter(Boolean).map(String) : [], base = ticketStaff.length ? ticketStaff : rs;
    const own = x ? String(x.service || "").split(" + ").map(nkey) : [];
    return lines.map(function (l) {
      const o = Object.assign({}, l);
      if (l.k === "svc" || l.k === "use" || l.k === "free" || l.k === "credit") o.staff = ME && l.k === "svc" && own.indexOf(nkey(l.ref)) < 0 ? [ME.id] : base;
      else { if (l.first) o.staff = base; if (ME) o.by = ME.id; }
      return o;
    });
  }
  // journée : total encaissé + ce que chaque praticienne a fait (duo partagé en deux), RDV réglés en ligne compris, RDV restant à encaisser
  async function dayReport(from, to) {
    const rg = "&created_at=gte." + encodeURIComponent(from) + "&created_at=lt." + encodeURIComponent(to);
    const g = await sb(URL_, KEY, "sales?blog_id=eq." + encodeURIComponent(blogId) + rg + "&select=*&order=created_at.desc&limit=500");
    const list = g.ok && Array.isArray(g.data) ? g.data : [], st = await staffRows();
    const rr = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blogId) + "&date_time=gte." + encodeURIComponent(from) + "&date_time=lt." + encodeURIComponent(to) + "&select=*&order=date_time.asc&limit=500");
    const resas = (rr.ok && Array.isArray(rr.data) ? rr.data : []).filter(function (x) { return ["cancelled", "noshow", "awaiting_payment"].indexOf(x.status || "") < 0; });
    const totals = { cash: 0, twint: 0, card: 0, free: 0, stripe_qr: 0, pack: 0, all: 0, count: 0 }, S0 = {}, RS = {};
    const box = function (id) { id = id && st.some(function (s) { return s.id === id; }) ? id : ""; return S0[id] = S0[id] || { id: id || null, name: id ? st.filter(function (s) { return s.id === id; })[0].name : "", total: 0, done: 0, methods: {}, items: [] }; };
    const perf = function (x) { return x && !x.staff_pending ? [x.staff_id, x.staff2_id].filter(Boolean).map(String) : []; };
    resas.forEach(function (x) { RS[x.id] = x; }); const sold = {};
    list.forEach(function (x) {
      if (x.status !== "paid") return; const fr = x.method === "free";
      totals[x.method] = (totals[x.method] || 0) + (x.total || 0); if (!fr) totals.all += (x.total || 0); totals.count++; if (x.resa_id) sold[x.resa_id] = 1;
      const put = function (ids, name, amt, k, done, tag) { const L1 = ids.length ? ids : [""], n = L1.length, part = Math.trunc(amt / n); L1.forEach(function (id, i) { const a = i ? part : amt - part * (n - 1), o = box(id); if (!fr) { o.total += a; if (a) o.methods[x.method] = (o.methods[x.method] || 0) + a; } if (done) o.done++; o.items.push({ name: name, amount: fr ? 0 : a, client: x.client_name || "", at: x.paid_at || x.created_at, method: x.method, k: k, tag: fr ? "free" : (tag || ""), duo: n > 1 }); }); };
      (x.lines || []).forEach(function (l) {
        const doer = l.staff || (x.resa_id ? perf(RS[x.resa_id]) : []), isSvc = l.k === "svc" || l.k === "use" || l.k === "free" || l.k === "credit";
        put(isSvc ? doer : (l.by ? [l.by] : [""]), (l.q > 1 ? l.q + "× " : "") + l.name, l.total != null ? l.total : (l.unit || 0) * (l.q || 1), l.k, l.k === "svc" || l.k === "use", l.k === "use" ? "pack" : "");
        if (l.first) put(doer, l.first, 0, "first", true, l.k === "club" ? "member" : "pack");
      });
    });
    const open = [];
    resas.forEach(function (x) {
      if (sold[x.id] || Date.parse(x.date_time) > Date.now()) return; const ps = x.pay_status || "";
      if (["paid", "pack", "member", "voucher"].indexOf(ps) >= 0) { const who = perf(x); (who.length ? who : [""]).forEach(function (id) { const o = box(id); o.done++; o.items.push({ name: x.service || "", amount: 0, client: x.name || "", at: x.date_time, method: "", k: "done", tag: ps, duo: who.length > 1 }); }); }
      else open.push({ id: x.id, client: x.name || "", service: x.service || "", at: x.date_time, staff: perf(x) });
    });
    const order = st.map(function (s) { return s.id; }), byStaff = Object.keys(S0).map(function (k) { S0[k].items.sort(function (a, c) { return a.at < c.at ? -1 : 1; }); return S0[k]; }).sort(function (a, c) { return (a.id ? order.indexOf(a.id) : 999) - (c.id ? order.indexOf(c.id) : 999); });
    open.forEach(function (o) { o.names = o.staff.map(function (id) { return (st.filter(function (s) { return s.id === id; })[0] || {}).name; }).filter(Boolean).join(" + "); });
    return { list: list, totals: totals, byStaff: byStaff, open: open };
  }
  if (action === "staffTill") {
    const R = await saleResa(b.resaId); if (R.error) return json(res, R.code, { error: R.error }); const x = R.x, carte = await carteItems();
    const names = String(x.service || "").split(" + ").map(function (n) { return n.trim(); }).filter(Boolean), lines = [], noPrice = [];
    names.forEach(function (n) { const d = carte.filter(function (c) { return c && nkey(c.name) === nkey(n); })[0], c = d ? S.cents(d.price) : null; if (d && c) lines.push({ k: "svc", ref: d.name, name: d.name, unit: c }); else noPrice.push(n); });
    const em = nkey(x.email), mr = em ? await sb(URL_, KEY, "members?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.ended&select=email,club_name&limit=5000") : null;
    const mb = mr && mr.ok && Array.isArray(mr.data) ? mr.data.filter(function (m) { return nkey(m.email) === em; })[0] : null;
    return json(res, 200, { ok: true, client: x.name || "", hasEmail: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(x.email || "").trim()), at: x.date_time, lines: lines, noPrice: noPrice, credits: saleCredits(x), member: mb ? mb.club_name : "",
      packs: (await packsOf(x)).map(function (p) { return { id: String(p.id), name: p.pack_name, left: p.left, sessions: p.sessions, items: Array.isArray(p.items) ? p.items : [] }; }), qr: ENABLED,
      catalog: { svc: carte.filter(function (d) { return d && d.name && !d.off && S.cents(d.price) > 0; }).map(function (d) { return { name: d.name, menu: d.menu || "", unit: S.cents(d.price) }; }), packs: PACKS.filter(function (p) { return !p.off && parseInt(p.price, 10) > 0; }).map(pubPack), clubs: ENABLED ? CLUBS.filter(function (c) { return !c.off && parseInt(c.price, 10) > 0; }).map(pubClub) : [], products: PRODUCTS.filter(function (p) { return !p.off && parseInt(p.price, 10) > 0; }).map(pubProduct) } });
  }
  if (action === "staffDay") {
    const f = Date.parse(b.from), t = Date.parse(b.to); if (isNaN(f) || isNaN(t) || t <= f || t - f > 2 * 864e5) return json(res, 400, { error: "Jour invalide" });
    const D = await dayReport(new Date(f).toISOString(), new Date(t).toISOString()), m = D.byStaff.filter(function (x) { return x.id === ME.id; })[0] || { id: ME.id, name: ME.name, total: 0, done: 0, methods: {}, items: [] };
    return json(res, 200, { ok: true, me: m, open: D.open.filter(function (o) { return o.staff.indexOf(ME.id) >= 0; }).map(function (o) { return { id: o.id, client: o.client, service: o.service, at: o.at }; }) });
  }
  async function salePrice(lines, x) {
    const L0 = Array.isArray(lines) ? lines.slice(0, 40) : [];
    if (!L0.length) return { error: "Ticket vide" };
    const carte = await carteItems(); const out = []; let total = 0;
    for (const l of L0) {
      const k = String(l && l.k || ""), q = Math.min(99, Math.max(1, parseInt(l && l.q, 10) || 1));
      let name = "", unit = 0, first = "", ref = String(l && l.ref || "");
      if (k === "svc") { const d = carte.filter(function (x) { return x && nkey(x.name) === nkey(ref); })[0]; const c = d ? S.cents(d.price) : null; if (!d || c == null) return { error: "Soin introuvable ou sans prix : " + ref }; name = d.name; unit = c; }
      else if (k === "pack") { const p = PACKS.filter(function (x) { return String(x.id) === ref && !(ME && x.off); })[0]; if (!p) return { error: "Pack introuvable" }; name = p.name; unit = (parseInt(p.price, 10) || 0) * 100;
        // 1re séance faite tout de suite (RDV créé avec le pack ou soin déjà sur le ticket) : décomptée au paiement
        const fs = String(l.first || "").trim(); if (fs) { const its = Array.isArray(p.items) ? p.items : []; if (its.length ? !its.some(function (n) { return nkey(n) === nkey(fs); }) : !carte.some(function (x) { return x && nkey(x.name) === nkey(fs); })) return { error: "Ce soin n'est pas inclus dans le pack : " + fs }; first = fs.slice(0, 120); } }
      else if (k === "gift") { const a = Math.round((parseFloat(l.amount) || 0) * 100); if (!(a >= 100) || a > 500000) return { error: "Montant de carte cadeau invalide" }; name = "Carte cadeau"; unit = a; }
      else if (k === "prod") { const p = PRODUCTS.filter(function (x) { return String(x.id) === ref; })[0]; if (!p) return { error: "Produit introuvable" }; name = p.name; unit = (parseInt(p.price, 10) || 0) * 100; }
      else if (k === "free") { if (ME) return { code: 403, error: "Montant libre : réservé à la responsable" }; const a = Math.round((parseFloat(l.amount) || 0) * 100); if (!(a > 0) || a > 1000000) return { error: "Montant invalide" }; name = String(l.label || "Montant libre").slice(0, 80); unit = a; }
      else if (k === "use") { let pk = null; if (ME) pk = (await packsOf(x || {})).filter(function (p) { return String(p.id) === ref; })[0] || null; else pk = await packRow(ref); if (!pk) return { error: "Pack introuvable, épuisé ou expiré" + (ME ? "" : " : " + ref) }; if (q > pk.left) return { error: "Plus assez de séances sur ce pack" }; const sv = l.svc ? carte.filter(function (c) { return c && nkey(c.name) === nkey(l.svc); })[0] : null; name = sv ? sv.name + " · séance " + pk.pack_name : "Séance · " + pk.pack_name; unit = 0; ref = pk.code; }
      else return { error: "Ligne inconnue" };
      out.push(Object.assign({ k: k, ref: ref, name: name, q: q, unit: unit, total: unit * q }, first ? { first: first } : {})); total += unit * q;
    }
    // déjà payé ou accordé à la réservation (acompte, promo, remise) : déduit du ticket, jamais sous zéro
    saleCredits(x).forEach(function (c) { const v = Math.min(total, -c.unit); if (v > 0) { out.push({ k: "credit", ref: "", name: c.name, q: 1, unit: -v, total: -v }); total -= v; } });
    return { lines: out, total: total };
  }
  if (action === "saleCreate") {
    const method = String(b.method || "");
    if (["cash", "twint", "card", "free", "stripe_qr", "pack"].indexOf(method) < 0) return json(res, 400, { error: "Moyen de paiement inconnu" });
    if (ME && method === "free") return json(res, 403, { error: "« Offert » : réservé à la responsable" });
    const R = await saleResa(b.resaId); if (R.error) return json(res, R.code, { error: R.error }); const x = R.x, resaId = x ? x.id : null;
    const pr = await salePrice(b.lines, x); if (pr.error) return json(res, pr.code || 400, { error: pr.error });
    if (b.expect != null && Math.round(+b.expect) !== pr.total) return json(res, 409, { code: "price", total: pr.total, error: "Le total a changé : " + S.chf(pr.total) + ". Vérifie le ticket." });
    const known = await staffRows(), ts = ME ? [] : (Array.isArray(b.staff) ? b.staff : []).map(String).filter(function (id) { return known.some(function (s) { return s.id === id; }); }).slice(0, 2);
    pr.lines = attribute(pr.lines, x, ts);
    // praticienne : la cliente est celle du RDV (elle peut seulement compléter un e-mail manquant)
    const cl = ME ? { name: x.name, email: String(x.email || "").trim() || b.email, phone: x.phone } : (b.client || {}), cname = String(cl.name || "").trim().slice(0, 80), cemail = String(cl.email || "").trim().slice(0, 120), cphone = String(cl.phone || "").trim().slice(0, 40);
    if (cemail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cemail)) return json(res, 400, { error: "E-mail invalide" });
    if (!cname && pr.lines.some(function (l) { return l.k === "pack" || l.k === "gift" || l.k === "use"; })) return json(res, 400, { error: "Choisis ou crée une cliente (pack, carte cadeau ou séance)" });
    let m2 = method; if (pr.total === 0) m2 = pr.lines.some(function (l) { return l.k === "use"; }) ? "pack" : "free"; else if (method === "pack") return json(res, 400, { error: "Choisis un moyen de paiement" });
    if (resaId) { const oq = await saleOpenQr(resaId); if (oq) return json(res, 400, { error: oq, paid: true }); }
    if (m2 === "stripe_qr" && (!ENABLED || !ACCT)) return json(res, 400, { error: "Stripe n'est pas connecté pour cet institut." });
    const now = new Date().toISOString();
    const row = { blog_id: blogId, number: saleNumber(), client_name: cname || null, client_email: cemail || null, client_phone: cphone || null, lines: pr.lines, total: pr.total, method: m2, status: m2 === "stripe_qr" ? "pending" : "paid", resa_id: resaId, paid_at: m2 === "stripe_qr" ? null : now, codes: [], created_by: b._email || null, updated_at: now, mail: undefined };
    delete row.mail;
    const ins = await sb(URL_, KEY, "sales", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    const sale = ins.ok && Array.isArray(ins.data) && ins.data[0]; if (!sale) return json(res, 500, { error: "Ticket non enregistré" });
    if (m2 === "stripe_qr") {
      const meta = { kind: "sale", blog: blogId, sale: sale.id, mail: b.mail ? "1" : "0", lang: lang };
      const back = BASE_URL + "/merci.html?b=" + encodeURIComponent(blogId);
      const ss = await S.call("POST", "/v1/checkout/sessions", { mode: "payment", locale: lang, metadata: meta, customer_email: cemail || undefined,
        line_items: [{ quantity: 1, price_data: { currency: "chf", unit_amount: pr.total, product_data: { name: (brand + " · " + pr.lines.map(function (l) { return (l.q > 1 ? l.q + "× " : "") + l.name; }).join(", ")).slice(0, 120) } } }],
        payment_intent_data: { metadata: meta, description: (brand + " · ticket " + sale.number).slice(0, 200) },
        success_url: back + "&paid=1", cancel_url: back + "&cancelled=1" }, { account: ACCT });
      if (!ss.ok) { await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(sale.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelled", updated_at: new Date().toISOString() }) }); return json(res, 502, { error: S.errMsg(ss) }); }
      await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(sale.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ stripe_session: ss.data.id }) });
      return json(res, 200, { ok: true, sale: { id: sale.id, number: sale.number, total: sale.total, status: "pending", codes: [] }, url: ss.data.url });
    }
    const fx = await applySale(URL_, KEY, blogId, cfg, sale, { mail: !!b.mail });
    return json(res, 200, { ok: true, sale: { id: sale.id, number: sale.number, total: sale.total, status: "paid", method: m2, codes: ME ? fx.codes.map(function (c) { return c.kind === "use" ? { kind: c.kind, label: c.label } : c; }) : fx.codes } });
  }
  if (action === "clubStart") {
    // Abonnement vendu au salon : QR vers un Checkout Stripe récurrent (la carte de la cliente est débitée chaque mois)
    if (!ENABLED) return json(res, 400, { error: "Stripe n'est pas connecté pour cet institut." });
    const cl = CLUBS.filter(function (c) { return String(c.id) === String(b.clubId); }).map(pubClub)[0]; if (!cl || !(cl.price > 0)) return json(res, 400, { error: "Abonnement introuvable" });
    let x = null; if (ME || b.resaId) { const R = await saleResa(b.resaId); if (R.error) return json(res, R.code, { error: R.error }); x = R.x; }
    const c = ME ? { name: x.name, email: String(x.email || "").trim() || b.email, phone: x.phone } : (b.client || {}), name = String(c.name || "").trim().slice(0, 80), email = String(c.email || "").trim().slice(0, 120), phone = String(c.phone || "").trim().slice(0, 40);
    if (!name) return json(res, 400, { error: "Choisis ou crée une cliente" });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: "L'abonnement demande l'e-mail de la cliente" });
    if (!b.terms) return json(res, 400, { error: "La cliente doit accepter les conditions de l'abonnement" });
    const ex = await sb(URL_, KEY, "members?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.ended&select=number,club_name,email&limit=5000");
    const dup = (ex.ok && Array.isArray(ex.data) ? ex.data : []).filter(function (m) { return String(m.email || "").toLowerCase().trim() === email.toLowerCase(); })[0];
    if (dup) return json(res, 400, { error: "Déjà membre : " + dup.club_name + " · " + dup.number });
    const resaId = x ? x.id : null, first = String(b.first || "").slice(0, 120);
    if (resaId) { const oq = await saleOpenQr(resaId); if (oq) return json(res, 400, { error: oq, paid: true }); }
    const line = attribute([Object.assign({ k: "club", ref: cl.id, name: cl.name + " · 1er mois", q: 1, unit: cl.price * 100, total: cl.price * 100, terms_at: new Date().toISOString() }, first ? { first: first } : {})], x, []);
    const now = new Date().toISOString(), unit = cl.price * 100;
    const ins = await sb(URL_, KEY, "sales", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ blog_id: blogId, number: saleNumber(), client_name: name, client_email: email, client_phone: phone || null, lines: line, total: unit, method: "stripe_qr", status: "pending", resa_id: resaId, paid_at: null, codes: [], created_by: b._email || null, updated_at: now }) });
    const sale = ins.ok && Array.isArray(ins.data) && ins.data[0]; if (!sale) return json(res, 500, { error: "Ticket non enregistré" });
    const meta = { kind: "club", blog: blogId, lang: lang, clubId: cl.id, name: name, phone: phone, bday: "", sale: sale.id, resa: resaId || "", first: first };
    const back = BASE_URL + "/merci.html?b=" + encodeURIComponent(blogId), en = lang === "en";
    const ss = await S.call("POST", "/v1/checkout/sessions", { mode: "subscription", customer_email: email, locale: lang, metadata: meta,
      line_items: [{ quantity: 1, price_data: { currency: "chf", unit_amount: unit, recurring: { interval: "month" }, product_data: { name: (cl.name + " · " + brand).slice(0, 120), description: (en ? "Monthly membership · minimum " : "Abonnement mensuel · engagement minimum ") + cl.months + (en ? " months" : " mois") } } }],
      subscription_data: { metadata: meta, description: brand + " · " + cl.name },
      custom_text: { submit: { message: en ? "CHF " + cl.price + " is charged to this card every month. Minimum commitment: " + cl.months + " months." : cl.price + " CHF débités chaque mois sur cette carte. Engagement minimum : " + cl.months + " mois." } },
      success_url: back + "&paid=1", cancel_url: back + "&cancelled=1" }, { account: ACCT });
    await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(sale.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(ss.ok ? { stripe_session: ss.data.id } : { status: "cancelled", updated_at: new Date().toISOString() }) });
    if (!ss.ok) return json(res, 502, { error: S.errMsg(ss) });
    return json(res, 200, { ok: true, sale: { id: sale.id, number: sale.number, total: sale.total, status: "pending", codes: [] }, url: ss.data.url });
  }
  if (action === "saleStatus" || action === "saleCancel") {
    const r0 = await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(String(b.id || "")) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
    const sale = r0.ok && Array.isArray(r0.data) && r0.data[0]; if (!sale || (ME && sale.created_by !== b._email)) return json(res, 404, { error: "Ticket introuvable" });
    if (action === "saleCancel") {
      if (sale.status !== "pending") return json(res, 400, { error: "Ce ticket n'est plus en attente" });
      if (sale.stripe_session && ACCT) { const cs = await S.call("GET", "/v1/checkout/sessions/" + encodeURIComponent(sale.stripe_session), null, { account: ACCT }); if (cs.ok && cs.data.payment_status === "paid") { const f = await finalize(URL_, KEY, ACCT, cs.data); if (f && (f.error || f.pending)) return json(res, 200, { ok: true, status: "pending" }); return json(res, 400, { error: "Déjà payé", status: "paid", codes: f.codes || [] }); } await S.call("POST", "/v1/checkout/sessions/" + encodeURIComponent(sale.stripe_session) + "/expire", {}, { account: ACCT }); }
      await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(sale.id) + "&status=eq.pending", { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelled", updated_at: new Date().toISOString() }) });
      return json(res, 200, { ok: true, status: "cancelled" });
    }
    if (sale.status === "pending" && sale.stripe_session && ACCT) {
      const cs = await S.call("GET", "/v1/checkout/sessions/" + encodeURIComponent(sale.stripe_session), null, { account: ACCT });
      if (cs.ok && cs.data.payment_status === "paid") { const f = await finalize(URL_, KEY, ACCT, cs.data); if (f && (f.error || f.pending)) return json(res, 200, { ok: true, status: "pending" }); return json(res, 200, { ok: true, status: "paid", codes: f.codes || [] }); }
      if (cs.ok && cs.data.status === "expired") { await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(sale.id) + "&status=eq.pending", { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelled", updated_at: new Date().toISOString() }) }); return json(res, 200, { ok: true, status: "cancelled" }); }
    }
    // abonnement : payé mais membre en cours de création par le webhook → encore un instant
    if (sale.status === "paid" && !(sale.codes || []).length && (sale.lines || []).some(function (l) { return l.k === "club"; })) return json(res, 200, { ok: true, status: "pending" });
    return json(res, 200, { ok: true, status: sale.status, codes: sale.codes || [] });
  }
  if (action === "saleList" || action === "saleClose") {
    let from = b.from, to = b.to;
    if (!from || !to) { const d = String(b.day || new Date().toISOString().slice(0, 10)); from = d + "T00:00:00.000Z"; to = new Date(Date.parse(from) + 864e5).toISOString(); }
    const D = await dayReport(from, to);
    if (action === "saleList") return json(res, 200, { ok: true, sales: D.list, totals: D.totals, byStaff: D.byStaff, open: D.open });
    const sent = await sendCloseEmail({ to: cfg.email || b._email || "", brand: brand, en: cfg.ownerLang === "en", day: String(b.label || from.slice(0, 10)), totals: D.totals, byStaff: D.byStaff, open: D.open, sales: D.list.filter(function (x) { return x.status === "paid"; }) });
    return json(res, 200, { ok: true, sent: sent, totals: D.totals });
  }
  return json(res, 400, { error: "Action inconnue" });
};


// ---------- Caisse : effets d'un ticket payé (packs, cartes cadeaux, séances, RDV) ----------
function saleNumber() { const d = new Date(); const p = function (n) { return ("0" + n).slice(-2); }; return "T" + String(d.getUTCFullYear()).slice(2) + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + "-" + giftCode().slice(0, 4); }
async function usePackCode(URL_, KEY, blog, code, n, resaId, service) {
  const g = await sb(URL_, KEY, "client_packs?blog_id=eq." + encodeURIComponent(blog) + "&code=eq." + encodeURIComponent(String(code || "").toUpperCase().replace(/\s+/g, "")) + "&select=*");
  const pk = g.ok && Array.isArray(g.data) && g.data[0];
  if (!pk || pk.status !== "active" || !(pk.left >= n) || (pk.expires_at && Date.parse(pk.expires_at) < Date.now())) return null;
  const left = pk.left - n, log = (Array.isArray(pk.log) ? pk.log : []).concat([{ at: new Date().toISOString(), n: n, resa: resaId || null, service: service || "" }]);
  await sb(URL_, KEY, "client_packs?id=eq." + encodeURIComponent(pk.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ left: left, status: left > 0 ? "active" : "used", log: log, updated_at: new Date().toISOString() }) });
  return { code: pk.code, name: pk.pack_name, left: left, sessions: pk.sessions };
}
async function applySale(URL_, KEY, blog, cfg, sale, opt) {
  opt = opt || {}; let packUses = 0, packCode = null; const codes = [], lang = cfg.lang === "en" ? "en" : "fr", brand = String(cfg.name || "").trim() || "L'institut";
  const client = { name: sale.client_name || "", email: sale.client_email || "", phone: sale.client_phone || "" };
  const PK = Array.isArray(cfg.packs) ? cfg.packs : [];
  for (const l of (sale.lines || [])) {
    for (let i = 0; i < (l.k === "use" ? 1 : (l.q || 1)); i++) {
      if (l.k === "pack") {
        const p = PK.filter(function (x) { return String(x.id) === String(l.ref); })[0] || { id: l.ref, name: l.name, sessions: 1, months: 12, items: [] };
        const sessions = Math.max(1, parseInt(p.sessions, 10) || 1), months = Math.min(36, Math.max(1, parseInt(p.months, 10) || 12));
        const row = { blog_id: blog, code: giftCode(), pack_id: String(p.id), pack_name: p.name || l.name, sessions: sessions, left: sessions, amount: l.unit, currency: "chf", status: "active", buyer_name: client.name, buyer_email: client.email, buyer_phone: client.phone, items: Array.isArray(p.items) ? p.items : [], lang: lang, stripe_session: sale.stripe_session || null, stripe_pi: sale.stripe_pi || null, expires_at: new Date(Date.now() + months * 30.5 * 86400000).toISOString(), log: [{ at: new Date().toISOString(), ev: "sold", via: sale.method, sale: sale.id }] };
        if (l.first && i === 0) { row.left = sessions - 1; if (!row.left) row.status = "used"; row.log.push({ at: new Date().toISOString(), n: 1, resa: sale.resa_id || null, service: l.first }); }
        const ins = await sb(URL_, KEY, "client_packs", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
        if (ins.ok) { codes.push({ kind: "pack", code: row.code, label: row.pack_name + (l.first && i === 0 ? " · reste " + row.left + "/" + row.sessions : "") }); if (l.first && i === 0) { packUses++; if (!packCode) packCode = row.code; } if (opt.mail && client.email) { try { await sendPackEmail(Object.assign({}, row, { id: ins.data && ins.data[0] && ins.data[0].id, brand: brand, replyTo: cfg.email || "", blog: blog })); } catch (e) {} } }
      } else if (l.k === "gift") {
        const row = { blog_id: blog, code: giftCode(), amount: l.unit, balance: l.unit, currency: "chf", status: "active", buyer_name: client.name, buyer_email: client.email, to_name: "", to_email: "", message: "", service: null, via: sale.method, lang: lang, expires_at: new Date(Date.now() + 12 * 30.44 * 86400000).toISOString() };
        const ins = await sb(URL_, KEY, "gift_cards", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
        const x = ins.ok && Array.isArray(ins.data) && ins.data[0];
        if (x) { const bon = bonUrl(x.id, blog); codes.push({ kind: "gift", code: row.code, label: "Carte cadeau " + S.chf(l.unit), bon: bon }); if (opt.mail && client.email) { try { await sendGiftEmails(Object.assign({}, row, { brand: brand, replyTo: cfg.email || "", blog: blog, bon: bon, theme: await siteTheme(URL_, KEY, blog), tier: tierFor(cfg, l.unit) })); } catch (e) {} } }
      } else if (l.k === "use") {
        const u = await usePackCode(URL_, KEY, blog, l.ref, l.q || 1, sale.resa_id, l.name);
        if (u) { packUses += (l.q || 1); if (!packCode) packCode = u.code; } if (u) codes.push({ kind: "use", code: u.code, label: u.name + " · reste " + u.left + "/" + u.sessions });
      }
    }
  }
  if (sale.resa_id) {
    // soin du RDV réglé par une séance (pack existant ou pack vendu à l'instant) ; un soin payé en plus → « payé »
    const paidSvc = (sale.lines || []).some(function (l) { return l.k === "svc" || l.k === "free"; });
    const set = packUses && !paidSvc ? { pay_status: "pack", pack_code: packCode, pack_uses: packUses } : { pay_status: "paid", pay_amount: sale.method === "free" ? 0 : sale.total + (sale.lines || []).reduce(function (a, l) { return a + (l.k === "credit" && l.name === "Acompte déjà payé" ? -l.total : 0); }, 0), pay_currency: "chf", paid_at: new Date().toISOString() };
    if (packUses && paidSvc) { set.pack_code = packCode; set.pack_uses = packUses; }
    await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(sale.resa_id) + "&blog_id=eq." + encodeURIComponent(blog), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(set) });
  }
  await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(sale.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ codes: codes, updated_at: new Date().toISOString() }) });
  return { codes: codes };
}
// Ticket payé par QR (webhook ou vérification) : passage pending → paid une seule fois, puis effets
async function saleFinalize(URL_, KEY, sess) {
  const m = sess.metadata || {}; if (m.kind !== "sale" || !m.sale || !m.blog) return { ignored: true };
  if (sess.payment_status !== "paid") return { pending: true };
  const u = await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(m.sale) + "&blog_id=eq." + encodeURIComponent(m.blog) + "&status=eq.pending", { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "paid", paid_at: new Date().toISOString(), stripe_pi: sess.payment_intent || null, updated_at: new Date().toISOString() }) });
  const sale = u.ok && Array.isArray(u.data) && u.data[0];
  if (!sale) { const r = await sb(URL_, KEY, "sales?id=eq." + encodeURIComponent(m.sale) + "&select=status,codes"); const x = r.ok && r.data && r.data[0]; return { already: true, status: x && x.status, codes: (x && x.codes) || [] }; }
  const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(m.blog) + "&select=data");
  const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
  return applySale(URL_, KEY, m.blog, cfg, sale, { mail: m.mail === "1" });
}
async function sendCloseEmail(o) {
  const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !o.to) return false;
  const T = o.en ? { cash: "Cash", card: "Card (terminal)", qr: "Stripe QR", free: "Free of charge (not counted)", pack: "Pack sessions", till: "Till for ", done: " treatment(s) done", salon: "Salon", open: "Still to be charged", tk: "Tickets", walk: "Walk-in", paid: "paid online or beforehand", tpack: "pack session", member: "Privilege Club", voucher: "partner voucher", tfree: "free of charge", duo: "duo, half" }
    : { cash: "Espèces", card: "Carte (terminal)", qr: "QR Stripe", free: "Offert (non compté)", pack: "Séances de pack", till: "Caisse du ", done: " soin(s) réalisé(s)", salon: "Salon", open: "Reste à encaisser", tk: "Tickets", walk: "Passage", paid: "déjà payé", tpack: "séance de pack", member: "Privilege Club", voucher: "bon partenaire", tfree: "offert", duo: "duo, moitié" };
  const lab = { cash: T.cash, twint: "TWINT", card: T.card, stripe_qr: T.qr, free: T.free, pack: T.pack }, tag = { paid: T.paid, pack: T.tpack, member: T.member, voucher: T.voucher, free: T.tfree };
  const hm = function (d) { return new Date(d).toLocaleTimeString("fr-CH", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Zurich" }); };
  const mrows = function (m) { return Object.keys(lab).filter(function (k) { return m[k]; }).map(function (k) { return "<tr><td style='padding:4px 12px 4px 0'>" + lab[k] + "</td><td style='text-align:right'><b>" + S.chf(m[k]) + "</b></td></tr>"; }).join(""); };
  const people = (o.byStaff || []).map(function (p) { return "<h3 style='margin:20px 0 4px'>" + esc(p.name || T.salon) + " · " + S.chf(p.total) + "</h3>" + (p.done ? "<div style='color:#777'>" + p.done + T.done + "</div>" : "") + "<table>" + mrows(p.methods) + "</table><ul style='margin:6px 0'>" + p.items.map(function (i) { return "<li>" + esc(hm(i.at)) + " · " + esc(i.name) + (i.client ? " · " + esc(i.client) : "") + " · " + (tag[i.tag] || S.chf(i.amount)) + (i.duo ? " (" + T.duo + ")" : "") + "</li>"; }).join("") + "</ul>"; }).join("");
  const open = (o.open || []).length ? "<h3 style='margin:20px 0 4px;color:#A33'>" + T.open + "</h3><ul>" + o.open.map(function (x) { return "<li>" + esc(hm(x.at)) + " · " + esc(x.client) + " · " + esc(x.service) + (x.names ? " · " + esc(x.names) : "") + "</li>"; }).join("") + "</ul>" : "";
  const list = o.sales.map(function (x) { return "<li>" + esc(hm(x.paid_at || x.created_at)) + " · " + esc(x.client_name || T.walk) + " · " + esc((x.lines || []).map(function (l) { return l.name; }).join(", ")) + " · " + S.chf(x.total || 0) + " (" + (lab[x.method] || x.method) + ")</li>"; }).join("");
  const html = "<div style='font-family:Arial,sans-serif;color:#1A1510'><h2 style='margin:0 0 8px'>" + esc(o.brand) + " · " + T.till + esc(o.day) + "</h2><table>" + mrows(o.totals) + "<tr><td style='padding-top:8px'>Total</td><td style='text-align:right;padding-top:8px'><b>" + S.chf(o.totals.all) + "</b></td></tr></table>" + people + open + "<h3 style='margin:20px 0 4px'>" + T.tk + " · " + o.totals.count + "</h3><ul>" + list + "</ul></div>";
  try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: ".HOSPIRE PRO <" + FROM + ">", to: [o.to], subject: o.brand + " · " + T.till + o.day + " · " + S.chf(o.totals.all), html: html }) }); return r.ok; } catch (e) { return false; }
}
// Adhésion payée → membre créé + e-mails (une fois par session Checkout)
async function clubJoin(URL_, KEY, acct, sess) {
  const m = sess.metadata || {}, lang = m.lang === "en" ? "en" : "fr";
  const ex = await sb(URL_, KEY, "members?stripe_session=eq." + encodeURIComponent(sess.id) + "&select=id,number,club_name,period_end");
  if (ex.ok && Array.isArray(ex.data) && ex.data[0]) return { already: true, number: ex.data[0].number, club: ex.data[0].club_name, periodEnd: ex.data[0].period_end };
  const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(m.blog) + "&select=data");
  const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
  const c0 = (Array.isArray(cfg.clubs) ? cfg.clubs : []).filter(function (c) { return c && String(c.id) === String(m.clubId); })[0];
  if (!c0) return { error: "club introuvable" };
  const cl = { id: String(c0.id), name: c0.name, price: parseInt(c0.price, 10) || 0, months: parseInt(c0.months, 10) || 3, pct: parseInt(c0.pct, 10) || 0, pctProducts: parseInt(c0.pctProducts, 10) || 0, incl: (Array.isArray(c0.incl) ? c0.incl : []).map(function (i) { return { name: String(i && i.name || "").trim(), qty: Math.max(1, parseInt(i && i.qty, 10) || 1) }; }).filter(function (i) { return i.name; }) };
  const subR = await S.call("GET", "/v1/subscriptions/" + encodeURIComponent(sess.subscription), null, { account: acct });
  const sub = subR.ok ? subR.data : {};
  const ps = sub.current_period_start ? new Date(sub.current_period_start * 1000) : new Date();
  const pe = sub.current_period_end ? new Date(sub.current_period_end * 1000) : (function () { const d = new Date(ps); d.setMonth(d.getMonth() + 1); return d; })();
  const mb = await createMember(URL_, KEY, m.blog, { club: cl, name: m.name || (sess.customer_details && sess.customer_details.name) || "", email: (sess.customer_details && sess.customer_details.email) || sess.customer_email || "", phone: m.phone || "", birthday: bdayNorm(m.bday), lang: lang, pay_mode: "stripe", start: ps, end: pe, via: "stripe", paid: true, stripe_customer: typeof sess.customer === "string" ? sess.customer : (sess.customer && sess.customer.id) || "", stripe_sub: String(sess.subscription), stripe_session: sess.id, amount: sess.amount_total });
  if (!mb) return { error: "membre non créé" };
  await sendClubEmails(Object.assign({}, mb, { brand: String(cfg.name || "").trim() || "L'institut", replyTo: cfg.email || "", ownerEmail: cfg.email || "", ownerLang: cfg.ownerLang === "en" ? "en" : "fr", blog: m.blog, terms: String(cfg.clubTerms || ""), phone: cfg.phone || "" }), "welcome");
  return { number: mb.number, club: mb.club_name, periodEnd: mb.period_end, amount: sess.amount_total };
}
// Adhésion vendue à la caisse (webhook + écran en même temps) : le ticket sert de verrou, un seul des deux crée le membre
async function clubSaleFinalize(URL_, KEY, acct, sess) {
  const m = sess.metadata || {}, at = "sales?id=eq." + encodeURIComponent(m.sale) + "&blog_id=eq." + encodeURIComponent(m.blog);
  const u = await sb(URL_, KEY, at + "&status=in.(pending,cancelled)", { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "paid", paid_at: new Date().toISOString(), updated_at: new Date().toISOString() }) });
  const sale = u.ok && Array.isArray(u.data) && u.data[0];
  if (!sale) { const r = await sb(URL_, KEY, at + "&select=status,codes"); const x = r.ok && r.data && r.data[0]; return x && (x.codes || []).length ? { already: true, status: x.status, codes: x.codes } : { pending: true }; }
  const j = await clubJoin(URL_, KEY, acct, sess);
  if (!j || !j.number) { await sb(URL_, KEY, at, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "pending", paid_at: null }) }); return j || { error: "membre non créé" }; }
  // soin du 1er RDV compris dans l'abonnement → décompté et RDV réglé
  if (sale.resa_id && m.first) { const c = await consumeMember(URL_, KEY, m.blog, j.number, [m.first], sale.resa_id);
    if (c && c.ok) await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(sale.resa_id) + "&blog_id=eq." + encodeURIComponent(m.blog), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ pay_status: "member", pay_amount: 0, pay_currency: "chf", paid_at: new Date().toISOString(), member_no: j.number, member_incl: [m.first] }) }); }
  const codes = [{ kind: "club", code: j.number, label: j.club }];
  await sb(URL_, KEY, at, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ codes: codes }) });
  return { codes: codes, number: j.number, club: j.club };
}
// ---------- Lien de suivi du pack + séances utilisées (date du RDV, pas celle du décompte) ----------
function packTokMake(id, blog) { return id + "." + crypto.createHmac("sha256", (process.env.MANAGE_SECRET || process.env.SUPABASE_SERVICE_KEY || "")).update("pack:" + id + ":" + blog).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 24); }
function packTokRead(t, blog) { t = String(t || ""); const i = t.lastIndexOf("."); if (i <= 0) return null; const id = t.slice(0, i), a = Buffer.from(packTokMake(id, blog)), b = Buffer.from(t); return a.length === b.length && crypto.timingSafeEqual(a, b) ? id : null; }
function packUrl(id, blog) { return BASE_URL + "/mon-pack.html?b=" + encodeURIComponent(blog) + "&p=" + encodeURIComponent(packTokMake(id, blog)); }
async function packUses(URL_, KEY, blog, packs) {
  const ids = [], X = {}, out = {};
  packs.forEach(function (p) { (Array.isArray(p.log) ? p.log : []).forEach(function (l) { if (l && l.n && /^[0-9a-f-]{36}$/i.test(String(l.resa || "")) && ids.indexOf(l.resa) < 0) ids.push(l.resa); }); });
  for (let i = 0; i < ids.length; i += 80) { const r = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blog) + "&id=in.(" + ids.slice(i, i + 80).join(",") + ")&select=id,name,date_time"); (r.ok && Array.isArray(r.data) ? r.data : []).forEach(function (x) { X[x.id] = x; }); }
  packs.forEach(function (p) {
    const L = Array.isArray(p.log) ? p.log : [], back = {}; L.forEach(function (l) { if (l && l.back) back[l.resa] = (back[l.resa] || 0) + l.back; });
    out[p.id] = []; L.forEach(function (l) { if (!l || !l.n) return; for (let i = 0; i < l.n; i++) { if (l.resa && back[l.resa] > 0) { back[l.resa]--; continue; } const x = X[l.resa]; out[p.id].push({ when: (x && x.date_time) || l.at, service: l.service || "", who: (x && x.name) || "", resa: l.resa || null }); } });
  });
  return out;
}
// ---------- Séances rendues au pack (RDV annulé) : le journal du pack fait foi, jamais deux fois ----------
const PACK_BACK_SINCE = "2026-12-23"; // pas de correction automatique des usages antérieurs (déjà réglés à la main)
async function packGiveBack(URL_, KEY, pk, resaIds) {
  if (!pk || pk.status === "void") return 0;
  const log = Array.isArray(pk.log) ? pk.log : [], add = []; let n = 0;
  resaIds.forEach(function (id) { let k = 0; log.forEach(function (l) { if (l && String(l.resa || "") === String(id)) k += (parseInt(l.n, 10) || 0) - (parseInt(l.back, 10) || 0); }); if (k > 0) { n += k; add.push({ at: new Date().toISOString(), ev: "back", back: k, resa: id }); } });
  if (!n) return 0;
  const set = { left: Math.min(pk.sessions, pk.left + n), status: "active", log: log.concat(add), updated_at: new Date().toISOString() };
  const u = await sb(URL_, KEY, "client_packs?id=eq." + encodeURIComponent(pk.id) + "&left=eq." + pk.left, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(set) });
  if (!(u.ok && Array.isArray(u.data) && u.data[0])) return 0;
  pk.left = set.left; pk.status = set.status; pk.log = set.log; return n;
}
// RDV annulé par la cliente en ligne ou par la praticienne : séance rendue d'office, sauf si la gérante a choisi de la garder
async function packSync(URL_, KEY, blog, packs) {
  const of = function (pk) { const o = {}, kept = {}; (Array.isArray(pk.log) ? pk.log : []).forEach(function (l) { if (!l || !/^[0-9a-f-]{36}$/i.test(String(l.resa || ""))) return; if (l.ev === "kept") kept[l.resa] = 1; else if (l.back) o[l.resa] = (o[l.resa] || 0) - l.back; else if (l.n && String(l.at || "") >= PACK_BACK_SINCE) o[l.resa] = (o[l.resa] || 0) + l.n; }); return Object.keys(o).filter(function (k) { return o[k] > 0 && !kept[k]; }); };
  const L = (Array.isArray(packs) ? packs : []).filter(function (p) { return p && p.status !== "void"; }).map(function (p) { return { p: p, ids: of(p) }; }).filter(function (x) { return x.ids.length; });
  const all = []; L.forEach(function (x) { x.ids.forEach(function (i) { if (all.indexOf(i) < 0) all.push(i); }); });
  const gone = {};
  for (let i = 0; i < all.length; i += 80) { const r = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blog) + "&id=in.(" + all.slice(i, i + 80).join(",") + ")&status=eq.cancelled&select=id"); (r.ok && Array.isArray(r.data) ? r.data : []).forEach(function (x) { gone[x.id] = 1; }); }
  for (const x of L) { const ids = x.ids.filter(function (i) { return gone[i]; }); if (ids.length) await packGiveBack(URL_, KEY, x.p, ids); }
}
// Finalisation (idempotente) d'une session Checkout payée / complétée
async function finalize(URL_, KEY, acct, sess) {
  const m = sess.metadata || {};
  if (m.kind === "sale") return saleFinalize(URL_, KEY, sess);
  const lang = m.lang === "en" ? "en" : "fr";
  if (m.kind === "booking") {
    const resaR = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(m.resa) + "&blog_id=eq." + encodeURIComponent(m.blog) + "&select=id,status,paid_at,gift_code,gift_amount,service,staff_id");
    const x = resaR.ok && Array.isArray(resaR.data) && resaR.data[0];
    if (!x) return { error: "réservation introuvable" };
    if (x.paid_at) return { already: true, id: x.id };
    const pct = m.pay === "deposit" ? (sess.metadata.pct || "") : "";
    let set, payLine;
    if (sess.mode === "setup") {
      let cust = sess.customer, pm = "";
      const si = await S.call("GET", "/v1/setup_intents/" + encodeURIComponent(sess.setup_intent), null, { account: acct });
      if (si.ok) { pm = si.data.payment_method || ""; cust = cust || si.data.customer || ""; }
      set = { pay_status: "card", stripe_customer: cust || null, stripe_pm: pm || null, stripe_session: sess.id, paid_at: new Date().toISOString() };
      payLine = lang === "en" ? "Card registered as guarantee" : "Carte enregistrée en garantie";
    } else {
      set = { pay_status: m.pay === "deposit" ? "deposit" : "paid", pay_amount: sess.amount_total, pay_currency: sess.currency, stripe_pi: sess.payment_intent, stripe_session: sess.id, paid_at: new Date().toISOString() };
      payLine = (m.pay === "deposit" ? (lang === "en" ? "Deposit paid online: " : "Acompte payé en ligne : ") : (lang === "en" ? "Paid online: " : "Payé en ligne : ")) + S.chf(sess.amount_total) + (m.pay === "deposit" ? (lang === "en" ? " · balance at the salon" : " · solde au salon") : "");
    }
    if (m.gift && m.giftUse) {
      const g = await sb(URL_, KEY, "gift_cards?blog_id=eq." + encodeURIComponent(m.blog) + "&code=eq." + encodeURIComponent(m.gift) + "&select=id,balance");
      const gc = g.ok && Array.isArray(g.data) && g.data[0];
      if (gc) { const nb = Math.max(0, gc.balance - parseInt(m.giftUse, 10)); await sb(URL_, KEY, "gift_cards?id=eq." + encodeURIComponent(gc.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ balance: nb, status: nb > 0 ? "active" : "used", updated_at: new Date().toISOString() }) }); }
      payLine += " · " + (lang === "en" ? "gift card " : "carte cadeau ") + m.gift + " (" + S.chf(parseInt(m.giftUse, 10)) + ")";
    }
    if (m.promo) {
      const off = parseInt(m.promoOff, 10) || 0, pct = parseInt(m.promoPct, 10) || 0;
      payLine += " · " + (lang === "en" ? "Promo code " : "Code promo ") + m.promo + " (−" + (pct ? pct + " %" : S.chf(off)) + (sess.mode === "setup" ? (lang === "en" ? ", to apply at the salon" : ", à appliquer au salon") : "") + ")";
    }
    if (m.pack && m.packUse) {
      const pkR = await sb(URL_, KEY, "client_packs?blog_id=eq." + encodeURIComponent(m.blog) + "&code=eq." + encodeURIComponent(m.pack) + "&select=*");
      const pk = pkR.ok && Array.isArray(pkR.data) && pkR.data[0];
      if (pk) {
        const n = parseInt(m.packUse, 10) || 1, left = Math.max(0, pk.left - n);
        const log = (Array.isArray(pk.log) ? pk.log : []).concat([{ at: new Date().toISOString(), n: n, resa: x.id, service: x.service || "" }]);
        await sb(URL_, KEY, "client_packs?id=eq." + encodeURIComponent(pk.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ left: left, status: left > 0 ? "active" : "used", log: log, updated_at: new Date().toISOString() }) });
        payLine += " · Pack " + pk.pack_name + " (" + (lang === "en" ? "session " : "séance ") + (pk.sessions - left) + "/" + pk.sessions + ")";
      }
    }
    if (m.member) {
      let use = []; try { use = JSON.parse(m.mUse || "[]"); } catch (e) { use = []; }
      if (use.length) await consumeMember(URL_, KEY, m.blog, m.member, use, x.id);
      payLine += " · Privilege Club " + m.member + (use.length ? " (" + use.length + (lang === "en" ? " included" : " inclus") + ")" : "") + (parseInt(m.mOff, 10) ? " −" + S.chf(parseInt(m.mOff, 10)) : "");
    }
    const fin = await bookCall({ blogId: m.blog, action: "paid", id: x.id, _secret: KEY, payLine: payLine, set: set });
    return { id: x.id, manage: (fin.body && fin.body.manage) || "", payLine: payLine };
  }
  if (m.kind === "bespoke") {
    if (sess.payment_status !== "paid") return { pending: true };
    const xr = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(m.resa) + "&blog_id=eq." + encodeURIComponent(m.blog) + "&select=*");
    const x = xr.ok && Array.isArray(xr.data) && xr.data[0]; if (!x) return { error: "réservation introuvable" };
    const bk = (x.bespoke && typeof x.bespoke === "object") ? x.bespoke : {};
    const reqs = (Array.isArray(bk.requests) ? bk.requests : []).slice();
    const i = reqs.findIndex(function (z) { return z && z.id === m.req; }); if (i < 0) return { error: "demande introuvable" };
    if (reqs[i].status === "paid" || reqs.some(function (z) { return z && z.session === sess.id; })) return { already: true, amount: reqs[i].amount, label: reqs[i].label };
    const pi = typeof sess.payment_intent === "string" ? sess.payment_intent : (sess.payment_intent && sess.payment_intent.id) || null;
    reqs[i] = Object.assign({}, reqs[i], { status: "paid", paid_at: new Date().toISOString(), session: sess.id, pi: pi, paid: sess.amount_total });
    const paidSum = reqs.reduce(function (a, z) { return a + (z && z.status === "paid" ? (z.paid || z.amount || 0) : 0); }, 0);
    const nb = Object.assign({}, bk, { requests: reqs });
    const set = { bespoke: nb, pay_amount: paidSum, pay_currency: "chf", pay_status: bk.total && paidSum >= bk.total ? "paid" : "deposit", stripe_pi: pi || x.stripe_pi || null };
    if (!x.paid_at) set.paid_at = new Date().toISOString();
    if (x.status === "pending" || x.status === "awaiting_payment") set.status = "confirmed";
    await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(x.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(set) });
    const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(m.blog) + "&select=data");
    const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
    await sendBespokeEmail(Object.assign({}, x, set), { brand: String(cfg.name || "").trim() || "L'institut", replyTo: cfg.email || "", ownerEmail: cfg.email || "", ownerLang: cfg.ownerLang === "en" ? "en" : "fr", phone: cfg.phone || "", address: cfg.address || "", tz: cfg.tz || "Europe/Zurich", blog: m.blog, theme: await siteTheme(URL_, KEY, m.blog), paidReq: reqs[i] }, "paid");
    return { amount: sess.amount_total, label: reqs[i].label, title: bk.title || "" };
  }
  if (m.kind === "order") {
    if (sess.payment_status !== "paid") return { pending: true };
    const ex = await sb(URL_, KEY, "orders?stripe_session=eq." + encodeURIComponent(sess.id) + "&select=id,number,amount");
    if (ex.ok && Array.isArray(ex.data) && ex.data[0]) return { already: true, number: ex.data[0].number, amount: ex.data[0].amount };
    const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(m.blog) + "&select=data");
    const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
    const prods = Array.isArray(cfg.products) ? cfg.products : [];
    let pairs = []; try { pairs = JSON.parse(m.cart || "[]"); } catch (e) { pairs = []; }
    const items = pairs.map(function (pr) { const p = prods.filter(function (x) { return x && String(x.id) === String(pr[0]); })[0]; return p ? { id: String(p.id), name: p.name, price: parseInt(p.price, 10) || 0, qty: parseInt(pr[1], 10) || 1 } : null; }).filter(Boolean);
    const number = "C" + new Date().toISOString().slice(2, 10).replace(/-/g, "") + "-" + giftCode().slice(0, 4);
    const row = { blog_id: m.blog, number: number, items: items, amount: sess.amount_total, currency: sess.currency || "chf", status: "to_prepare", buyer_name: m.buyer || "", buyer_email: sess.customer_details && sess.customer_details.email || sess.customer_email || "", buyer_phone: m.phone || "", note: m.note || "", lang: lang, stripe_session: sess.id, stripe_pi: sess.payment_intent || null };
    const ins = await sb(URL_, KEY, "orders", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    if (!ins.ok) return { error: "commande non créée" };
    const full = Object.assign({}, row, { brand: String(cfg.name || "").trim() || "L'institut", replyTo: cfg.email || "", blog: m.blog, address: cfg.address || "", phone: cfg.phone || "", ownerEmail: cfg.email || "", ownerLang: cfg.ownerLang || cfg.lang || "fr" });
    await sendOrderEmail(full, "new");
    return { number: number, amount: sess.amount_total, items: items };
  }
  if (m.kind === "pack") {
    if (sess.payment_status !== "paid") return { pending: true };
    const ex = await sb(URL_, KEY, "client_packs?stripe_session=eq." + encodeURIComponent(sess.id) + "&select=id,code,pack_name,sessions,left");
    if (ex.ok && Array.isArray(ex.data) && ex.data[0]) return { already: true, code: ex.data[0].code, name: ex.data[0].pack_name, sessions: ex.data[0].sessions };
    const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(m.blog) + "&select=data");
    const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
    const pk = (Array.isArray(cfg.packs) ? cfg.packs : []).filter(function (p) { return p && String(p.id) === String(m.packId); })[0] || {};
    const sessions = parseInt(pk.sessions, 10) || 1, months = parseInt(pk.months, 10) || 12;
    let code = giftCode();
    const row = { blog_id: m.blog, code: code, pack_id: String(m.packId || ""), pack_name: pk.name || "Pack", sessions: sessions, left: sessions, amount: sess.amount_total, currency: sess.currency || "chf", status: "active", buyer_name: m.buyer || "", buyer_email: sess.customer_details && sess.customer_details.email || sess.customer_email || "", buyer_phone: m.phone || "", items: Array.isArray(pk.items) ? pk.items : [], lang: lang, stripe_session: sess.id, stripe_pi: sess.payment_intent || null, expires_at: new Date(Date.now() + months * 30.5 * 86400000).toISOString(), log: [] };
    let ins = await sb(URL_, KEY, "client_packs", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    if (!ins.ok) { row.code = code = giftCode(); ins = await sb(URL_, KEY, "client_packs", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) }); }
    if (!ins.ok) return { error: "pack non créé" };
    await sendPackEmail(Object.assign({}, row, { id: ins.data && ins.data[0] && ins.data[0].id, brand: String(cfg.name || "").trim() || "L'institut", replyTo: cfg.email || "", blog: m.blog }));
    return { code: code, name: row.pack_name, sessions: sessions, amount: sess.amount_total };
  }
  if (m.kind === "club") {
    if (sess.status !== "complete" || !sess.subscription) return { pending: true };
    if (m.sale) return clubSaleFinalize(URL_, KEY, acct, sess);
    return clubJoin(URL_, KEY, acct, sess);
  }
  if (m.kind === "gift") {
    if (sess.payment_status !== "paid") return { pending: true };
    const ex = await sb(URL_, KEY, "gift_cards?stripe_session=eq." + encodeURIComponent(sess.id) + "&select=id,code,amount,balance,service");
    if (ex.ok && Array.isArray(ex.data) && ex.data[0]) return { already: true, code: ex.data[0].code, amount: ex.data[0].amount, service: ex.data[0].service || "", bon: bonUrl(ex.data[0].id, m.blog) };
    let code = giftCode();
    const row = { blog_id: m.blog, code: code, amount: sess.amount_total, balance: sess.amount_total, currency: sess.currency || "chf", status: "active", buyer_name: m.buyer || "", buyer_email: sess.customer_details && sess.customer_details.email || sess.customer_email || "", to_name: m.to || "", to_email: m.toEmail || "", message: m.message || "", service: m.service || null, lang: lang, stripe_session: sess.id, stripe_pi: sess.payment_intent || null, expires_at: new Date(Date.now() + 365 * 86400000).toISOString() };
    let ins = await sb(URL_, KEY, "gift_cards", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    if (!ins.ok) { row.code = code = giftCode(); ins = await sb(URL_, KEY, "gift_cards", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) }); }
    if (!ins.ok) return { error: "carte non créée" };
    const gid = Array.isArray(ins.data) && ins.data[0] ? ins.data[0].id : null;
    const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(m.blog) + "&select=data");
    const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
    const theme = await siteTheme(URL_, KEY, m.blog);
    await sendGiftEmails(Object.assign({}, row, { brand: String(cfg.name || "").trim() || "L'institut", replyTo: cfg.email || "", blog: m.blog, bon: gid ? bonUrl(gid, m.blog) : "", theme: theme, tier: row.service ? null : tierFor(cfg, row.amount) }));
    return { code: code, amount: sess.amount_total, toEmail: row.to_email, service: row.service || "", bon: gid ? bonUrl(gid, m.blog) : "" };
  }
  return { ignored: true };
}

async function sendGiftEmails(g) {
  const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK) return false;
  const en = g.lang === "en";
  const amount = S.chf(g.amount), exp = new Date(g.expires_at).toLocaleDateString(en ? "en-GB" : "fr-CH", { day: "numeric", month: "long", year: "numeric" });
  const book = BASE_URL + "/reserver.html?b=" + encodeURIComponent(g.blog) + "&v=beauty&name=" + encodeURIComponent(g.brand) + "&gift=" + encodeURIComponent(g.code) + (en ? "&lang=en" : "");
  const th = g.theme || {}, cInk = th.ink || "#4A333A", cBg = th.bg || "#FCF5F3", cLine = th.line || "#F4E4E8", cMuted = th.muted || "#B295A0", cAcc = th.accent || "#B5567F", cBtn = th.dark || th.accent || "#B5567F";
  function card(title, intro) {
    return '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:' + cInk + '">' +
      (g.tier && g.tier.img ? '<img src="' + esc(g.tier.img) + '" alt="' + esc(g.tier.name + " gift voucher") + '" width="520" style="display:block;width:100%;max-width:520px;height:auto;border-radius:12px;margin:0 0 12px">' : '') +
      '<div style="background:' + cBg + ';border:1px solid ' + cLine + ';border-radius:16px;padding:26px 28px;text-align:center">' +
      '<div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:' + cMuted + '">' + esc(g.brand) + '</div>' +
      '<div style="font-family:Georgia,serif;font-size:26px;margin:10px 0 4px">' + title + '</div>' +
      (g.service ? '<div style="font-family:Georgia,serif;font-size:24px;font-weight:700;color:' + cAcc + ';margin:12px 0 2px">' + esc(g.service) + '</div><div style="height:8px"></div>' : '<div style="font-family:Georgia,serif;font-size:40px;font-weight:700;color:' + cAcc + ';margin:10px 0">' + amount + '</div>') +
      '<div style="font-size:13px;color:#8C857A">' + (en ? "Code" : "Code") + '</div>' +
      '<div style="font-family:monospace;font-size:24px;letter-spacing:.12em;background:#fff;border:1px dashed ' + cAcc + ';border-radius:10px;padding:10px 14px;display:inline-block;margin:6px 0 14px">' + esc(g.code) + '</div>' +
      (g.message ? '<p style="font-style:italic;font-size:15px;line-height:1.6;margin:8px 0 14px">« ' + esc(g.message) + ' »</p>' : '') +
      '<p style="font-size:14px;line-height:1.6;margin:0 0 16px">' + intro + '</p>' +
      '<a href="' + esc(book) + '" style="display:inline-block;background:' + cBtn + ';color:#fff;text-decoration:none;padding:12px 22px;border-radius:100px;font-weight:600">' + (en ? "Book with this gift card" : "Réserver avec cette carte") + '</a>' +
      (g.bon ? '<p style="margin:12px 0 0"><a href="' + esc(g.bon) + '" style="color:' + cAcc + ';font-size:13px;font-weight:600">' + (en ? "Print the gift voucher" : "Imprimer le bon cadeau") + '</a></p>' : '') +
      '<p style="font-size:12px;color:#8C857A;margin:16px 0 0">' + (en ? "Valid until " : "Valable jusqu'au ") + esc(exp) + (g.service ? (en ? " · valid for this treatment, or as credit of the same value on any treatment." : " · valable pour ce soin, ou en crédit de même valeur sur tous les soins.") : (en ? " · usable in one or several visits, on all treatments." : " · utilisable en une ou plusieurs fois, sur tous les soins.")) + '</p>' +
      '</div></div>';
  }
  async function send(to, subject, html) {
    try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: esc(g.brand) + " <" + FROM + ">", to: [to], subject: subject, html: html, reply_to: g.replyTo || undefined }) }); return r.ok; } catch (e) { return false; }
  }
  let ok = false;
  if (g.to_email) {
    ok = await send(g.to_email, (en ? "A gift card from " : "Une carte cadeau de ") + (g.buyer_name || g.brand) + " 🎁", card(en ? (g.to_name ? "For " + esc(g.to_name) : "A gift for you") : (g.to_name ? "Pour " + esc(g.to_name) : "Un cadeau pour vous"), en ? "Enter this code when booking online, or show it at the salon." : "Indiquez ce code lors de votre réservation en ligne, ou présentez-le au salon."));
    await send(g.buyer_email, (en ? "Your gift card has been sent to " : "Votre carte cadeau a été envoyée à ") + g.to_email, card(en ? "Gift card sent" : "Carte cadeau envoyée", (en ? "A copy for you. The card was emailed to " : "Une copie pour vous. La carte a été envoyée à ") + esc(g.to_email) + "."));
  } else {
    ok = await send(g.buyer_email, (en ? "Your gift card " : "Votre carte cadeau ") + g.brand + " 🎁", card(en ? "Gift card" : "Carte cadeau", en ? "Offer this code, or use it yourself when booking online or at the salon." : "Offrez ce code, ou utilisez-le vous-même lors d'une réservation en ligne ou au salon."));
  }
  return ok;
}

// ---------- Dossiers sur mesure ----------
function bespokeTok(rid, qid, blog) { return crypto.createHmac("sha256", (process.env.MANAGE_SECRET || process.env.SUPABASE_SERVICE_KEY || "")).update("bespoke:" + rid + ":" + qid + ":" + blog).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 24); }
function bespokeUrl(rid, qid, blog) { return BASE_URL + "/paye.html?b=" + encodeURIComponent(blog) + "&r=" + encodeURIComponent(rid) + "&q=" + encodeURIComponent(qid) + "&t=" + encodeURIComponent(bespokeTok(rid, qid, blog)); }
function bespokePublic(bk, rid, blog) { return Object.assign({}, bk, { requests: (Array.isArray(bk.requests) ? bk.requests : []).map(function (z) { return Object.assign({}, z, { url: z.status === "open" ? bespokeUrl(rid, z.id, blog) : "" }); }) }); }
async function sendBespokeEmail(x, o, kind) {
  const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK) return false;
  const bk = x.bespoke || {}, en = bk.lang === "en", it = bk.itin || {};
  const th = o.theme || {}, cInk = th.ink || "#1E1A16", cBg = th.bg || "#F7F2EA", cLine = th.line || "#EAE1D3", cMuted = th.muted || "#8C8273", cAcc = th.accent || "#B8924F", cBtn = th.dark || "#2E4636";
  const when = new Date(x.date_time).toLocaleString(en ? "en-GB" : "fr-CH", { timeZone: o.tz || "Europe/Zurich", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const reqs = Array.isArray(bk.requests) ? bk.requests : [];
  const paid = reqs.reduce(function (a, z) { return a + (z && z.status === "paid" ? (z.paid || z.amount || 0) : 0); }, 0);
  const rest = Math.max(0, (bk.total || 0) - paid);
  const open = reqs.filter(function (z) { return z && z.status === "open"; });
  const row = function (k, v) { return v ? '<tr><td style="padding:7px 12px 7px 0;color:' + cMuted + ';font-size:13px;vertical-align:top;white-space:nowrap">' + esc(k) + '</td><td style="padding:7px 0;font-size:14px;line-height:1.5">' + esc(v).replace(/\n/g, "<br>") + '</td></tr>' : ""; };
  const L = en ? { wel: "Your HIDEOUT experience", hotel: "Hotel", checkin: "Check-in", limo: "Limousine", hide: "At HIDEOUT", dinner: "Dinner", total: "Total", paid: "Paid", rest: "Remaining", pay: "Pay", conf: "Your experience is confirmed", hi: "Dear ", intro: "We are delighted to welcome you. Here is your personalised programme.", q: "Any question? Simply reply to this email", thanks: "Payment received, thank you", rcv: "We have received your payment of " } : { wel: "Votre expérience HIDEOUT", hotel: "Hôtel", checkin: "Arrivée", limo: "Limousine", hide: "À HIDEOUT", dinner: "Dîner", total: "Total", paid: "Payé", rest: "Reste à régler", pay: "Payer", conf: "Votre expérience est confirmée", hi: "Bonjour ", intro: "Nous sommes ravis de vous accueillir. Voici votre programme personnalisé.", q: "Une question ? Répondez simplement à cet e-mail", thanks: "Paiement reçu, merci", rcv: "Nous avons bien reçu votre paiement de " };
  const first = String(x.name || "").split(" ")[0];
  const prog = '<table style="width:100%;border-collapse:collapse;margin:6px 0 14px">' + row(L.hotel, it.hotel) + row(L.checkin, it.checkin) + row(L.limo, it.limo) + row(L.hide, when + (x.service_dur ? " · " + Math.round(x.service_dur / 60 * 10) / 10 + " h" : "")) + row(L.dinner, it.dinner) + '</table>' + (it.extra ? '<p style="font-size:14px;line-height:1.6;margin:0 0 14px">' + esc(it.extra).replace(/\n/g, "<br>") + '</p>' : "");
  const money = bk.total ? '<table style="width:100%;border-collapse:collapse;border-top:1px solid ' + cLine + ';margin-top:6px">' + row(L.total, S.chf(bk.total)) + row(L.paid, S.chf(paid)) + (rest ? row(L.rest, S.chf(rest)) : "") + '</table>' : "";
  const btns = open.map(function (z) { return '<p style="margin:10px 0;text-align:center"><a href="' + esc(bespokeUrl(x.id, z.id, o.blog)) + '" style="display:inline-block;background:' + cBtn + ';color:#fff;text-decoration:none;padding:12px 22px;border-radius:100px;font-weight:600">' + esc(L.pay + " " + S.chf(z.amount) + " · " + (z.label || "")) + '</a></p>'; }).join("");
  const card = function (title, intro, body) { return '<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:' + cInk + '"><div style="background:' + cBg + ';border:1px solid ' + cLine + ';border-radius:16px;padding:26px 28px"><div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:' + cAcc + ';text-align:center">' + esc(o.brand) + '</div><div style="font-family:Georgia,serif;font-size:25px;margin:10px 0 2px;text-align:center">' + title + '</div>' + (bk.title ? '<div style="text-align:center;color:' + cMuted + ';font-size:14px;margin-bottom:16px">' + esc(bk.title) + '</div>' : "") + '<p style="font-size:14px;line-height:1.6;margin:0 0 12px">' + intro + '</p>' + body + (bk.terms ? '<p style="font-size:12px;color:' + cMuted + ';line-height:1.6;margin:14px 0 0">' + esc(bk.terms).replace(/\n/g, "<br>") + '</p>' : "") + '<p style="font-size:12px;color:' + cMuted + ';margin:14px 0 0;text-align:center">' + L.q + (o.phone ? " · " + esc(o.phone) : "") + (o.address ? "<br>" + esc(o.address) : "") + '</p></div></div>'; };
  async function send(to, subject, html, replyTo) { try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: o.brand + " <" + FROM + ">", to: [to], subject: subject, html: html, reply_to: replyTo || undefined }) }); return r.ok; } catch (e) { return false; } }
  if (kind === "confirm") {
    const html = card(L.conf, esc(L.hi + first) + ",<br>" + L.intro, prog + money + btns);
    const ok = await send(x.email, (en ? "Your " : "Votre ") + (bk.title || L.wel) + " · " + when, html, o.replyTo);
    if (o.ownerEmail) await send(o.ownerEmail, "Copie · " + (bk.title || "Sur mesure") + " · " + (x.name || ""), html, x.email);
    return ok;
  }
  // paiement reçu : reçu à la cliente + alerte à l'institut
  const pr = o.paidReq || {};
  const ok = await send(x.email, L.thanks + " · " + (bk.title || o.brand), card(L.thanks, esc(L.hi + first) + ",<br>" + L.rcv + "<b>" + esc(S.chf(pr.paid || pr.amount || 0)) + "</b> (" + esc(pr.label || "") + ").", prog + money), o.replyTo);
  if (o.ownerEmail) await send(o.ownerEmail, (o.ownerLang === "en" ? "💳 Payment received · " : "💳 Paiement reçu · ") + S.chf(pr.paid || pr.amount || 0) + " · " + (bk.title || "") + " · " + (x.name || ""), '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6">' + esc(x.name || "") + " · " + esc(bk.title || "") + "<br>" + esc(pr.label || "") + " : <b>" + esc(S.chf(pr.paid || pr.amount || 0)) + "</b><br>" + (o.ownerLang === "en" ? "Total paid: " : "Total payé : ") + esc(S.chf(paid)) + (bk.total ? " / " + esc(S.chf(bk.total)) : "") + "<br>" + esc(when) + "</div>", x.email);
  return ok;
}

// ---------- Bon cadeau imprimable ----------
// Paliers de cartes cadeaux (visuels de l'institut) : cfg.giftTiers = [{ amount: 100, name: "Bronze", img: "https://…" }]
function giftTiers(cfg) { return (Array.isArray(cfg.giftTiers) ? cfg.giftTiers : []).map(function (t) { return { amount: Math.round(parseFloat(t && t.amount) || 0), name: String(t && t.name || "").slice(0, 40), img: /^https:\/\/[^\s"'<>]+$/.test(String(t && t.img || "")) ? String(t.img) : "" }; }).filter(function (t) { return t.amount > 0 && t.name; }); }
function tierFor(cfg, cents) { return giftTiers(cfg).filter(function (t) { return t.amount * 100 === cents; })[0] || null; }
function giftTokMake(id, blog) { return id + "." + crypto.createHmac("sha256", (process.env.MANAGE_SECRET || process.env.SUPABASE_SERVICE_KEY || "")).update("gift:" + id + ":" + blog).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 24); }
function giftTokRead(t, blog) { const id = String(t || "").split(".")[0]; if (!id || !/^[\w-]{1,64}$/.test(id)) return null; const a = Buffer.from(giftTokMake(id, blog)), b = Buffer.from(String(t)); return a.length === b.length && crypto.timingSafeEqual(a, b) ? id : null; }
function bonUrl(id, blog) { return BASE_URL + "/bon.html?b=" + encodeURIComponent(blog) + "&g=" + encodeURIComponent(giftTokMake(id, blog)); }
async function siteTheme(URL_, KEY, blog) { try { const r = await sb(URL_, KEY, "site_content?blog_id=eq." + encodeURIComponent(blog) + "&select=data"); const t = (r.data && r.data[0] && r.data[0].data && r.data[0].data.theme) || {}; const o = {}; ["bg", "ink", "muted", "line", "accent", "dark"].forEach(function (k) { if (/^#[0-9a-f]{3,8}$/i.test(String(t[k] || ""))) o[k] = t[k]; }); return o; } catch (e) { return {}; } }

// ---------- Privilege Club : helpers ----------
// Anniversaire : jour + mois seulement (« 14/03 » → « 03-14 »), sans l'année
function bdayNorm(v) { const m = String(v || "").trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$|^(\d{1,2})[\/.\- ](\d{1,2})/); if (!m) return null; const d = parseInt(m[1] ? m[3] : m[4], 10), mo = parseInt(m[1] ? m[2] : m[5], 10); if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null; return String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0"); }
// Décompte des soins inclus d'une réservation (par nom d'inclusion), journalisé ; idempotent par réservation
async function consumeMember(URL_, KEY, blog, number, use, resaId) {
  const r = await sb(URL_, KEY, "members?blog_id=eq." + encodeURIComponent(blog) + "&number=eq." + encodeURIComponent(number) + "&select=*");
  let mb = r.ok && Array.isArray(r.data) && r.data[0]; if (!mb || !use || !use.length) return null;
  if (resaId && (Array.isArray(mb.log) ? mb.log : []).some(function (l) { return l && l.ev === "use" && String(l.resa || "") === String(resaId); })) return { already: true };
  let set = null;
  use.forEach(function (name) { const u = useInclusion(set ? Object.assign({}, mb, set) : mb, name, "réservation en ligne"); if (u) set = u; });
  if (!set) return null;
  set.log = (Array.isArray(set.log) ? set.log : []).map(function (l, i, a) { return (i >= a.length - use.length && l.ev === "use") ? Object.assign({}, l, { resa: resaId || null }) : l; });
  await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(mb.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(set) });
  return { ok: true };
}
function memberTokMake(id, blog) { return id + "." + crypto.createHmac("sha256", (process.env.MANAGE_SECRET || process.env.SUPABASE_SERVICE_KEY || "")).update("member:" + id + ":" + blog).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 24); }
function memberTokRead(t, blog) { t = String(t || ""); const i = t.lastIndexOf("."); if (i <= 0) return null; const id = t.slice(0, i); const a = Buffer.from(memberTokMake(id, blog)), b = Buffer.from(t); return (a.length === b.length && crypto.timingSafeEqual(a, b)) ? id : null; }
function inclFresh(cl) { return (cl && Array.isArray(cl.incl) ? cl.incl : []).map(function (i) { return { name: i.name, qty: i.qty, used: 0 }; }); }
// Nouveau mois d'abonnement : inclusions remises à zéro (les soins non utilisés expirent), statut actif
function rollPeriod(mb, cl, ps, pe, via, amount) {
  return { period_start: ps.toISOString(), period_end: pe.toISOString(), incl: inclFresh(cl || { incl: (Array.isArray(mb.incl) ? mb.incl : []).map(function (i) { return { name: i.name, qty: i.qty }; }) }), status: (mb.cancel_at && new Date(mb.cancel_at) <= ps) ? "ended" : "active", updated_at: new Date().toISOString(),
    log: (Array.isArray(mb.log) ? mb.log : []).concat([{ at: new Date().toISOString(), ev: "paid", via: via, amount: amount || 0, from: ps.toISOString(), to: pe.toISOString() }]).slice(-60) };
}
function useInclusion(mb, name, note) {
  const k = function (v) { return String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim(); };
  const incl = (Array.isArray(mb.incl) ? mb.incl : []).map(function (i) { return Object.assign({}, i); });
  const it = incl.filter(function (i) { return k(i.name) === k(name) && (parseInt(i.used, 10) || 0) < (parseInt(i.qty, 10) || 0); })[0];
  if (!it) return null;
  it.used = (parseInt(it.used, 10) || 0) + 1;
  return { incl: incl, updated_at: new Date().toISOString(), log: (Array.isArray(mb.log) ? mb.log : []).concat([{ at: new Date().toISOString(), ev: "use", name: it.name, note: note }]).slice(-60) };
}
async function createMember(URL_, KEY, blog, o) {
  const year = new Date().getFullYear();
  const cnt = await sb(URL_, KEY, "members?blog_id=eq." + encodeURIComponent(blog) + "&number=like.HC-" + year + "-*&select=number&limit=10000");
  let n = 1; (cnt.ok && Array.isArray(cnt.data) ? cnt.data : []).forEach(function (x) { const mm = String(x.number || "").match(/(\d+)$/); const v = mm ? parseInt(mm[1], 10) : 0; if (v >= n) n = v + 1; });
  const ps = o.start || new Date(); const pe = o.end || (function () { const d = new Date(ps); d.setMonth(d.getMonth() + 1); return d; })();
  const mu = new Date(o.since || ps); mu.setMonth(mu.getMonth() + (o.club.months || 3));
  for (let tries = 0; tries < 3; tries++) {
    const row = { blog_id: blog, number: "HC-" + year + "-" + String(n + tries).padStart(4, "0"), club_id: o.club.id, club_name: o.club.name, price: (o.club.price || 0) * 100, name: o.name || "", email: o.email || "", phone: o.phone || "", lang: o.lang || "fr",
      status: "active", pay_mode: o.pay_mode || "manual", stripe_customer: o.stripe_customer || null, stripe_sub: o.stripe_sub || null, stripe_session: o.stripe_session || null,
      started_at: (o.since || ps).toISOString(), period_start: ps.toISOString(), period_end: pe.toISOString(), min_until: mu.toISOString().slice(0, 10), incl: inclFresh(o.club), pct: o.club.pct || 0, pct_products: o.club.pctProducts || 0, birthday: o.birthday || null,
      log: [{ at: new Date().toISOString(), ev: o.since ? "transfer" : "join", via: o.via || "", paid: !!o.paid, amount: o.amount || (o.club.price || 0) * 100 }] };
    const ins = await sb(URL_, KEY, "members", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    if (ins.ok && Array.isArray(ins.data) && ins.data[0]) return ins.data[0];
    const msg = JSON.stringify(ins.data || ""); if (!/duplicate|23505/.test(msg)) break;
  }
  return null;
}
// Événements d'abonnement (webhook) : renouvellement payé, échec, résiliation
async function clubEvent(URL_, KEY, acct, type, obj) {
  const subId = type.indexOf("invoice.") === 0 ? (typeof obj.subscription === "string" ? obj.subscription : (obj.subscription && obj.subscription.id)) : obj.id;
  if (!subId) return { ignored: true };
  const r = await sb(URL_, KEY, "members?stripe_sub=eq." + encodeURIComponent(subId) + "&select=*");
  const mb = r.ok && Array.isArray(r.data) && r.data[0]; if (!mb) return { ignored: true, reason: "membre inconnu" };
  const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(mb.blog_id) + "&select=data");
  const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
  const c0 = (Array.isArray(cfg.clubs) ? cfg.clubs : []).filter(function (c) { return c && String(c.id) === String(mb.club_id); })[0];
  const cl = c0 ? { incl: (Array.isArray(c0.incl) ? c0.incl : []).map(function (i) { return { name: String(i && i.name || "").trim(), qty: Math.max(1, parseInt(i && i.qty, 10) || 1) }; }).filter(function (i) { return i.name; }) } : null;
  let set = null;
  if (type === "invoice.paid") {
    if (obj.billing_reason !== "subscription_cycle") return { ignored: true, reason: obj.billing_reason };
    const ln = obj.lines && obj.lines.data && obj.lines.data[0]; const per = (ln && ln.period) || {};
    const ps = per.start ? new Date(per.start * 1000) : new Date(), pe = per.end ? new Date(per.end * 1000) : (function () { const d = new Date(ps); d.setMonth(d.getMonth() + 1); return d; })();
    if (mb.period_start && Math.abs(new Date(mb.period_start) - ps) < 60000) return { already: true };
    set = rollPeriod(mb, cl, ps, pe, "stripe", obj.amount_paid || 0);
  } else if (type === "invoice.payment_failed") {
    set = { status: "past_due", updated_at: new Date().toISOString(), log: (Array.isArray(mb.log) ? mb.log : []).concat([{ at: new Date().toISOString(), ev: "payment_failed" }]).slice(-60) };
    await sendClubEmails(Object.assign({}, mb, { brand: String(cfg.name || "").trim() || "L'institut", replyTo: cfg.email || "", ownerEmail: cfg.email || "", ownerLang: cfg.ownerLang === "en" ? "en" : "fr", blog: mb.blog_id, terms: String(cfg.clubTerms || ""), phone: cfg.phone || "" }), "past_due");
  } else if (type === "customer.subscription.deleted") {
    set = { status: "ended", cancel_at: mb.cancel_at || new Date().toISOString(), updated_at: new Date().toISOString(), log: (Array.isArray(mb.log) ? mb.log : []).concat([{ at: new Date().toISOString(), ev: "ended" }]).slice(-60) };
  } else if (type === "customer.subscription.updated") {
    const ca = obj.cancel_at ? new Date(obj.cancel_at * 1000).toISOString() : null;
    if ((ca || null) === (mb.cancel_at || null)) return { ignored: true };
    set = { cancel_at: ca, updated_at: new Date().toISOString() };
  }
  if (!set) return { ignored: true };
  const u = await sb(URL_, KEY, "members?id=eq." + encodeURIComponent(mb.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(set) });
  return { ok: u.ok, number: mb.number, type: type };
}
// E-mails club : bienvenue (membre + propriétaire), échec de paiement (propriétaire)
async function sendClubEmails(m, kind) {
  const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK) return false;
  const en = m.lang === "en", oen = m.ownerLang === "en";
  const card = BASE_URL + "/membre.html?b=" + encodeURIComponent(m.blog) + "&m=" + encodeURIComponent(memberTokMake(m.id, m.blog)) + (en ? "&lang=en" : "");
  const fmt = function (d) { return d ? new Date(d).toLocaleDateString(en ? "en-GB" : "fr-CH", { day: "numeric", month: "long", year: "numeric" }) : ""; };
  const incl = (Array.isArray(m.incl) ? m.incl : []).map(function (i) { return '<li>' + i.qty + ' × ' + esc(i.name) + '</li>'; }).join('');
  async function send(to, subject, html, replyTo) {
    try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: esc(m.brand) + " <" + FROM + ">", to: [to], subject: subject, html: html, reply_to: replyTo || undefined }) }); return r.ok; } catch (e) { return false; }
  }
  const wrap = function (title, body) {
    return '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#4A333A"><div style="background:#FCF5F3;border:1px solid #F4E4E8;border-radius:16px;padding:26px 28px">' +
      '<div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#B295A0;text-align:center">' + esc(m.brand) + ' · Privilege Club</div>' +
      '<div style="font-family:Georgia,serif;font-size:24px;margin:10px 0 14px;text-align:center">' + title + '</div>' + body + '</div></div>';
  };
  if (kind === "past_due") {
    if (!m.ownerEmail) return false;
    return send(m.ownerEmail, (oen ? "Membership payment failed · " : "Paiement d'abonnement échoué · ") + (m.name || m.email), wrap(oen ? "Payment failed" : "Paiement échoué", '<p style="font-size:14px;line-height:1.6">' + esc(m.name || "") + ' · ' + esc(m.club_name) + ' · ' + esc(m.number) + '<br>' + (oen ? "Stripe will retry automatically; the member's inclusions are on hold until it goes through. You can contact her: " : "Stripe réessaiera automatiquement ; les inclusions sont suspendues jusqu'au règlement. Tu peux la contacter : ") + esc(m.email) + (m.phone ? ' · ' + esc(m.phone) : '') + '</p>'), m.replyTo);
  }
  const body = '<p style="font-size:14px;line-height:1.6;margin:0 0 12px">' + (en ? "Welcome to the " : "Bienvenue dans le ") + '<b>' + esc(m.club_name) + '</b>' + (en ? ". Your membership number:" : ". Votre numéro de membre :") + '</p>' +
    '<div style="font-family:monospace;font-size:24px;letter-spacing:.12em;background:#fff;border:1px dashed #E88FA8;border-radius:10px;padding:10px 14px;display:inline-block;margin:0 0 14px">' + esc(m.number) + '</div>' +
    '<p style="font-size:14px;line-height:1.6;margin:0 0 6px"><b>' + (en ? "Included every month" : "Inclus chaque mois") + '</b></p><ul style="font-size:14px;line-height:1.7;margin:0 0 12px;padding-left:20px">' + incl + '</ul>' +
    (m.pct ? '<p style="font-size:14px;line-height:1.6;margin:0 0 12px">' + (en ? "−" + m.pct + "% on additional treatments" : "−" + m.pct + " % sur les soins additionnels") + (m.pct_products ? (en ? ", −" + m.pct_products + "% on products" : ", −" + m.pct_products + " % sur les produits") : "") + '</p>' : (m.pct_products ? '<p style="font-size:14px;margin:0 0 12px">' + (en ? "−" + m.pct_products + "% on products" : "−" + m.pct_products + " % sur les produits") + '</p>' : '')) +
    '<p style="font-size:13px;color:#8C857A;line-height:1.6;margin:0 0 16px">' + (m.started_at && m.period_start && new Date(m.started_at) < new Date(new Date(m.period_start).getTime() - 86400000) ? (en ? "Member since " : "Membre depuis le ") + esc(fmt(m.started_at)) + '<br>' : '') + (en ? "Current month: " : "Mois en cours : ") + esc(fmt(m.period_start)) + ' → ' + esc(fmt(m.period_end)) + (m.min_until ? '<br>' + (en ? "Minimum commitment until " : "Engagement minimum jusqu'au ") + esc(fmt(m.min_until)) : '') + '</p>' +
    '<p style="text-align:center;margin:0 0 16px"><a href="' + esc(card) + '" style="display:inline-block;background:#B5567F;color:#fff;text-decoration:none;padding:12px 22px;border-radius:100px;font-weight:600">' + (en ? "My membership card" : "Ma carte de membre") + '</a></p>' +
    '<p style="font-size:13px;line-height:1.6;color:#8C857A;margin:0">' + (en ? "To book your included treatments, simply contact the salon or book online with this email address. " : "Pour réserver vos soins inclus, contactez le salon ou réservez en ligne avec cette adresse e-mail. ") + (m.terms ? '<br><br>' + esc(m.terms) : '') + '</p>';
  const okC = m.email ? await send(m.email, (en ? "Welcome to the " : "Bienvenue au ") + m.club_name + " · " + m.number, wrap(en ? "Welcome!" : "Bienvenue !", body), m.replyTo) : false;
  if (m.ownerEmail) await send(m.ownerEmail, (oen ? "New member · " : "Nouvelle membre · ") + (m.name || m.email) + " · " + m.club_name, wrap(oen ? "New member" : "Nouvelle membre", '<p style="font-size:14px;line-height:1.6">' + esc(m.name || "") + ' · ' + esc(m.email) + (m.phone ? ' · ' + esc(m.phone) : '') + '<br>' + esc(m.club_name) + ' · ' + esc(m.number) + ' · ' + (m.pay_mode === "stripe" ? (oen ? "card (automatic)" : "carte (automatique)") : (oen ? "manual payment" : "paiement manuel")) + '<br>' + (oen ? "Plan her first appointments from the app (Privilege Club → Membres)." : "Planifie ses premiers rendez-vous depuis l'app (Privilege Club → Membres).") + '</p>'), m.replyTo);
  return okC;
}

async function sendPackEmail(g) {
  const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK) return false;
  const en = g.lang === "en";
  const exp = new Date(g.expires_at).toLocaleDateString(en ? "en-GB" : "fr-CH", { day: "numeric", month: "long", year: "numeric" });
  const book = BASE_URL + "/reserver.html?b=" + encodeURIComponent(g.blog) + "&v=beauty&name=" + encodeURIComponent(g.brand) + "&gift=" + encodeURIComponent(g.code) + (en ? "&lang=en" : "");
  const items = (g.items || []).map(esc).join(", ");
  const html = '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#4A333A">' +
    '<div style="background:#FCF5F3;border:1px solid #F4E4E8;border-radius:16px;padding:26px 28px;text-align:center">' +
    '<div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#B295A0">' + esc(g.brand) + '</div>' +
    '<div style="font-family:Georgia,serif;font-size:26px;margin:10px 0 4px">' + esc(g.pack_name) + '</div>' +
    '<div style="font-family:Georgia,serif;font-size:40px;font-weight:700;color:#B5567F;margin:10px 0">' + (g.follow ? g.left + " / " + g.sessions + (en ? " left" : " restantes") : g.sessions + (en ? " sessions" : " séances")) + '</div>' +
    '<div style="font-size:13px;color:#8C857A">Code</div>' +
    '<div style="font-family:monospace;font-size:24px;letter-spacing:.12em;background:#fff;border:1px dashed #E88FA8;border-radius:10px;padding:10px 14px;display:inline-block;margin:6px 0 14px">' + esc(g.code) + '</div>' +
    '<p style="font-size:14px;line-height:1.6;margin:0 0 16px">' + (en ? "Enter this code when booking one of these treatments and one session is deducted automatically. You can also give it at the salon." : "Indiquez ce code lors de la réservation d'un de ces soins : une séance est décomptée automatiquement. Vous pouvez aussi le donner au salon.") + (items ? '<br><span style="font-size:13px;color:#8C857A">' + items + '</span>' : '') + '</p>' +
    '<a href="' + esc(book) + '" style="display:inline-block;background:#B5567F;color:#fff;text-decoration:none;padding:12px 22px;border-radius:100px;font-weight:600">' + (en ? "Book a session" : "Réserver une séance") + '</a>' +
    (g.id ? '<p style="margin:14px 0 0;font-size:14px"><a href="' + esc(packUrl(g.id, g.blog)) + '" style="color:#B5567F;font-weight:600">' + (en ? "See my sessions and what is left" : "Voir mes séances et ce qu'il me reste") + '</a></p>' : '') +
    '<p style="font-size:12px;color:#8C857A;margin:16px 0 0">' + (en ? "Valid until " : "Valable jusqu'au ") + esc(exp) + '</p>' +
    '</div></div>';
  try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: esc(g.brand) + " <" + FROM + ">", to: [g.buyer_email], subject: (g.follow ? (en ? "Follow your pack " : "Suivez votre pack ") : en ? "Your session pack " : "Votre pack de séances ") + g.pack_name + " 🎁", html: html, reply_to: g.replyTo || undefined }) }); return r.ok; } catch (e) { return false; }
}

// E-mails commande : "new" → cliente (reçue) + propriétaire (à préparer) ; "ready" → cliente (prête à retirer)
async function sendOrderEmail(o, kind) {
  const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK) return false;
  const en = o.lang === "en";
  const chf = function (c) { return S.chf(c); };
  const lines = (o.items || []).map(function (it) { return '<tr><td style="padding:4px 0">' + esc(it.name) + ' × ' + it.qty + '</td><td style="text-align:right;padding:4px 0">' + chf(it.price * 100 * it.qty) + '</td></tr>'; }).join('');
  function card(title, intro, foot) {
    return '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#4A333A">' +
      '<div style="background:#FCF5F3;border:1px solid #F4E4E8;border-radius:16px;padding:26px 28px">' +
      '<div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#B295A0;text-align:center">' + esc(o.brand) + '</div>' +
      '<div style="font-family:Georgia,serif;font-size:24px;margin:10px 0 4px;text-align:center">' + title + '</div>' +
      '<div style="text-align:center;font-size:13px;color:#8C857A;margin-bottom:14px">' + (en ? "Order " : "Commande ") + esc(o.number) + '</div>' +
      '<p style="font-size:14px;line-height:1.6;margin:0 0 14px">' + intro + '</p>' +
      '<table style="width:100%;border-collapse:collapse;font-size:14px;border-top:1px solid #F4E4E8;border-bottom:1px solid #F4E4E8;padding:6px 0">' + lines + '<tr><td style="padding:8px 0;font-weight:700">Total</td><td style="text-align:right;padding:8px 0;font-weight:700">' + chf(o.amount) + '</td></tr></table>' +
      (o.note ? '<p style="font-size:13px;color:#8C857A;margin:12px 0 0">' + (en ? "Note: " : "Note : ") + esc(o.note) + '</p>' : '') +
      '<p style="font-size:13px;color:#8C857A;margin:16px 0 0">' + foot + '</p>' +
      '</div></div>';
  }
  async function send(to, subject, html, replyTo) {
    try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: esc(o.brand) + " <" + FROM + ">", to: [to], subject: subject, html: html, reply_to: replyTo || undefined }) }); return r.ok; } catch (e) { return false; }
  }
  const where = (o.address ? esc(o.address) : "") + (o.phone ? (o.address ? " · " : "") + esc(o.phone) : "");
  if (kind === "ready") {
    return send(o.buyer_email, (en ? "Your order is ready " : "Votre commande est prête ") + o.number, card(en ? "Ready for pickup" : "Prête à retirer", en ? "Your order is ready: come and pick it up at the salon whenever you like." : "Votre commande est prête : passez la retirer au salon quand vous le souhaitez.", where), o.replyTo);
  }
  const okC = await send(o.buyer_email, (en ? "Order received " : "Commande reçue ") + o.number, card(en ? "Thank you!" : "Merci !", en ? "We have received your order and payment. We will email you as soon as it is ready for pickup at the salon." : "Nous avons bien reçu votre commande et votre paiement. Nous vous écrivons dès qu'elle est prête à retirer au salon.", where), o.replyTo);
  if (o.ownerEmail) {
    const oen = String(o.ownerLang || "fr").toLowerCase() === "en";
    await send(o.ownerEmail, (oen ? "New order to prepare " : "Nouvelle commande à préparer ") + o.number + " · " + esc(o.buyer_name || o.buyer_email), card(oen ? "New order (paid)" : "Nouvelle commande (payée)", (oen ? "Customer: " : "Cliente : ") + esc(o.buyer_name || "") + " · " + esc(o.buyer_email || "") + (o.buyer_phone ? " · " + esc(o.buyer_phone) : "") + "<br>" + (oen ? "Mark it « ready » in the app (Paiements en ligne → Commandes) to notify the customer." : "Marque-la « prête » dans l'app (Paiements en ligne → Commandes) pour prévenir la cliente."), ""), o.buyer_email);
  }
  return okC;
}
