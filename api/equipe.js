// .HOSPIRE PRO — « Écran Équipe » (beauté) : les rendez-vous du jour pour le personnel, en lecture seule.
// GET /api/equipe?b=BLOGID&t=TOKEN[&d=YYYY-MM-DD]
// Le jeton vit dans etab_config.equipe_token (régénérable depuis l'app). Sans jeton valide : 404, sans détail.
// Ne renvoie QUE : heure, prestation, praticienne(s)/salle, prénom + initiale, téléphone, notes, statut, paiement, 1re visite.
// Jamais : e-mail, prix, historique, statistiques. Rien n'est journalisé.
const crypto = require("crypto");

function json(res, code, obj) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  res.status(code).json(obj);
}
async function sb(URL_, KEY, path) {
  const r = await fetch(URL_ + "/rest/v1/" + path, { headers: { apikey: KEY, Authorization: "Bearer " + KEY } });
  const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch (e) { d = null; }
  return { ok: r.ok, status: r.status, data: d };
}
function zonedToUtc(dateStr, timeStr, tz) {
  const naive = new Date(dateStr + "T" + timeStr + ":00Z");
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = {}; fmt.formatToParts(naive).forEach(function (x) { p[x.type] = x.value; });
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +(p.hour === "24" ? "00" : p.hour), +p.minute, +p.second);
  return new Date(naive.getTime() - (asUTC - naive.getTime()));
}
function todayIn(tz) {
  const p = {}; new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).forEach(function (x) { p[x.type] = x.value; });
  return p.year + "-" + p.month + "-" + p.day;
}
function safeEq(a, b) {
  a = Buffer.from(String(a || "")); b = Buffer.from(String(b || ""));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}
