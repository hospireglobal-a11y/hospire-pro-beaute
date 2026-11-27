// .HOSPIRE PRO — Rappels automatiques (cron quotidien)
// Envía un email de recordatorio a las reservas de MAÑANA (status confirmed, con email, no recordadas aún).
// Se ejecuta desde Vercel Cron (ver vercel.json). Protegido por CRON_SECRET.
// Variables: SUPABASE_URL, SUPABASE_SERVICE_KEY, RESEND_API_KEY, RESEND_FROM (opcional), CRON_SECRET

const TZ = "Europe/Paris";
const crypto = require("crypto");
// Lien « Gérer mon rendez-vous » — même signature HMAC que api/book.js
const BASE_URL = (process.env.PUBLIC_BASE_URL || "https://pro-beaute.hospireclub.com").trim().replace(/\/+$/, "");
function signTok(id, blogId) {
  const sec = (process.env.MANAGE_SECRET || process.env.SUPABASE_SERVICE_KEY || "").trim();
  const sig = crypto.createHmac("sha256", sec).update("manage:" + id + ":" + blogId).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 24);
  return id + "." + sig;
}
function manageUrl(id, blogId, lang) { return BASE_URL + "/gerer.html?b=" + encodeURIComponent(blogId) + "&t=" + encodeURIComponent(signTok(id, blogId)) + (lang === "en" ? "&lang=en" : ""); }
function _btn(href, txt, ghost) {
  return '<a href="' + esc(href) + '" style="display:inline-block;margin:5px 4px;padding:12px 22px;border-radius:100px;font-weight:700;font-size:14.5px;text-decoration:none;' +
    (ghost ? 'background:#fff;color:#B5567F;border:1.5px solid #E88FA8' : 'background:#E88FA8;color:#fff;border:1.5px solid #E88FA8') + '">' + txt + '</a>';
}

