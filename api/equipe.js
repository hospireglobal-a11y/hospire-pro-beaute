// .HOSPIRE PRO — « Écran Équipe » (beauté) : les rendez-vous du jour pour le personnel, en lecture seule.
// GET /api/equipe?b=BLOGID&t=TOKEN[&d=YYYY-MM-DD]           — écran partagé (lecture seule)
// GET /api/equipe?b=BLOGID&st=JETON_PERSO[&d=…]               — espace d'une praticienne (resa_staff.token) : + sa carte, ses absences
// POST {b, st, action:'absence'|'absenceDel'|'rdv', …}       — la praticienne gère son agenda : absences, rendez-vous à son nom
// Le jeton partagé vit dans etab_config.equipe_token (régénérable depuis l'app). Sans jeton valide : 404, sans détail.
// Lien perso : out.till + items[].charge → la page encaisse via /api/stripe (st), prix et droits contrôlés là-bas.
// Ne renvoie QUE : heure, prestation, praticienne(s)/salle, prénom + initiale, téléphone, notes, statut, paiement, 1re visite.
// Jamais : e-mail, prix, historique, statistiques. Rien n'est journalisé.
const crypto = require("crypto");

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
  const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch (e) { d = null; }
  return { ok: r.ok, status: r.status, data: d };
}
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
function nkey(v) { return String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim(); }
function fmtDT(iso, tz, lang) { try { return new Date(iso).toLocaleString(lang === "en" ? "en-GB" : "fr-CH", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); } catch (e) { return String(iso); } }
async function mailOwner(cfg, subject, html) {
  const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  const to = String(cfg.email || "").trim(); if (!RK || !to) return false;
  const brand = String(cfg.name || "").trim() || "L'institut";
  try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: esc(brand) + " <" + FROM + ">", to: [to], subject: subject, html: '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1A1510;font-size:14px;line-height:1.6">' + html + '</div>' }) }); return r.ok; } catch (e) { return false; }
}
async function mailTo(cfg, to, subject, html) {
  const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !to) return false;
  const brand = String(cfg.name || "").trim() || "L'institut";
  try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: esc(brand) + " <" + FROM + ">", to: [to], subject: subject, reply_to: String(cfg.email || "").trim() || undefined, html: '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1A1510;font-size:14px;line-height:1.6"><div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#8C857A;margin-bottom:10px">' + esc(brand) + '</div>' + html + '</div>' }) }); return r.ok; } catch (e) { return false; }
}
// Absences d'une praticienne : nettoyage (passé > 30 j retiré, 60 max), tri
function cleanAbs(arr) {
  const lim = Date.now() - 30 * 86400000;
  return (Array.isArray(arr) ? arr : []).filter(function (a) { return a && a.id && !isNaN(Date.parse(a.from)) && !isNaN(Date.parse(a.to)) && Date.parse(a.to) > lim; })
    .sort(function (a, b) { return Date.parse(a.from) - Date.parse(b.from); }).slice(-60);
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
  if (req.method !== "GET" && req.method !== "POST") return json(res, 405, { error: "GET requis" });
  const URL_ = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!URL_ || !KEY) return json(res, 500, { error: "Config manquante" });
  const isPost = req.method === "POST";
  let b = {}; if (isPost) { b = req.body || {}; if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = {}; } } }
  const q = isPost ? b : (req.query || {});
  const blogId = String(q.b || q.blogId || "").trim(), tok = String(q.t || "").trim(), stok = String(q.st || "").trim();
  if (!blogId || (!tok && !stok) || (tok && tok.length < 16) || (stok && stok.length < 16)) return json(res, 404, { error: "Lien invalide" });

  // Jeton partagé (écran) ou jeton personnel (praticienne)
  let me = null;
  if (stok) {
    const sr = await sb(URL_, KEY, "resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name,token,absences");
    const found = (sr.ok && Array.isArray(sr.data) ? sr.data : []).filter(function (x) { return x.token && safeEq(x.token, stok); })[0];
    if (!found) return json(res, 404, { error: "Lien invalide" });
    me = { id: String(found.id), name: found.name, absences: cleanAbs(found.absences) };
  } else {
    if (isPost) return json(res, 404, { error: "Lien invalide" });
    const ec = await sb(URL_, KEY, "etab_config?blog_id=eq." + encodeURIComponent(blogId) + "&select=equipe_token");
    const row = ec.ok && Array.isArray(ec.data) && ec.data[0];
    if (!row || !row.equipe_token || !safeEq(row.equipe_token, tok)) return json(res, 404, { error: "Lien invalide" });
  }

  const cfgR = await sb(URL_, KEY, "resa_config?blog_id=eq." + encodeURIComponent(blogId) + "&select=data");
  const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
  if (cfg.mode !== "beauty") return json(res, 404, { error: "Lien invalide" });
  const tz = cfg.tz || "Europe/Zurich";
  const lang0 = String(cfg.ownerLang || cfg.lang || "fr").toLowerCase() === "en" ? "en" : "fr";

  // ---------- Actions de la praticienne ----------
  if (isPost && me) {
    const action = String(b.action || "");
    if (action === "absence") {
      const from = Date.parse(b.from), to = Date.parse(b.to);
      if (isNaN(from) || isNaN(to) || to <= from) return json(res, 400, { error: "Dates invalides" });
      if (to - from > 62 * 86400000) return json(res, 400, { error: "Absence trop longue (62 jours max.)" });
      const reason = String(b.reason || "").replace(/\s+/g, " ").trim().slice(0, 60) || "absence";
      const a = { id: "a" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), from: new Date(from).toISOString(), to: new Date(to).toISOString(), reason: reason, by: "staff", at: new Date().toISOString() };
      const list = cleanAbs(me.absences.concat([a]));
      const u = await sb(URL_, KEY, "resa_staff?id=eq." + encodeURIComponent(me.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ absences: list }) });
      if (!u.ok) return json(res, 502, { error: "Enregistrement impossible" });
      mailOwner(cfg, (lang0 === "en" ? "Absence · " : "Absence · ") + me.name + " · " + reason, "<p><b>" + esc(me.name) + "</b> " + (lang0 === "en" ? "has declared an absence" : "a déclaré une absence") + " : <b>" + esc(reason) + "</b><br>" + esc(fmtDT(a.from, tz, lang0)) + " → " + esc(fmtDT(a.to, tz, lang0)) + "</p><p style=\"color:#8C857A;font-size:13px\">" + (lang0 === "en" ? "Online booking will not offer this therapist during that time. You can edit it in the app (Settings → team)." : "La réservation en ligne ne proposera pas cette praticienne sur cette plage. Modifiable dans l'app (Configuration → équipe).") + "</p>").catch(function () {});
      return json(res, 200, { ok: true, absences: list });
    }
    if (action === "absenceDel") {
      const id = String(b.id || "");
      const list = me.absences.filter(function (a) { return a.id !== id; });
      const u = await sb(URL_, KEY, "resa_staff?id=eq." + encodeURIComponent(me.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ absences: list }) });
      if (!u.ok) return json(res, 502, { error: "Enregistrement impossible" });
      return json(res, 200, { ok: true, absences: list });
    }
    if (action === "rdv") {
      // Rendez-vous ajouté par la praticienne, à son nom. Contrôles : prestation connue, chevauchement sur elle, salle, horaires (sauf force).
      const name = String(b.name || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const date = String(b.date || ""), time = String(b.time || "");
      if (!name) return json(res, 400, { error: lang0 === "en" ? "Client name required" : "Nom de la cliente requis" });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return json(res, 400, { error: "Date / heure invalides" });
      const scR = await sb(URL_, KEY, "site_content?blog_id=eq." + encodeURIComponent(blogId) + "&select=data");
      const carte = (scR.data && scR.data[0] && scR.data[0].data && Array.isArray(scR.data[0].data.carte)) ? scR.data[0].data.carte : [];
      const names = (Array.isArray(b.services) ? b.services : [b.service]).map(function (x) { return String(x || "").trim(); }).filter(Boolean).slice(0, 3);
      const items = names.map(function (n) { const k = nkey(n); return carte.filter(function (d) { return d && nkey(d.name) === k; })[0]; });
      if (!names.length || items.some(function (x) { return !x; })) return json(res, 400, { error: lang0 === "en" ? "Choose a treatment" : "Choisis une prestation" });
      if (items.some(function (d) { return parseInt(d.nstaff, 10) > 1; })) return json(res, 400, { error: lang0 === "en" ? "Duo treatments (2 therapists) are created by the manager." : "Les soins en duo (2 praticiennes) sont créés par la responsable." });
      if (items.some(function (d) { return Array.isArray(d.staff) && d.staff.length && d.staff.map(String).indexOf(me.id) < 0; })) return json(res, 400, { error: lang0 === "en" ? "You are not set up for this treatment." : "Tu n'es pas autorisée sur cette prestation." });
      const dur = items.reduce(function (a, d) { return a + (parseInt(d.dur, 10) || 0); }, 0);
      if (!dur) return json(res, 400, { error: "Durée inconnue" });
      const sUtc = zonedToUtc(date, time, tz), eUtc = new Date(sUtc.getTime() + dur * 60000);
      if (sUtc.getTime() < Date.now() - 3600000) return json(res, 400, { error: lang0 === "en" ? "That time is in the past." : "Cette heure est passée." });
      // horaires d'ouverture (la praticienne peut forcer : soirées privées)
      const DAYK = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], wins = ((cfg.windows || {})[DAYK[new Date(date + "T12:00:00Z").getUTCDay()]]) || [];
      const hm = function (t) { const m = /^(\d{1,2}):(\d{2})/.exec(t || ""); return m ? (+m[1] * 60 + +m[2]) : null; };
      const sm = hm(time), em = sm + dur;
      const inside = wins.some(function (w) { const a = hm(w.start), z = hm(w.end); return a != null && z != null && sm >= a && em <= z; });
      if (!inside && !b.force) return json(res, 409, { code: "hours", error: (wins.length ? (lang0 === "en" ? "Outside opening hours (" : "Hors des horaires d'ouverture (") + wins.map(function (w) { return w.start + "–" + w.end; }).join(", ") + ")." : (lang0 === "en" ? "Closed that day." : "Jour fermé.")) });
      // chevauchement sur moi
      const oc = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.cancelled&or=(staff_id.eq." + encodeURIComponent(me.id) + ",staff2_id.eq." + encodeURIComponent(me.id) + ")&date_time=lt." + eUtc.toISOString() + "&end_time=gt." + sUtc.toISOString() + "&select=id&limit=1");
      if (oc.ok && Array.isArray(oc.data) && oc.data.length) return json(res, 409, { code: "busy", error: lang0 === "en" ? "You already have an appointment at that time." : "Tu as déjà un rendez-vous à cette heure." });
      if (me.absences.some(function (a) { return Date.parse(a.from) < eUtc.getTime() && Date.parse(a.to) > sUtc.getTime(); })) return json(res, 409, { code: "absent", error: lang0 === "en" ? "You are marked absent at that time." : "Tu es notée absente à cette heure." });
      // salle
      let room = null, seats = 1;
      const rooms = Array.isArray(cfg.rooms) ? cfg.rooms : [];
      items.forEach(function (d) { if (d.room && rooms.some(function (r) { return r.id === d.room; })) { room = d.room; seats = Math.max(seats, parseInt(d.seats, 10) || 1); } });
      if (room) {
        const rr = rooms.filter(function (r) { return r.id === room; })[0], cap = Math.max(1, parseInt(rr.cap, 10) || 1);
        const ru = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.cancelled&room_id=eq." + encodeURIComponent(room) + "&date_time=lt." + eUtc.toISOString() + "&end_time=gt." + sUtc.toISOString() + "&select=room_seats");
        const used = (ru.ok && Array.isArray(ru.data) ? ru.data : []).reduce(function (a, x) { return a + (parseInt(x.room_seats, 10) || 1); }, 0);
        if (used + seats > cap) return json(res, 409, { code: "room", error: "« " + (rr.name || room) + " » " + (lang0 === "en" ? "is full at that time." : "est complète à cette heure.") });
      }
      const phone = String(b.phone || "").trim().slice(0, 40), email = String(b.email || "").trim().slice(0, 120), notes = String(b.notes || "").trim().slice(0, 500);
      const row = { blog_id: blogId, name: name, phone: phone, email: email, contact: phone || email, adults: 1, children: 0, covers: 1, date_time: sUtc.toISOString(), end_time: eUtc.toISOString(), source: "équipe", notes: notes, status: "confirmed", consent: true, staff_id: me.id, staff2_id: null, service: names.join(" + "), service_dur: dur, staff_pending: false, room_id: room, room_seats: room ? seats : null };
      const ins = await sb(URL_, KEY, "reservations", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
      if (!ins.ok || !Array.isArray(ins.data) || !ins.data[0]) { const m = JSON.stringify(ins.data || ""); return json(res, 409, { error: /no_overlap/.test(m) ? (lang0 === "en" ? "That slot was just taken." : "Ce créneau vient d'être pris.") : (lang0 === "en" ? "Could not save." : "Enregistrement impossible.") }); }
      const id = ins.data[0].id;
      // confirmation à la cliente (même e-mail que l'app) + alerte à la responsable
      if (email && b.sendMail !== false) {
        try {
          const bookH = require("./book.js");
          await new Promise(function (resolve) { const fr = { setHeader: function () {}, status: function () { return fr; }, json: function () { resolve(); }, end: function () { resolve(); } };
            bookH({ method: "POST", query: {}, headers: {}, body: { action: "notify", beauty: true, id: id, blogId: blogId, brandName: String(cfg.name || "").trim(), name: name, email: email, dt: sUtc.toISOString(), service: row.service, staff: me.name } }, fr).then(resolve, resolve); });
        } catch (e) {}
      }
      mailOwner(cfg, (lang0 === "en" ? "New appointment added by " : "Nouveau RDV ajouté par ") + me.name + " · " + name, "<p><b>" + esc(me.name) + "</b> " + (lang0 === "en" ? "added an appointment:" : "a ajouté un rendez-vous :") + "</p><p><b>" + esc(name) + "</b>" + (phone ? " · " + esc(phone) : "") + "<br>" + esc(row.service) + " · " + dur + " min<br>" + esc(fmtDT(row.date_time, tz, lang0)) + (notes ? "<br><i>" + esc(notes) + "</i>" : "") + "</p>").catch(function () {});
      return json(res, 200, { ok: true, id: id });
    }
    if (action === "rdvMove" || action === "rdvCancel") {
      // Déplacer / annuler un de SES rendez-vous (staff_id = elle, pas de 2ᵉ praticienne, pas déjà passé)
      const id = String(b.id || "");
      const xr = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(id) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*");
      const x = xr.ok && Array.isArray(xr.data) && xr.data[0];
      if (!x || String(x.staff_id) !== me.id) return json(res, 404, { error: lang0 === "en" ? "Not your appointment." : "Ce rendez-vous n'est pas le tien." });
      if (x.staff2_id) return json(res, 400, { error: lang0 === "en" ? "Duo appointments are managed by the manager." : "Les rendez-vous en duo sont gérés par la responsable." });
      if (x.status === "cancelled") return json(res, 400, { error: lang0 === "en" ? "Already cancelled." : "Déjà annulé." });
      if (new Date(x.end_time).getTime() < Date.now()) return json(res, 400, { error: lang0 === "en" ? "This appointment is over." : "Ce rendez-vous est passé." });
      const who = x.name || "", svc = String(x.service || "");
      if (action === "rdvCancel") {
        const u = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelled", cancelled_at: new Date().toISOString() }) });
        if (!u.ok) { const u2 = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "cancelled" }) }); if (!u2.ok) return json(res, 502, { error: "Enregistrement impossible" }); }
        mailOwner(cfg, (lang0 === "en" ? "Appointment cancelled by " : "RDV annulé par ") + me.name + " · " + who, "<p><b>" + esc(me.name) + "</b> " + (lang0 === "en" ? "cancelled an appointment:" : "a annulé un rendez-vous :") + "</p><p><b>" + esc(who) + "</b>" + (x.phone ? " · " + esc(x.phone) : "") + "<br>" + esc(svc) + "<br>" + esc(fmtDT(x.date_time, tz, lang0)) + "</p>").catch(function () {});
        if (x.email) mailTo(cfg, x.email, (x.lang === "en" ? "Your appointment has been cancelled · " : "Votre rendez-vous a été annulé · ") + (String(cfg.name || "").trim() || "Institut"), "<p>" + (x.lang === "en" ? "Your appointment has been cancelled:" : "Votre rendez-vous a été annulé :") + "</p><p><b>" + esc(svc) + "</b><br>" + esc(fmtDT(x.date_time, tz, x.lang === "en" ? "en" : "fr")) + "</p><p style=\"color:#8C857A;font-size:13px\">" + (x.lang === "en" ? "Please contact us to book another time." : "Contactez-nous pour choisir un autre moment.") + (cfg.phone ? " " + esc(cfg.phone) : "") + "</p>").catch(function () {});
        return json(res, 200, { ok: true });
      }
      // rdvMove
      const date = String(b.date || ""), time = String(b.time || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return json(res, 400, { error: "Date / heure invalides" });
      const dur = parseInt(x.service_dur, 10) || Math.round((new Date(x.end_time) - new Date(x.date_time)) / 60000) || 60;
      const sUtc = zonedToUtc(date, time, tz), eUtc = new Date(sUtc.getTime() + dur * 60000);
      if (sUtc.getTime() < Date.now() - 3600000) return json(res, 400, { error: lang0 === "en" ? "That time is in the past." : "Cette heure est passée." });
      const DAYK = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], wins = ((cfg.windows || {})[DAYK[new Date(date + "T12:00:00Z").getUTCDay()]]) || [];
      const hm = function (t) { const m = /^(\d{1,2}):(\d{2})/.exec(t || ""); return m ? (+m[1] * 60 + +m[2]) : null; };
      const sm = hm(time), em = sm + dur;
      const inside = wins.some(function (w) { const a = hm(w.start), z = hm(w.end); return a != null && z != null && sm >= a && em <= z; });
      if (!inside && !b.force) return json(res, 409, { code: "hours", error: (wins.length ? (lang0 === "en" ? "Outside opening hours (" : "Hors des horaires d'ouverture (") + wins.map(function (w) { return w.start + "–" + w.end; }).join(", ") + ")." : (lang0 === "en" ? "Closed that day." : "Jour fermé.")) });
      const oc = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.cancelled&id=neq." + encodeURIComponent(id) + "&or=(staff_id.eq." + encodeURIComponent(me.id) + ",staff2_id.eq." + encodeURIComponent(me.id) + ")&date_time=lt." + eUtc.toISOString() + "&end_time=gt." + sUtc.toISOString() + "&select=id&limit=1");
      if (oc.ok && Array.isArray(oc.data) && oc.data.length) return json(res, 409, { code: "busy", error: lang0 === "en" ? "You already have an appointment at that time." : "Tu as déjà un rendez-vous à cette heure." });
      if (me.absences.some(function (a) { return Date.parse(a.from) < eUtc.getTime() && Date.parse(a.to) > sUtc.getTime(); })) return json(res, 409, { code: "absent", error: lang0 === "en" ? "You are marked absent at that time." : "Tu es notée absente à cette heure." });
      if (x.room_id) {
        const rooms = Array.isArray(cfg.rooms) ? cfg.rooms : [], rr = rooms.filter(function (r) { return r.id === x.room_id; })[0], cap = rr ? Math.max(1, parseInt(rr.cap, 10) || 1) : 1, seats = parseInt(x.room_seats, 10) || 1;
        const ru = await sb(URL_, KEY, "reservations?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.cancelled&id=neq." + encodeURIComponent(id) + "&room_id=eq." + encodeURIComponent(x.room_id) + "&date_time=lt." + eUtc.toISOString() + "&end_time=gt." + sUtc.toISOString() + "&select=room_seats");
        const used = (ru.ok && Array.isArray(ru.data) ? ru.data : []).reduce(function (a, y) { return a + (parseInt(y.room_seats, 10) || 1); }, 0);
        if (used + seats > cap) return json(res, 409, { code: "room", error: "« " + ((rr && rr.name) || x.room_id) + " » " + (lang0 === "en" ? "is full at that time." : "est complète à cette heure.") });
      }
      const u = await sb(URL_, KEY, "reservations?id=eq." + encodeURIComponent(id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ date_time: sUtc.toISOString(), end_time: eUtc.toISOString(), reminded: false }) });
      if (!u.ok) { const m = JSON.stringify(u.data || ""); return json(res, 409, { error: /no_overlap/.test(m) ? (lang0 === "en" ? "That slot was just taken." : "Ce créneau vient d'être pris.") : "Enregistrement impossible" }); }
      if (x.email && b.sendMail !== false) {
        try {
          const bookH = require("./book.js");
          await new Promise(function (resolve) { const fr = { setHeader: function () {}, status: function () { return fr; }, json: function () { resolve(); }, end: function () { resolve(); } };
            bookH({ method: "POST", query: {}, headers: {}, body: { action: "notify", beauty: true, id: id, blogId: blogId, brandName: String(cfg.name || "").trim(), name: who, email: x.email, dt: sUtc.toISOString(), service: svc, staff: me.name } }, fr).then(resolve, resolve); });
        } catch (e) {}
      }
      mailOwner(cfg, (lang0 === "en" ? "Appointment moved by " : "RDV déplacé par ") + me.name + " · " + who, "<p><b>" + esc(me.name) + "</b> " + (lang0 === "en" ? "moved an appointment:" : "a déplacé un rendez-vous :") + "</p><p><b>" + esc(who) + "</b><br>" + esc(svc) + "<br>" + esc(fmtDT(x.date_time, tz, lang0)) + " → <b>" + esc(fmtDT(sUtc.toISOString(), tz, lang0)) + "</b></p>").catch(function () {});
      return json(res, 200, { ok: true });
    }
    return json(res, 400, { error: "Action inconnue" });
  }
  if (isPost) return json(res, 405, { error: "GET requis" });
  const today = todayIn(tz);
  let d = String(q.d || "").trim(); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) d = today;
  // fenêtre : aujourd'hui ... +7 jours, pas de passé
  const lim = new Date(zonedToUtc(today, "00:00", tz).getTime() + 7 * 86400000).toISOString().slice(0, 10);
  if (d < today || d > lim) d = today;

  let stR = await sb(URL_, KEY, "resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name,absences,photo_url&order=sort.asc");
  if (!stR.ok) stR = await sb(URL_, KEY, "resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name,absences&order=sort.asc");
  if (!stR.ok) stR = await sb(URL_, KEY, "resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name&order=sort.asc");
  // Absences visibles par toute l'équipe (qui est là aujourd'hui ?) : plages + motif, 30 jours autour
  const staff = (stR.data || []).map(function (s) { return { id: String(s.id), name: s.name, photo: s.photo_url || null, absences: cleanAbs(s.absences).filter(function (a) { return Date.parse(a.to) > Date.now() - 86400000 && Date.parse(a.from) < Date.now() + 45 * 86400000; }).map(function (a) { return { id: a.id, from: a.from, to: a.to, reason: a.reason, by: a.by || "owner" }; }) }; });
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
  const nowMs = Date.now(), till = !!(me && cfg.ui === "v2" && cfg.staffTill !== false);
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
      mine: !!(me && String(x.staff_id) === me.id && !x.staff2_id && !cancelled),
      // à encaisser depuis son lien : son RDV (duo compris), aujourd'hui, pas encore réglé (contrôlé à nouveau par api/stripe)
      charge: !!(till && d === today && !cancelled && !x.staff_pending && who.indexOf(me.id) >= 0 && ["noshow", "pending", "awaiting_payment"].indexOf(x.status) < 0 && ["paid", "pack", "member", "voucher"].indexOf(x.pay_status || "") < 0),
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

  const out = { ok: true, brand: String(cfg.name || "").trim() || "Institut", tz: tz, today: today, date: d, lang: lang, staff: staff, rooms: rooms, items: items, theme: theme, serverTime: new Date().toISOString() };
  if (me) {
    // Espace personnel : qui je suis, mes absences, la carte (pour ajouter un RDV) et les horaires (pour prévenir « hors horaires »)
    out.me = { id: me.id, name: me.name, absences: me.absences };
    try {
      const scR = await sb(URL_, KEY, "site_content?blog_id=eq." + encodeURIComponent(blogId) + "&select=data");
      const carte = (scR.data && scR.data[0] && scR.data[0].data && Array.isArray(scR.data[0].data.carte)) ? scR.data[0].data.carte : [];
      out.carte = carte.filter(function (d) { return d && d.name && parseInt(d.dur, 10) > 0 && !(parseInt(d.nstaff, 10) > 1) && !(Array.isArray(d.staff) && d.staff.length && d.staff.map(String).indexOf(me.id) < 0); })
        .map(function (d) { return { menu: String(d.menu || "").trim(), name: String(d.name || "").trim(), dur: parseInt(d.dur, 10), off: !!d.off }; });
    } catch (e) { out.carte = []; }
    out.windows = cfg.windows || {};
    out.till = till;
  }
  return json(res, 200, out);
};