// « Sarah Martin » → « Sarah M. » ; « sarah » → « Sarah »
function shortName(n) {
  const parts = String(n || "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (!parts.length) return "";
  const first = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
  return parts.length > 1 ? first + " " + parts[parts.length - 1].charAt(0).toUpperCase() + "." : first;
}
function payState(x) {
  const ps = String(x.payment_status || x.pay_status || "").toLowerCase();
  if (ps === "pack") return "pack";
  if (ps === "member") return "member";
  if (ps === "voucher") return "voucher";
  if (ps === "deposit" || ps === "acompte" || x.deposit_paid_at) return "deposit";
  if (ps === "card" || ps === "guarantee") return "card";
  if (ps === "paid" || ps === "payé" || x.paid_at) return "paid";
  return "onsite";
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") return json(res, 200, {});
  if (req.method !== "GET") return json(res, 405, { error: "GET requis" });
  const URL_ = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!URL_ || !KEY) return json(res, 500, { error: "Config manquante" });
  const q = req.query || {};
  const blogId = String(q.b || q.blogId || "").trim(), tok = String(q.t || "").trim();
  if (!blogId || !tok || tok.length < 16) return json(res, 404, { error: "Lien invalide" });

  const ec = await sb(URL_, KEY, "etab_config?blog_id=eq." + encodeURIComponent(blogId) + "&select=equipe_token");
  const row = ec.ok && Array.isArray(ec.data) && ec.data[0];
  if (!row || !row.equipe_token || !safeEq(row.equipe_token, tok)) return json(res, 404, { error: "Lien invalide" });

  const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(blogId) + "&select=data");
  const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
  if (cfg.mode !== "beauty") return json(res, 404, { error: "Lien invalide" });
  const tz = cfg.tz || "Europe/Zurich";
  const today = todayIn(tz);
  let d = String(q.d || "").trim(); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) d = today;
  // fenêtre : aujourd'hui ... +7 jours, pas de passé
  const lim = new Date(zonedToUtc(today, "00:00", tz).getTime() + 7 * 86400000).toISOString().slice(0, 10);
  if (d < today || d > lim) d = today;

  const stR = await sb(URL_, KEY, "resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name&order=sort.asc");
  const staff = (stR.data || []).map(function (s) { return { id: String(s.id), name: s.name }; });
  const rooms = (Array.isArray(cfg.rooms) ? cfg.rooms : []).filter(function (r) { return r && r.id; }).map(function (r) { return { id: String(r.id), name: r.name || r.id }; });

  const s0 = zonedToUtc(d, "00:00", tz), s1 = new Date(s0.getTime() + 24 * 3600000);
  const rr = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blogId) + "&date_time=gte." + s0.toISOString() + "&date_time=lt." + s1.toISOString() + "&select=*&order=date_time.asc");
  const rows = rr.ok && Array.isArray(rr.data) ? rr.data : [];
  const lang = String(cfg.ownerLang || cfg.lang || "fr").toLowerCase() === "en" ? "en" : "fr";

  // 1re visite : aucune réservation passée (non annulée) avec le même téléphone (9 derniers chiffres) ou e-mail.
  // Les téléphones sont stockés tels que saisis (espaces, +41/0041…) → normalisation côté serveur, pas de filtre SQL.
  const seen = {};
  if (rows.length) {
    const hr = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.cancelled&date_time=lt." + s0.toISOString() + "&select=phone,email&order=date_time.desc&limit=5000");
    (hr.ok && Array.isArray(hr.data) ? hr.data : []).forEach(function (x) { const p = String(x.phone || "").replace(/\D/g, "").slice(-9), e = String(x.email || "").toLowerCase().trim(); if (p.length >= 7) seen["p" + p] = 1; if (e) seen["e" + e] = 1; });
  }
  const nowMs = Date.now();
  const items = rows.map(function (x) {
    const p = String(x.phone || "").replace(/\D/g, "").slice(-9), e = String(x.email || "").toLowerCase().trim();
    const first = !(p.length >= 7 && seen["p" + p]) && !(e && seen["e" + e]);
    const who = [x.staff_id, x.staff2_id].filter(Boolean).map(String);
    const cancelled = x.status === "cancelled";
    const cAt = x.cancelled_at || (cancelled ? x.updated_at : null);
    return {
      id: String(x.id), s: x.date_time, e: x.end_time,
      service: String(x.service || "").trim(), dur: parseInt(x.service_dur, 10) || null,
      staff: x.staff_pending ? [] : who, pendingStaff: !!x.staff_pending, room: x.room_id ? String(x.room_id) : null, seats: x.room_seats ? parseInt(x.room_seats, 10) : null,
      client: shortName(x.name), phone: String(x.phone || "").trim(),
      notes: String(x.notes || "").trim().slice(0, 300),
      status: cancelled ? "cancelled" : ((x.status === "pending" || x.status === "awaiting_payment") ? "pending" : "ok"),
      confirmed: !!x.client_confirmed_at,
      pay: payState(x), prio: !!x.member_prio, first: first, promo: String(x.promo_code || ""), voucher: String(x.voucher || ""),
      createdAt: x.created_at || null, cancelledAt: cAt || null,
      // « nouveau » = créé il y a moins de 2 h ; « annulé » affiché s'il l'a été il y a moins de 24 h
      fresh: !!(x.created_at && nowMs - new Date(x.created_at).getTime() < 2 * 3600000),
      recentCancel: !!(cancelled && cAt && nowMs - new Date(cAt).getTime() < 24 * 3600000)
    };
  }).filter(function (it) { return it.status !== "cancelled" || it.recentCancel; });

  const theme = {};
  try {
    const sc = await sb(URL_, KEY, "site_content?blog_id=eq." + encodeURIComponent(blogId) + "&select=data");
    const t = (sc.data && sc.data[0] && sc.data[0].data && sc.data[0].data.theme) || {};
    Object.keys(t).forEach(function (k) { const v = String(t[k] || ""); if (/^#[0-9a-f]{3,8}$/i.test(v)) theme[k] = v; });
  } catch (e) {}

  return json(res, 200, { ok: true, brand: String(cfg.name || "").trim() || "Institut", tz: tz, today: today, date: d, lang: lang, staff: staff, rooms: rooms, items: items, theme: theme, serverTime: new Date().toISOString() });
};