function zonedToUtc(dateStr, timeStr, tz) {
  const naive = new Date(dateStr + "T" + timeStr + ":00Z");
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = {}; fmt.formatToParts(naive).forEach(function (x) { p[x.type] = x.value; });
  const hour = p.hour === "24" ? "00" : p.hour;
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +hour, +p.minute, +p.second);
  return new Date(naive.getTime() - (asUTC - naive.getTime()));
}
function esc(s) { return String(s == null ? "" : s).replace(/[<>&"]/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]; }); }

async function sbREST(URL, KEY, path, opts) {
  opts = opts || {};
  const headers = Object.assign({ apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" }, opts.headers || {});
  const r = await fetch(URL + "/rest/v1/" + path, { method: opts.method || "GET", headers: headers, body: opts.body });
  const txt = await r.text(); let data = null; try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = txt; }
  return { ok: r.ok, status: r.status, data: data };
}

async function sendReminderEn(o) {
  const RK = (process.env.RESEND_API_KEY || "").trim();
  const FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !o.email) return false;
  try {
    const dt = new Date(o.sUtc).toLocaleString("en-GB", { timeZone: o.tz || TZ, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const html =
      '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#4A333A">' +
      '<div style="background:#FCF5F3;border:1px solid #F4E4E8;border-bottom:none;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-family:Georgia,serif;font-size:20px;font-weight:600">' + esc(o.brandName) + '</div><div style="color:#B5567F;font-size:13px;letter-spacing:.05em;font-weight:700">APPOINTMENT REMINDER</div></div>' +
      '<div style="border:1px solid #F4E4E8;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px;background:#fff">' +
      '<p style="font-size:15px">Hello ' + esc(o.name) + ',</p>' +
      '<p style="font-size:15px;line-height:1.6">A quick reminder: we look forward to seeing you <b>tomorrow</b>!</p>' +
      '<table style="font-size:14px;line-height:2;margin:8px 0">' + (o.service ? '<tr><td>💆</td><td style="padding-left:8px">' + esc(o.service) + '</td></tr>' : '') + '<tr><td>📅</td><td style="padding-left:8px">' + esc(dt) + '</td></tr></table>' +
      (o.manageUrl ? ('<div style="text-align:center;margin:18px 0 4px">' + _btn(o.manageUrl + "&a=confirm", "✓ I confirm I'm coming") + (o.canMove ? _btn(o.manageUrl + "&a=move", "Change", true) : '') + (o.canCancel ? _btn(o.manageUrl + "&a=cancel", "Cancel", true) : '') + '</div>' +
        '<p style="text-align:center;font-size:12px;color:#9C7F89;line-height:1.6;margin:10px 0 14px">' + (o.canCancel ? "Can't make it? Let us know in one click so someone else can enjoy the slot 🌸" : (o.lateNoteEn || "Can't make it? Please let us know as soon as possible.")) + '</p>') : '') +
      '<p style="font-size:13px;color:#9C7F89">See you tomorrow,<br>' + esc(o.brandName) + '</p></div></div>';
    const er = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" },
      body: JSON.stringify({ from: esc(o.brandName) + " <" + FROM + ">", to: [o.email], subject: "Reminder: your appointment tomorrow at " + o.brandName, html: html, reply_to: o.replyTo || undefined }) });
    return er.ok;
  } catch (e) { return false; }
}

async function sendReminder(o) {
  if (o.lang === "en") return sendReminderEn(o);
  const RK = (process.env.RESEND_API_KEY || "").trim();
  const FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !o.email) return false;
  try {
    const dt = new Date(o.sUtc).toLocaleString("fr-FR", { timeZone: o.tz || TZ, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const html =
      '<div style="font-family:Georgia,serif;max-width:520px;margin:auto;color:#1A1510">' +
      (o.beauty ? '<div style="background:#FCF5F3;color:#4A333A;border:1px solid #F4E4E8;border-bottom:none;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:20px;font-weight:600">' : '<div style="background:#1A1510;color:#F5F0E8;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:20px;font-weight:600">') + esc(o.brandName) + '</div><div style="color:' + (o.beauty ? '#B5567F' : '#C4A265') + ';font-size:13px;letter-spacing:.05em' + (o.beauty ? ';font-weight:700;font-family:Arial,sans-serif' : '') + '">' + (o.beauty ? 'RAPPEL DE RENDEZ-VOUS' : 'RAPPEL DE RÉSERVATION') + '</div></div>' +
      '<div style="border:1px solid #EAE4D9;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px;font-family:Arial,sans-serif">' +
      '<p style="font-size:15px">Bonjour ' + esc(o.name) + ',</p>' +
      '<p style="font-size:15px;line-height:1.6">Petit rappel : nous vous attendons <b>demain</b> !</p>' +
      '<table style="font-size:14px;line-height:2;margin:8px 0">' +
      (o.beauty && o.service ? '<tr><td>💅</td><td style="padding-left:8px">' + esc(o.service) + '</td></tr>' : '') +
      '<tr><td>📅</td><td style="padding-left:8px">' + esc(dt) + '</td></tr>' +
      (o.beauty ? '' : '<tr><td>👥</td><td style="padding-left:8px">' + (o.party || 1) + ' personne' + ((o.party || 1) > 1 ? 's' : '') + '</td></tr>') +
      '</table>' +
      (o.manageUrl ? ('<div style="text-align:center;margin:18px 0 4px">' + _btn(o.manageUrl + "&a=confirm", "✓ Je confirme ma venue") + (o.canMove ? _btn(o.manageUrl + "&a=move", "Modifier", true) : '') + (o.canCancel ? _btn(o.manageUrl + "&a=cancel", "Annuler", true) : '') + '</div>' +
        '<p style="text-align:center;font-size:12px;color:#9C7F89;line-height:1.6;margin:10px 0 14px">' + (o.canCancel ? 'Un empêchement ? Prévenez-nous en un clic, le créneau pourra profiter à une autre cliente 🌸' : (o.lateNote || 'Un empêchement ? Merci de nous prévenir au plus vite.')) + '</p>') : '') +
      (o.manageUrl ? '' : '<p style="font-size:13px;color:#8C857A;line-height:1.6">Un empêchement ?' + (o.phone ? (' Appelez-nous au <a href="tel:' + esc(o.phone).replace(/\s+/g, '') + '" style="color:#B5904E;text-decoration:none">' + esc(o.phone) + '</a> pour nous prévenir.') : ' Merci de nous prévenir.') + '</p>') +
      '<p style="font-size:13px;color:#8C857A">À demain,<br>' + esc(o.brandName) + '</p>' +
      '</div></div>';
    const er = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" },
      body: JSON.stringify({ from: esc(o.brandName) + " <" + FROM + ">", to: [o.email], subject: "Rappel : votre " + (o.beauty ? "rendez-vous" : "réservation") + " demain chez " + o.brandName, html: html, reply_to: o.replyTo || undefined })
    });
    return er.ok;
  } catch (e) { return false; }
}

module.exports = async function handler(req, res) {
  // Projet BEAUTÉ : ce cron ne traite QUE les établissements en mode beauté (rappel avec boutons
  // Confirmer / Modifier / Annuler). Il tourne 1 h avant le cron resto (vercel.json) et marque reminded=true,
  // donc le cron du projet resto (base partagée) ne renvoie pas de doublon. CRON_DISABLED est ignoré ici.
  // Seguridad: Vercel Cron añade "Authorization: Bearer <CRON_SECRET>" si CRON_SECRET está configurada.
  const SECRET = (process.env.CRON_SECRET || "").trim();
  const auth = req.headers["authorization"] || "";
  const keyq = (req.query && req.query.key) || "";
  if (SECRET && auth !== "Bearer " + SECRET && keyq !== SECRET) {
    return res.status(401).json({ error: "Non autorisé" });
  }
  const URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!URL || !KEY) return res.status(500).json({ error: "Config Supabase manquante" });

  // Rango de MAÑANA en Europe/Paris
  const nowParts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const todayLocal = nowParts; // YYYY-MM-DD
  const tmr = new Date(new Date(todayLocal + "T12:00:00Z").getTime() + 24 * 3600 * 1000);
  const tmrStr = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(tmr);
  const start = zonedToUtc(tmrStr, "00:00", TZ);
  const end = new Date(start.getTime() + 24 * 3600 * 1000);

  const q = "reservations?select=id,blog_id,name,email,date_time,covers,adults,children,service,staff_id&status=eq.confirmed&reminded=eq.false&email=not.is.null&date_time=gte." + start.toISOString() + "&date_time=lt." + end.toISOString();
  let r = await sbREST(URL, KEY, q.replace("service,staff_id&", "service,staff_id,lang&"));
  if (!r.ok) r = await sbREST(URL, KEY, q); // colonne lang absente
  const rows = (r.data || []).filter(function (x) { return x.email; });

  const cfgCache = {};
  async function cfgFor(blogId) {
    if (cfgCache[blogId]) return cfgCache[blogId];
    const c = await sbREST(URL, KEY, "resa_config?blog_id=eq." + encodeURIComponent(blogId) + "&select=data");
    const data = (c.data && c.data[0] && c.data[0].data) || {};
    cfgCache[blogId] = data; return data;
  }

  let sent = 0;
  for (let i = 0; i < rows.length; i++) {
    const x = rows[i];
    const cfg = await cfgFor(x.blog_id);
    const party = x.covers || ((+x.adults || 0) + (+x.children || 0)) || 1;
    const _beauty = (cfg.mode === "beauty");
    if (!_beauty) continue; // resto : géré par le projet resto
    const m = cfg.manage || {};
    const dl = isNaN(parseFloat(m.deadlineH)) ? 24 : parseFloat(m.deadlineH);
    const mc = isNaN(parseInt(m.maxChanges, 10)) ? 1 : parseInt(m.maxChanges, 10);
    const enabled = m.enabled !== false;
    const early = (new Date(x.date_time).getTime() - Date.now()) / 3600000 > dl;
    const tel = cfg.phone ? ('Un empêchement ? Appelez-nous au <a href="tel:' + esc(String(cfg.phone).replace(/\s+/g, '')) + '" style="color:#B5567F;text-decoration:none;font-weight:600">' + esc(cfg.phone) + '</a>.') : '';
    const rl = (x.lang === "en" || x.lang === "fr") ? x.lang : (cfg.lang === "en" ? "en" : "fr");
    const telEn = cfg.phone ? ("Can't make it? Please call us on <a href=\"tel:" + esc(String(cfg.phone).replace(/\s+/g, '')) + "\" style=\"color:#B5567F;text-decoration:none;font-weight:600\">" + esc(cfg.phone) + "</a>.") : "";
    const ok = await sendReminder({
      lang: rl, lateNoteEn: telEn,
      manageUrl: enabled ? manageUrl(x.id, x.blog_id, rl) : "", canMove: early && mc > 0, canCancel: early, lateNote: tel,
      brandName: cfg.name || (_beauty ? "L'institut" : "Le restaurant"), name: x.name || "", email: x.email,
      sUtc: new Date(x.date_time), party: party, service: x.service || "", beauty: _beauty,
      phone: cfg.phone || "", tz: cfg.tz || TZ, replyTo: cfg.email || undefined
    });
    if (ok) {
      await sbREST(URL, KEY, "reservations?id=eq." + x.id, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ reminded: true }) });
      sent++;
    }
  }
  return res.status(200).json({ ok: true, tomorrow: tmrStr, candidates: rows.length, sent: sent });
};
