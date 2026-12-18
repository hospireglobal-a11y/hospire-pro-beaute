// .HOSPIRE PRO — Réservations publiques (widget) : disponibilité réelle par table + réservation atomique + email
// Variables d'entorno en Vercel:
//   SUPABASE_URL, SUPABASE_SERVICE_KEY  (obligatorias)
//   RESEND_API_KEY                       (opcional; sin ella no se envía email pero la reserva se guarda)
//   RESEND_FROM  (opcional, por defecto: "reservations@hospireclub.com")

const crypto = require("crypto");
const PUSH = require("./_push.js");
// Lien « Gérer mon rendez-vous » (beauté) : signé HMAC avec un secret serveur → impossible à deviner, aucune colonne token.
const BASE_URL = (process.env.PUBLIC_BASE_URL || "https://pro-beaute.hospireclub.com").trim().replace(/\/+$/, "");
function _tokSecret() { return (process.env.MANAGE_SECRET || process.env.SUPABASE_SERVICE_KEY || "").trim(); }
function signTok(id, blogId) {
  const sig = crypto.createHmac("sha256", _tokSecret()).update("manage:" + id + ":" + blogId).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 24);
  return id + "." + sig;
}
function verifyTok(t, blogId) {
  t = String(t || ""); const i = t.lastIndexOf("."); if (i <= 0 || !_tokSecret()) return null;
  const id = t.slice(0, i);
  const exp = signTok(id, blogId);
  const a = Buffer.from(exp), b = Buffer.from(t);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return id;
}
function manageUrl(id, blogId, lang) { return BASE_URL + "/gerer.html?b=" + encodeURIComponent(blogId) + "&t=" + encodeURIComponent(signTok(id, blogId)) + (lang === "en" ? "&lang=en" : ""); }
function bookUrl(blogId, brand, date, lang) { return BASE_URL + "/reserver.html?b=" + encodeURIComponent(blogId) + "&v=beauty&name=" + encodeURIComponent(brand || "") + (date ? "&date=" + date : "") + (lang === "en" ? "&lang=en" : ""); }
function _icsDate(d) { return new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); }
function _icsEsc(s) { return String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }
function _icsFold(l) { const out = []; while (l.length > 60) { out.push(l.slice(0, 60)); l = " " + l.slice(60); } out.push(l); return out.join("\r\n"); }
function icsB64(o) {
  const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//HOSPIRE PRO//RDV//FR", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "BEGIN:VEVENT",
    "UID:rdv-" + o.id + "@hospireclub.com", "SEQUENCE:" + (o.seq || 0), "DTSTAMP:" + _icsDate(Date.now()), "DTSTART:" + _icsDate(o.s), "DTEND:" + _icsDate(o.e),
    "SUMMARY:" + _icsEsc(o.title), "LOCATION:" + _icsEsc(o.brand), "DESCRIPTION:" + _icsEsc("Modifier ou annuler : " + o.url), "END:VEVENT", "END:VCALENDAR"];
  return Buffer.from(L.map(_icsFold).join("\r\n") + "\r\n", "utf8").toString("base64");
}
function gcalUrl(o) { return "https://calendar.google.com/calendar/render?action=TEMPLATE&text=" + encodeURIComponent(o.title) + "&dates=" + _icsDate(o.s) + "/" + _icsDate(o.e) + "&details=" + encodeURIComponent("Modifier ou annuler : " + o.url) + "&location=" + encodeURIComponent(o.brand); }
function calPack(id, blogId, brand, service, sUtc, eUtc, seq, lang) {
  const url = manageUrl(id, blogId, lang);
  const o = { id: id, s: sUtc, e: eUtc, title: (service || (lang === "en" ? "Appointment" : "Rendez-vous")) + " — " + brand, brand: brand, url: url, seq: seq || 0 };
  return { manageUrl: url, ics: icsB64(o), gcal: gcalUrl(o) };
}

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]; // getUTCDay(): 0=Sun

function json(res, code, obj) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.status(code).json(obj);
}

// Convierte una hora "de pared" (date=YYYY-MM-DD, time=HH:MM) en una zona horaria a un Date UTC correcto (con DST).
function zonedToUtc(dateStr, timeStr, tz) {
  const naive = new Date(dateStr + "T" + timeStr + ":00Z");
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = {}; fmt.formatToParts(naive).forEach(function (x) { p[x.type] = x.value; });
  let hour = p.hour === "24" ? "00" : p.hour;
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +hour, +p.minute, +p.second);
  const offset = asUTC - naive.getTime();
  return new Date(naive.getTime() - offset);
}
function hm(mins) { return ("0" + Math.floor(mins / 60)).slice(-2) + ":" + ("0" + (mins % 60)).slice(-2); }
function parseHM(s) { const m = String(s).match(/(\d{1,2}):(\d{2})/); return m ? (+m[1] * 60 + +m[2]) : null; }

async function sb(path, opts, URL, KEY) {
  opts = opts || {};
  const headers = Object.assign({ apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" }, opts.headers || {});
  const r = await fetch(URL + "/rest/v1/" + path, { method: opts.method || "GET", headers: headers, body: opts.body });
  const txt = await r.text(); let data = null; try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = txt; }
  return { ok: r.ok, status: r.status, data: data };
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") return json(res, 200, {});
  const URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!URL || !KEY) return json(res, 500, { error: "Config Supabase manquante" });

  // --- Parámetros comunes ---
  let q = req.query || {};
  let b = req.body; if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = {}; } } b = b || {};
  const blogId = String((req.method === "POST" ? b.blogId : q.blogId) || "").trim();
  if (!blogId) return json(res, 400, { error: "blogId requis" });

  // --- Cargar configuración + mesas ---
  const cfgR = await sb("resa_config?blog_id=eq." + encodeURIComponent(blogId) + "&select=data", {}, URL, KEY);
  const cfg = (cfgR.data && cfgR.data[0] && cfgR.data[0].data) || {};
  const turn = parseInt(cfg.turn, 10) || 90;
  const step = parseInt(cfg.step, 10) || 30;
  const tz = cfg.tz || "Europe/Paris";
  const windows = cfg.windows || {};
  const tblR = await sb("resa_tables?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name,seats&order=seats.asc", {}, URL, KEY);
  const tables = (tblR.data || []).map(function (t) { return { id: t.id, name: t.name, seats: +t.seats }; });

  function tablesFor(party) { return tables.filter(function (t) { return t.seats >= party; }); }
  async function dayReservations(dateStr) {
    const start = zonedToUtc(dateStr, "00:00", tz), end = new Date(start.getTime() + 36 * 3600 * 1000);
    const r = await sb("reservations?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.cancelled&table_id=not.is.null&date_time=gte." + start.toISOString() + "&date_time=lt." + end.toISOString() + "&select=table_id,date_time,end_time", {}, URL, KEY);
    return (r.data || []).map(function (x) { return { table_id: x.table_id, s: new Date(x.date_time).getTime(), e: new Date(x.end_time).getTime() }; });
  }
  function freeTable(cands, existing, sMs, eMs) {
    for (let i = 0; i < cands.length; i++) {
      const t = cands[i];
      const clash = existing.some(function (r) { return r.table_id === t.id && r.s < eMs && r.e > sMs; });
      if (!clash) return t;
    }
    return null;
  }

  // ================================================================
  // BEAUTÉ (Modèle A) : praticien + durée par prestation.
  // Activé quand resa_config.data.mode === 'beauty'. N'affecte pas le resto.
  // ================================================================
  const beauty = (cfg.mode === "beauty");
  let staff = [];
  if (beauty) {
    let stR = await sb("resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name,absences&order=sort.asc", {}, URL, KEY);
    if (!stR.ok) stR = await sb("resa_staff?blog_id=eq." + encodeURIComponent(blogId) + "&active=eq.true&select=id,name&order=sort.asc", {}, URL, KEY); // colonne absences absente
    // Absences (congé, formation, pause) déclarées par la praticienne ou la responsable : la praticienne n'est pas proposée sur ces plages.
    staff = (stR.data || []).map(function (s) { return { id: s.id, name: s.name, abs: (Array.isArray(s.absences) ? s.absences : []).map(function (a) { return { s: Date.parse(a && a.from), e: Date.parse(a && a.to) }; }).filter(function (a) { return !isNaN(a.s) && !isNaN(a.e) && a.e > a.s; }) }; });
  }
  function reqDur(v) { var n = parseInt(v, 10); return (n && n > 0) ? n : turn; }
  async function dayResaStaff(dateStr) {
    const start = zonedToUtc(dateStr, "00:00", tz), end = new Date(start.getTime() + 36 * 3600 * 1000);
    const qb = "reservations?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.cancelled&or=(status.neq.awaiting_payment,created_at.gte." + new Date(Date.now() - 30 * 60000).toISOString() + ")&staff_id=not.is.null&date_time=gte." + start.toISOString() + "&date_time=lt." + end.toISOString();
    let r = await sb(qb + "&select=id,staff_id,staff2_id,date_time,end_time", {}, URL, KEY);
    if (!r.ok) r = await sb(qb + "&select=id,staff_id,date_time,end_time", {}, URL, KEY); // colonne staff2_id absente
    const out = [];
    (Array.isArray(r.data) ? r.data : []).forEach(function (x) {
      const s0 = new Date(x.date_time).getTime(), e0 = new Date(x.end_time).getTime();
      out.push({ id: x.id, staff_id: x.staff_id, s: s0, e: e0 });
      if (x.staff2_id) out.push({ id: x.id, staff_id: x.staff2_id, s: s0, e: e0 });
    });
    return out;
  }
  function staffAbsent(st, sMs, eMs) { return (st.abs || []).some(function (a) { return a.s < eMs && a.e > sMs; }); }
  function freeStaff(cands, existing, sMs, eMs) {
    for (let i = 0; i < cands.length; i++) {
      const st = cands[i];
      if (staffAbsent(st, sMs, eMs)) continue;
      const clash = existing.some(function (r) { return r.staff_id === st.id && r.s < eMs && r.e > sMs; });
      if (!clash) return st;
    }
    return null;
  }
  // Pauses "en ligne" (Je m'absente) : plages où la prise de RDV en ligne est bloquée.
  // N'affecte PAS les réservations manuelles (créées dans l'app).
  function activePauses() {
    const arr = Array.isArray(cfg.pauses) ? cfg.pauses : [];
    const now = Date.now(), out = [];
    arr.forEach(function (p) {
      if (!p) return;
      const s = Date.parse(p.from), e = Date.parse(p.to);
      if (isNaN(s) || isNaN(e) || e <= s) return;
      if (e < now) return; // pause déjà terminée
      out.push({ s: s, e: e });
    });
    return out;
  }
  function inPause(pauses, sMs, eMs) { return pauses.some(function (p) { return p.s < eMs && p.e > sMs; }); }

  // ===== Règles avancées (optionnelles, par prestation) : salles, praticiennes autorisées, 2 praticiennes, sans praticienne =====
  // Sans champ room/nstaff/noStaff/staff dans la carte → NO_RULES → comportement strictement identique à avant.
  const ROOMS = Array.isArray(cfg.rooms) ? cfg.rooms.filter(function (r) { return r && r.id; }) : [];
  const NO_RULES = { active: false, staff: null, room: null, seats: 1, nstaff: 1, noStaff: false, ownerStaff: false, lead: 0 };
  let _carte = null, _theme = {};
  async function carteData() {
    if (_carte) return _carte;
    const r = await sb("site_content?blog_id=eq." + encodeURIComponent(blogId) + "&select=data", {}, URL, KEY);
    const d = (r.ok && Array.isArray(r.data) && r.data[0] && r.data[0].data) || {};
    _carte = Array.isArray(d.carte) ? d.carte : [];
    _theme = (d.theme && typeof d.theme === "object") ? d.theme : {};
    return _carte;
  }
  function nkey(v) { return String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim(); }
  async function rulesFor(serviceStr) {
    if (!beauty || !serviceStr) return NO_RULES;
    const carte = await carteData();
    if (!carte.some(function (d) { return d && (d.room || parseInt(d.nstaff, 10) > 1 || d.noStaff || d.ownerStaff || parseFloat(d.lead) > 0 || (Array.isArray(d.staff) && d.staff.length)); })) return NO_RULES;
    const items = String(serviceStr).split(" + ").map(function (n) { const k = nkey(n); return carte.filter(function (d) { return d && nkey(d.name) === k; })[0]; }).filter(Boolean);
    if (!items.length) return NO_RULES;
    // ownerStaff : la responsable attribue la praticienne depuis l'app ; la cliente ne choisit pas (RDV marqué staff_pending).
    const out = { active: true, staff: null, room: null, seats: 1, nstaff: 1, noStaff: items.every(function (d) { return !!d.noStaff; }), ownerStaff: items.some(function (d) { return !!d.ownerStaff; }), lead: 0 };
    items.forEach(function (d) {
      if (Array.isArray(d.staff) && d.staff.length) { const ids = d.staff.map(String); out.staff = out.staff ? out.staff.filter(function (x) { return ids.indexOf(x) >= 0; }) : ids; }
      if (d.room && ROOMS.some(function (r) { return r.id === d.room; })) { out.room = d.room; out.seats = Math.max(out.seats, parseInt(d.seats, 10) || 1); }
      if (parseInt(d.nstaff, 10) > 1) out.nstaff = 2;
      // Délai minimum de réservation (heures) : ex. offres avec traiteur / partenaires
      const ld = parseFloat(d.lead) || 0; if (ld > out.lead) out.lead = ld;
    });
    return out;
  }
  function roomOf(id) { return ROOMS.filter(function (x) { return x.id === id; })[0] || null; }
  function roomCap(id) { const r = roomOf(id); return r ? Math.max(1, parseInt(r.cap, 10) || 1) : 1; }
  async function dayRoom(dateStr, roomId) {
    const start = zonedToUtc(dateStr, "00:00", tz), end = new Date(start.getTime() + 36 * 3600 * 1000);
    const r = await sb("reservations?blog_id=eq." + encodeURIComponent(blogId) + "&status=neq.cancelled&or=(status.neq.awaiting_payment,created_at.gte." + new Date(Date.now() - 30 * 60000).toISOString() + ")&room_id=eq." + encodeURIComponent(roomId) + "&date_time=lt." + end.toISOString() + "&end_time=gt." + new Date(start.getTime() - 12 * 3600 * 1000).toISOString() + "&select=id,room_seats,date_time,end_time", {}, URL, KEY);
    return (r.ok && Array.isArray(r.data) ? r.data : []).map(function (x) { return { id: x.id, seats: parseInt(x.room_seats, 10) || 1, s: new Date(x.date_time).getTime(), e: new Date(x.end_time).getTime() }; });
  }
  function roomFree(list, cap, seats, sMs, eMs) { let used = 0; list.forEach(function (x) { if (x.s < eMs && x.e > sMs) used += x.seats; }); return used + seats <= cap; }
  function pickStaff(cands, existing, sMs, eMs, n) { const free = cands.filter(function (c) { return !!freeStaff([c], existing, sMs, eMs); }); return free.length >= n ? free : null; }
  function eligible(cands, rules) { return (rules && rules.active && rules.staff) ? cands.filter(function (x) { return rules.staff.indexOf(String(x.id)) >= 0; }) : cands; }
  function combosFor(free, rules) {
    if (rules.noStaff) return [[]];
    if (rules.nstaff > 1) { const out = []; for (let i = 0; i < free.length; i++) for (let j = i + 1; j < free.length; j++) out.push([free[i], free[j]]); return out; }
    return free.map(function (f) { return [f]; });
  }
  function whoOf(cb, rules) {
    const names = cb.map(function (x) { return x.name; }).filter(Boolean).join(" & ");
    const rn = (rules.room && roomOf(rules.room)) ? roomOf(rules.room).name : "";
    return names && rn ? names + " · " + rn : (names || rn);
  }
  function extraCols(cb, rules) { return rules.active ? { staff2_id: cb[1] ? cb[1].id : null, room_id: rules.room || null, room_seats: rules.room ? rules.seats : null } : {}; }

  // Créneaux libres d'un jour (beauté). excludeId : ignorer ce RDV (déplacement par la cliente elle-même).
  async function slotsFor(date, dur, cands, excludeId, rules) {
    rules = rules || NO_RULES;
    if (rules.active) cands = eligible(cands, rules);
    const wkey = DAY_KEYS[new Date(date + "T12:00:00Z").getUTCDay()];
    const wins = windows[wkey] || [];
    if (!wins.length) return { slots: [], reason: "closed" };
    let existing = await dayResaStaff(date);
    if (excludeId) existing = existing.filter(function (r) { return String(r.id) !== String(excludeId); });
    const pauses = activePauses();
    let roomList = [];
    if (rules.active && rules.room) { roomList = await dayRoom(date, rules.room); if (excludeId) roomList = roomList.filter(function (x) { return String(x.id) !== String(excludeId); }); }
    const cap = rules.room ? roomCap(rules.room) : 1;
    const now = Date.now();
    const slots = [];
    let pausedHit = false;
    wins.forEach(function (w) {
      const a = parseHM(w.start), z = parseHM(w.end);
      if (a == null || z == null) return;
      for (let t = a; t + dur <= z; t += step) { // le RDV doit finir avant la fermeture
        const sUtc = zonedToUtc(date, hm(t), tz).getTime();
        if (sUtc < now + Math.max(1, rules.lead || 0) * 60 * 60 * 1000) continue;
        const eUtc = sUtc + dur * 60000;
        if (!rules.active) { if (!freeStaff(cands, existing, sUtc, eUtc)) continue; }
        else {
          if (!rules.noStaff && !pickStaff(cands, existing, sUtc, eUtc, rules.nstaff)) continue;
          if (rules.room && !roomFree(roomList, cap, rules.seats, sUtc, eUtc)) continue;
        }
        if (inPause(pauses, sUtc, eUtc)) { pausedHit = true; continue; } // créneau bloqué (absence)
        slots.push(hm(t));
      }
    });
    if (!slots.length && pausedHit) return { slots: [], reason: "paused" };
    return { slots: slots, existing: existing };
  }

  // ================================================================
  // BEAUTÉ : gestion du RDV par la cliente (lien signé reçu par email)
  // ================================================================
  const brandCfg = String(cfg.name || "").trim() || "L'institut";
  const LANGDEF = cfg.lang === "en" ? "en" : "fr", OWNLANG = cfg.ownerLang === "en" ? "en" : "fr";
  function langOf(x) { return (x && (x.lang === "en" || x.lang === "fr")) ? x.lang : LANGDEF; }
  function policy() {
    const m = cfg.manage || {};
    const dh = parseFloat(m.deadlineH), mc = parseInt(m.maxChanges, 10);
    return { enabled: m.enabled !== false, deadlineH: isNaN(dh) ? 24 : dh, maxChanges: isNaN(mc) ? 1 : mc };
  }
  function manageState(x) {
    const pol = policy(), s = new Date(x.date_time).getTime(), now = Date.now();
    const active = (x.status === "confirmed" || x.status === "pending");
    const future = s > now, beforeDl = (s - now) > pol.deadlineH * 3600000;
    const changes = parseInt(x.change_count, 10) || 0;
    return {
      canCancel: pol.enabled && active && future && beforeDl,
      canMove: pol.enabled && active && future && beforeDl && changes < pol.maxChanges,
      canConfirm: active && future && !x.client_confirmed_at,
      confirmed: !!x.client_confirmed_at, cancelled: x.status === "cancelled", past: !future,
      deadlineH: pol.deadlineH, changesLeft: Math.max(0, pol.maxChanges - changes), enabled: pol.enabled
    };
  }
  async function loadByToken(t) {
    const id = verifyTok(t, blogId); if (!id) return null;
    const r = await sb("reservations?id=eq." + encodeURIComponent(id) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*", {}, URL, KEY);
    return (r.ok && Array.isArray(r.data) && r.data[0]) || null;
  }
  // PATCH avec repli : si les colonnes « cliente » n'existent pas encore (SQL pas lancé), on enregistre l'essentiel.
  async function patchResa(id, base, extra) {
    const path = "reservations?id=eq." + encodeURIComponent(id) + "&blog_id=eq." + encodeURIComponent(blogId);
    let r = await sb(path, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(Object.assign({}, base, extra || {})) }, URL, KEY);
    const m = JSON.stringify(r.data || "");
    if (!r.ok && extra && m.indexOf("no_overlap") < 0 && /column|PGRST204|schema cache/i.test(m) && Object.keys(base).length) {
      r = await sb(path, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(base) }, URL, KEY);
    }
    return r;
  }
  function localDate(d) { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d)); }
  function fmtWhen(d) { return new Date(d).toLocaleString("fr-FR", { timeZone: tz, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); }
  function staffNameOf(id) { const s = staff.filter(function (x) { return String(x.id) === String(id); })[0]; return s ? s.name : ""; }
  // Une place se libère → prévenir la liste d'attente de ce jour (premier arrivé, premier servi)
  async function notifyWaitlist(dateStr) {
    try {
      let r = await sb("resa_waitlist?blog_id=eq." + encodeURIComponent(blogId) + "&date=eq." + dateStr + "&notified_at=is.null&select=id,name,email,lang&order=created_at.asc&limit=10", {}, URL, KEY);
      if (!r.ok) r = await sb("resa_waitlist?blog_id=eq." + encodeURIComponent(blogId) + "&date=eq." + dateStr + "&notified_at=is.null&select=id,name,email&order=created_at.asc&limit=10", {}, URL, KEY);
      const rows = (r.ok && Array.isArray(r.data)) ? r.data : [];
      const label = new Date(dateStr + "T12:00:00Z").toLocaleDateString("fr-FR", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
      for (let i = 0; i < rows.length; i++) {
        const w = rows[i];
        const wl = langOf(w);
        const ok = await sendWaitlistOpen({ brandName: brandCfg, name: w.name, email: w.email, label: wl === "en" ? new Date(dateStr + "T12:00:00Z").toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }) : label, url: bookUrl(blogId, brandCfg, dateStr, wl), replyTo: cfg.email, phone: cfg.phone || "", lang: wl });
        if (ok) await sb("resa_waitlist?id=eq." + encodeURIComponent(w.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ notified_at: new Date().toISOString() }) }, URL, KEY);
      }
    } catch (e) {}
  }

  // GET ?action=manage&t=… : récapitulatif + ce que la cliente peut faire
  if (beauty && req.method === "GET" && q.action === "manage") {
    const x = await loadByToken(q.t);
    if (!x) return json(res, 404, { error: "Lien invalide ou expiré." });
    return json(res, 200, {
      ok: true, brand: brandCfg, phone: cfg.phone || "", tz: tz,
      resa: { name: x.name || "", service: x.service || "", dur: parseInt(x.service_dur, 10) || turn, date_time: x.date_time, staffId: x.staff_id || "", staff: (x.staff_pending ? (roomOf(x.room_id) ? roomOf(x.room_id).name : "") : ([staffNameOf(x.staff_id), staffNameOf(x.staff2_id)].filter(Boolean).join(" & ") || (roomOf(x.room_id) ? roomOf(x.room_id).name : ""))), status: x.status, prev_date_time: x.prev_date_time || null },
      state: manageState(x), staff: staff, bookUrl: bookUrl(blogId, brandCfg, "", langOf(x)), lang: langOf(x), theme: await (async function () { await carteData(); const t = {}; Object.keys(_theme || {}).forEach(function (k) { const v = String(_theme[k] || ""); if (/^#[0-9a-f]{3,8}$/i.test(v)) t[k] = v; }); return t; })()
    });
  }

  // POST action=clientCancel {t, reason}
  if (beauty && req.method === "POST" && b.action === "clientCancel") {
    const x = await loadByToken(b.t);
    if (!x) return json(res, 404, { error: "Lien invalide ou expiré." });
    const st = manageState(x);
    if (st.cancelled) return json(res, 200, { ok: true, already: true });
    if (!st.canCancel) return json(res, 403, { error: "L'annulation en ligne n'est plus possible pour ce rendez-vous (moins de " + st.deadlineH + " h avant). Merci d'appeler l'institut.", phone: cfg.phone || "" });
    const reason = String(b.reason || "").trim().slice(0, 200);
    const nowIso = new Date().toISOString();
    const r = await patchResa(x.id, { status: "cancelled" }, { client_action: "cancelled", client_action_at: nowIso, cancel_reason: reason || null });
    if (!r.ok) return json(res, 500, { error: "Annulation impossible pour le moment. Réessaie ou appelle l'institut." });
    const sn = staffNameOf(x.staff_id), when = fmtWhen(x.date_time);
    await Promise.all([
      x.email ? sendClientCancelled({ brandName: brandCfg, name: x.name, email: x.email, sUtc: x.date_time, service: x.service, tz: tz, url: bookUrl(blogId, brandCfg, "", langOf(x)), replyTo: cfg.email, phone: cfg.phone || "", lang: langOf(x) }) : null,
      sendOwnerChange({ lang: OWNLANG, kind: "cancel", brandName: brandCfg, name: x.name, service: x.service, staff: sn, oldUtc: x.date_time, reason: reason, contact: x.phone || x.email, tz: tz, ownerEmail: cfg.email }),
      PUSH.sendPush(URL, KEY, blogId, { title: "❌ RDV annulé — " + (x.name || "Cliente"), body: when + (x.service ? " · " + x.service : "") + (reason ? " · « " + reason + " »" : ""), url: "/", tag: "resa-" + x.id })
    ]);
    await notifyWaitlist(localDate(x.date_time));
    return json(res, 200, { ok: true });
  }

  // POST action=clientMove {t, date, time, staffId}
  if (beauty && req.method === "POST" && b.action === "clientMove") {
    const x = await loadByToken(b.t);
    if (!x) return json(res, 404, { error: "Lien invalide ou expiré." });
    const st = manageState(x);
    if (!st.canMove) return json(res, 403, { error: st.cancelled ? "Ce rendez-vous est annulé." : (st.changesLeft <= 0 && st.enabled ? "Ce rendez-vous a déjà été modifié. Pour un autre changement, merci d'appeler l'institut." : "La modification en ligne n'est plus possible pour ce rendez-vous. Merci d'appeler l'institut."), phone: cfg.phone || "" });
    const date = String(b.date || "").trim();
    let time = String(b.time || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,2}:\d{2}$/.test(time)) return json(res, 400, { error: "date/heure invalides" });
    time = ("0" + time).slice(-5);
    const dur = parseInt(x.service_dur, 10) || turn;
    const rules = await rulesFor(x.service);
    const wantStaff = rules.ownerStaff ? "" : String(b.staffId || "").trim();
    let cands = wantStaff ? staff.filter(function (s) { return s.id === wantStaff; }) : staff.slice();
    if (!wantStaff && x.staff_id) cands.sort(function (a, c) { return (String(c.id) === String(x.staff_id)) - (String(a.id) === String(x.staff_id)); });
    if (!cands.length) return json(res, 409, { error: "Praticienne indisponible." });
    const av = await slotsFor(date, dur, cands, x.id, rules);
    if (av.slots.indexOf(time) < 0) return json(res, 409, { error: "Ce créneau n'est plus disponible. Choisis-en un autre." });
    const sUtc = zonedToUtc(date, time, tz), eUtc = new Date(sUtc.getTime() + dur * 60000);
    const free = rules.active ? (rules.noStaff ? [] : (pickStaff(eligible(cands, rules), av.existing || [], sUtc.getTime(), eUtc.getTime(), rules.nstaff) || []))
      : cands.filter(function (c) { return !!freeStaff([c], av.existing || [], sUtc.getTime(), eUtc.getTime()); });
    const combos = rules.active ? combosFor(free, rules) : free.map(function (f) { return [f]; });
    const nowIso = new Date().toISOString();
    let saved = null;
    for (let i = 0; i < combos.length && i < 12; i++) {
      const cb = combos[i];
      // ownerStaff : si la praticienne attribuée par la responsable n'est plus libre au nouvel horaire → RDV de nouveau « à attribuer »
      const rePend = rules.ownerStaff && !x.staff_pending && String(cb[0] ? cb[0].id : "") !== String(x.staff_id || "") ? { staff_pending: true } : {};
      const r = await patchResa(x.id, Object.assign({ date_time: sUtc.toISOString(), end_time: eUtc.toISOString(), staff_id: cb[0] ? cb[0].id : null, reminded: false }, extraCols(cb, rules), rePend),
        { prev_date_time: x.date_time, client_action: "moved", client_action_at: nowIso, change_count: (parseInt(x.change_count, 10) || 0) + 1, client_confirmed_at: null });
      if (r.ok && Array.isArray(r.data) && r.data.length) { saved = rules.active ? { name: ((x.staff_pending || rePend.staff_pending) ? whoOf([], rules) : whoOf(cb, rules)) } : cb[0]; break; }
      const m = JSON.stringify(r.data || "");
      if (m.indexOf("no_overlap") >= 0 || r.status === 409) continue;
      break;
    }
    if (!saved) return json(res, 409, { error: "Ce créneau vient d'être pris. Choisis-en un autre." });
    const seq = (parseInt(x.change_count, 10) || 0) + 1;
    const cal = calPack(x.id, blogId, brandCfg, x.service, sUtc, eUtc, seq, langOf(x));
    const st2 = manageState(Object.assign({}, x, { date_time: sUtc.toISOString(), change_count: seq }));
    await Promise.all([
      x.email ? sendConfirm({ lang: langOf(x), brandName: brandCfg, name: x.name, email: x.email, sUtc: sUtc, party: 1, service: x.service, staff: saved.name, tz: tz, phone: cfg.phone || "", replyTo: cfg.email, beauty: true, moved: true, oldUtc: x.date_time, manageUrl: cal.manageUrl, ics: cal.ics, gcal: cal.gcal, deadlineH: st2.deadlineH, canMove: st2.canMove }) : null,
      sendOwnerChange({ lang: OWNLANG, kind: "move", brandName: brandCfg, name: x.name, service: x.service, staff: saved.name, oldUtc: x.date_time, newUtc: sUtc, contact: x.phone || x.email, tz: tz, ownerEmail: cfg.email }),
      PUSH.sendPush(URL, KEY, blogId, { title: "↻ RDV déplacé — " + (x.name || "Cliente"), body: fmtWhen(x.date_time) + " → " + fmtWhen(sUtc) + (x.service ? " · " + x.service : ""), url: "/", tag: "resa-" + x.id })
    ]);
    const oldDay = localDate(x.date_time);
    await notifyWaitlist(oldDay);
    return json(res, 200, { ok: true, date_time: sUtc.toISOString(), staff: saved.name, state: st2 });
  }

  // POST action=clientConfirm {t} : « Je confirme ma venue »
  if (beauty && req.method === "POST" && b.action === "clientConfirm") {
    const x = await loadByToken(b.t);
    if (!x) return json(res, 404, { error: "Lien invalide ou expiré." });
    const st = manageState(x);
    if (st.confirmed) return json(res, 200, { ok: true, already: true });
    if (!st.canConfirm) return json(res, 403, { error: st.cancelled ? "Ce rendez-vous est annulé." : "Ce rendez-vous est passé." });
    const nowIso = new Date().toISOString();
    const r = await patchResa(x.id, { client_confirmed_at: nowIso }, { client_action: "confirmed", client_action_at: nowIso });
    if (!r.ok) return json(res, 500, { error: "Confirmation impossible pour le moment." });
    await PUSH.sendPush(URL, KEY, blogId, { title: "👍 " + (x.name || "Une cliente") + " confirme sa venue", body: fmtWhen(x.date_time) + (x.service ? " · " + x.service : ""), url: "/", tag: "resa-" + x.id });
    return json(res, 200, { ok: true });
  }

  // POST action=waitlist {date, name, email, phone, service, dur, consent} : « Me prévenir si une place se libère »
  // POST action=bespokeRequest : demande sur mesure depuis le site (Bespoke / Corporate / Groupe / Getaway) → table bespoke_requests + e-mails
  if (beauty && req.method === "POST" && b.action === "bespokeRequest") {
    if (String(b.website || "").trim()) return json(res, 200, { ok: true }); // pot de miel
    const clean = function (v, n) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n); };
    const name = clean(b.name, 80), email = clean(b.email, 120), phone = clean(b.phone, 40);
    if (!name || (!email && !phone)) return json(res, 400, { error: "name + email/phone requis" });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: "email invalide" });
    const rl = (String(b.lang || "").toLowerCase() === "en") ? "en" : "fr";
    const TYPES = ["solo", "couple", "celebration", "corporate", "getaway", "group"];
    const type = TYPES.indexOf(String(b.type || "").toLowerCase()) >= 0 ? String(b.type).toLowerCase() : "other";
    const row = { blog_id: blogId, name: name, email: email, phone: phone, lang: rl, type: type, wanted_date: clean(b.date, 40), people: Math.max(0, Math.min(500, parseInt(b.people, 10) || 0)) || null, occasion: clean(b.occasion, 120), wishes: clean(b.wishes, 1500), budget: clean(b.budget, 40), status: "new" };
    const ins = await sb("bespoke_requests", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) }, URL, KEY);
    if (!ins.ok) return json(res, 502, { error: "Enregistrement impossible" });
    const LBL = { solo: "Royal Bespoke Solo", couple: "Royal Bespoke Couple", celebration: "Private Celebration", corporate: "Corporate", getaway: "Geneva Luxury Getaway", group: rl === "en" ? "Group" : "Groupe", other: rl === "en" ? "Bespoke" : "Sur mesure" };
    const RK = (process.env.RESEND_API_KEY || "").trim(), FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
    const send = async function (to, subject, html, replyTo) { if (!RK || !to) return false; try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify({ from: esc(brandCfg) + " <" + FROM + ">", to: [to], subject: subject, html: html, reply_to: replyTo || undefined }) }); return r.ok; } catch (e) { return false; } };
    const wrap = function (body) { return '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1A1510;font-size:14px;line-height:1.6"><div style="background:#1A1510;color:#F5F0E8;padding:18px 22px;border-radius:14px 14px 0 0"><div style="font-size:19px;font-weight:600">' + esc(brandCfg) + '</div></div><div style="border:1px solid #EAE4D9;border-top:none;border-radius:0 0 14px 14px;padding:20px 22px">' + body + '</div></div>'; };
    const lines = [["Type", LBL[type]], [rl === "en" ? "Date" : "Date souhaitée", row.wanted_date], [rl === "en" ? "Guests" : "Personnes", row.people], ["Occasion", row.occasion], ["Budget", row.budget], [rl === "en" ? "Wishes" : "Envies", row.wishes]].filter(function (l) { return l[1]; });
    const table = '<table style="font-size:14px;line-height:1.8">' + lines.map(function (l) { return '<tr><td style="color:#8C857A;padding-right:12px;vertical-align:top">' + esc(l[0]) + '</td><td>' + esc(l[1]) + '</td></tr>'; }).join('') + '</table>';
    const toOwner = (OWNLANG === "en") ? '<p><b>New bespoke request</b> from <b>' + esc(name) + '</b>' + (phone ? ' · ' + esc(phone) : '') + (email ? ' · ' + esc(email) : '') + '</p>' + table + '<p style="color:#8C857A;font-size:13px">Open .HOSPIRE PRO → Mon studio → « Demandes sur mesure » to reply, then create the appointment and the ✨ Sur mesure file.</p>'
      : '<p><b>Nouvelle demande sur mesure</b> de <b>' + esc(name) + '</b>' + (phone ? ' · ' + esc(phone) : '') + (email ? ' · ' + esc(email) : '') + '</p>' + table + '<p style="color:#8C857A;font-size:13px">Ouvre .HOSPIRE PRO → Mon studio → « Demandes sur mesure » pour répondre, puis crée le rendez-vous et le dossier ✨ Sur mesure.</p>';
    const toClient = rl === "en" ? '<p>Hello ' + esc(name) + ',</p><p>Thank you for your request. We have received it and will come back to you within 24 hours with a tailored proposal.</p>' + table + '<p style="color:#8C857A;font-size:13px">' + esc(brandCfg) + (cfg.phone ? ' · ' + esc(cfg.phone) : '') + '</p>'
      : '<p>Bonjour ' + esc(name) + ',</p><p>Merci pour votre demande. Nous l\'avons bien reçue et revenons vers vous sous 24 h avec une proposition sur mesure.</p>' + table + '<p style="color:#8C857A;font-size:13px">' + esc(brandCfg) + (cfg.phone ? ' · ' + esc(cfg.phone) : '') + '</p>';
    await Promise.all([
      cfg.email ? send(cfg.email, (OWNLANG === "en" ? "✨ Bespoke request · " : "✨ Demande sur mesure · ") + LBL[type] + " · " + name, wrap(toOwner), email || undefined) : null,
      email ? send(email, (rl === "en" ? "Your request · " : "Votre demande · ") + brandCfg, wrap(toClient), cfg.email || undefined) : null
    ]);
    return json(res, 200, { ok: true });
  }
  if (beauty && req.method === "POST" && b.action === "waitlist") {
    const date = String(b.date || "").trim();
    const name = String(b.name || "").trim().slice(0, 120), email = String(b.email || "").trim().slice(0, 160);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: "date invalide" });
    if (!name) return json(res, 400, { error: "Indique ton prénom." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: "Indique un email valide." });
    if (!b.consent) return json(res, 400, { error: "Consentement requis" });
    const dup = await sb("resa_waitlist?blog_id=eq." + encodeURIComponent(blogId) + "&date=eq." + date + "&email=eq." + encodeURIComponent(email) + "&notified_at=is.null&select=id", {}, URL, KEY);
    if (dup.ok && Array.isArray(dup.data) && dup.data.length) return json(res, 200, { ok: true, already: true });
    const ins = await sb("resa_waitlist", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(Object.assign({ blog_id: blogId, date: date, name: name, email: email, phone: String(b.phone || "").slice(0, 40), service: String(b.service || "").slice(0, 200), dur: parseInt(b.dur, 10) || null }, (b.lang === "en" || (cfg.lang && b.lang === "fr")) ? { lang: b.lang } : {})) }, URL, KEY);
    if (!ins.ok) return json(res, 500, { error: "Liste d'attente indisponible pour le moment." });
    return json(res, 200, { ok: true });
  }

  // ----- BEAUTÉ GET : disponibilité (durée de la prestation, praticien optionnel) -----
  if (beauty && req.method === "GET") {
    const date = String(q.date || "").trim();
    const dur = reqDur(q.dur);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: "date invalide (YYYY-MM-DD)" });
    if (!staff.length) return json(res, 200, { slots: [], reason: "no_staff" });
    const exId = q.t ? verifyTok(q.t, blogId) : null;
    let svcStr = String(q.svc || "").slice(0, 300);
    if (!svcStr && exId) { const xr = await sb("reservations?id=eq." + encodeURIComponent(exId) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=service", {}, URL, KEY); svcStr = (xr.ok && Array.isArray(xr.data) && xr.data[0] && xr.data[0].service) || ""; }
    const rules = await rulesFor(svcStr);
    const wantStaff = rules.ownerStaff ? "" : String(q.staffId || "").trim();
    const cands = wantStaff ? staff.filter(function (s) { return s.id === wantStaff; }) : staff;
    if (!cands.length) return json(res, 200, { slots: [], reason: "staff_unknown" });
    const staffOut = (rules.active ? ((rules.noStaff || rules.nstaff > 1 || rules.ownerStaff) ? [] : eligible(staff, rules)) : staff).map(function (x) { return { id: x.id, name: x.name }; });
    const av = await slotsFor(date, dur, cands, exId, rules);
    if (av.reason) return json(res, 200, { slots: [], reason: av.reason, staff: staffOut, ownerStaff: !!rules.ownerStaff });
    const slots = av.slots;
    return json(res, 200, { slots: slots, dur: dur, staff: staffOut, ownerStaff: !!rules.ownerStaff });
  }

  // ----- BEAUTÉ POST : réserver (atomique par praticien) -----
  if (beauty && req.method === "POST" && !b.action && !(b.group === true || b.group === "true" || b.mode === "group")) {
    const date = String(b.date || "").trim(), time = String(b.time || "").trim();
    const dur = reqDur(b.dur || b.service_dur);
    const service = String(b.service || "").trim().slice(0, 200);
    const name = String(b.name || "").trim().slice(0, 120);
    const phone = String(b.phone || "").trim().slice(0, 40);
    const email = String(b.email || "").trim().slice(0, 160);
    const notes = String(b.notes || "").trim().slice(0, 500);
    const brandName = String(b.brandName || "").trim().slice(0, 80) || "L'institut";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,2}:\d{2}$/.test(time)) return json(res, 400, { error: "date/heure invalides" });
    if (!name) return json(res, 400, { error: "Nom requis" });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: "Un email valide est requis pour recevoir la confirmation." });
    if (!b.consent) return json(res, 400, { error: "Consentement requis" });
    if (!staff.length) return json(res, 400, { error: "Réservation en ligne non configurée" });
    const sUtc = zonedToUtc(date, time, tz);
    const eUtc = new Date(sUtc.getTime() + dur * 60000);
    if (inPause(activePauses(), sUtc.getTime(), eUtc.getTime())) return json(res, 409, { error: "Nous ne prenons pas de rendez-vous en ligne sur ce créneau. Merci de choisir un autre moment 🙏" });
    const rules = await rulesFor(service);
    const wantStaff = rules.ownerStaff ? "" : String(b.staffId || "").trim();
    const cands = wantStaff ? staff.filter(function (s) { return s.id === wantStaff; }) : staff;
    if (!cands.length) return json(res, 409, { error: "Praticien indisponible." });
    const reqLang = (b.lang === "en" || b.lang === "fr") ? b.lang : "";
    const resLang = reqLang || LANGDEF;
    const HOLD = b.hold === true; // paiement en ligne : la place est bloquée 30 min, confirmée par api/stripe.js après paiement
    const initStatus = HOLD ? "awaiting_payment" : "confirmed";
    const langCol = (reqLang === "en" || cfg.lang) ? { lang: resLang } : {}; // jamais envoyé pour un institut FR sans réglage (Sonia)
    let saved = null;
    if (rules.active) {
      // Prestation avec salle / 2 praticiennes / sans praticienne / praticiennes autorisées
      const tm = ("0" + time).slice(-5), sMs = sUtc.getTime(), eMs = eUtc.getTime();
      const av = await slotsFor(date, dur, cands, null, rules);
      if (av.slots.indexOf(tm) < 0) return json(res, 409, { error: "Ce créneau n'est plus disponible." });
      const free = rules.noStaff ? [] : (pickStaff(eligible(cands, rules), av.existing || [], sMs, eMs, rules.nstaff) || []);
      const combos = combosFor(free, rules);
      for (let i = 0; i < combos.length && i < 12; i++) {
        const cb = combos[i];
        const payload = Object.assign({
          blog_id: blogId, name: name, phone: phone, email: email, contact: (phone || email),
          covers: 1, adults: 1, children: 0, date_time: sUtc.toISOString(), end_time: eUtc.toISOString(),
          staff_id: cb[0] ? cb[0].id : null, table_id: null, service: service, service_dur: dur,
          source: "site", notes: notes, status: initStatus, consent: true, marketing_consent: !!b.marketing
        }, extraCols(cb, rules), langCol, rules.ownerStaff ? { staff_pending: true } : {});
        const ins = await sb("reservations", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(payload) }, URL, KEY);
        if (!ins.ok) { const m = JSON.stringify(ins.data || ""); if (m.indexOf("no_overlap") >= 0 || ins.status === 409) continue; break; }
        const nid = (ins.data && ins.data[0] && ins.data[0].id) || null;
        // Anti-course : 2e praticienne et capacité de la salle revérifiées après insertion
        let clash = false;
        if (nid && cb[1]) { const ex2 = (await dayResaStaff(date)).filter(function (r) { return String(r.id) !== String(nid); }); clash = !freeStaff([cb[1]], ex2, sMs, eMs); }
        if (nid && !clash && rules.room) { const rl = (await dayRoom(date, rules.room)).filter(function (r) { return String(r.id) !== String(nid); }); clash = !roomFree(rl, roomCap(rules.room), rules.seats, sMs, eMs); }
        if (clash) { await sb("reservations?id=eq." + encodeURIComponent(nid), { method: "DELETE" }, URL, KEY); if (rules.room && !cb[1]) break; continue; }
        saved = { id: nid, staff: rules.ownerStaff ? whoOf([], rules) : whoOf(cb, rules), pending: !!rules.ownerStaff }; break;
      }
    } else {
    const existing = await dayResaStaff(date);
    const ft = freeStaff(cands, existing, sUtc.getTime(), eUtc.getTime());
    if (!ft) return json(res, 409, { error: "Ce créneau n'est plus disponible." });
    const ordered = [ft].concat(cands.filter(function (s) { return s.id !== ft.id; }));
    for (let i = 0; i < ordered.length; i++) {
      const st = ordered[i];
      const payload = {
        blog_id: blogId, name: name, phone: phone, email: email, contact: (phone || email),
        covers: 1, adults: 1, children: 0, date_time: sUtc.toISOString(), end_time: eUtc.toISOString(),
        staff_id: st.id, table_id: null, service: service, service_dur: dur,
        source: "site", notes: notes, status: initStatus, consent: true, marketing_consent: !!b.marketing
      };
      Object.assign(payload, langCol);
      const ins = await sb("reservations", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(payload) }, URL, KEY);
      if (ins.ok) { saved = { id: (ins.data && ins.data[0] && ins.data[0].id) || null, staff: st.name }; break; }
      const msg = JSON.stringify(ins.data || "");
      if (msg.indexOf("no_overlap") >= 0 || ins.status === 409) continue; // praticien pris par une course → suivant
      break;
    }
    }
    if (!saved) return json(res, 409, { error: "Ce créneau vient d'être réservé. Merci de choisir un autre horaire." });
    if (HOLD) return json(res, 200, { ok: true, hold: true, id: saved.id, staff: saved.staff, sUtc: sUtc.toISOString(), eUtc: eUtc.toISOString(), lang: resLang });
    const cal = saved.id ? calPack(saved.id, blogId, brandName, service, sUtc, eUtc, 0, resLang) : {};
    const pol0 = policy();
    const emailed = await sendConfirm({ lang: resLang, brandName: brandName, name: name, email: email, sUtc: sUtc, party: 1, service: service, staff: saved.staff, tz: tz, phone: cfg.phone || "", replyTo: cfg.email || b.replyTo, beauty: true,
      manageUrl: pol0.enabled ? cal.manageUrl : "", ics: cal.ics, gcal: cal.gcal, deadlineH: pol0.deadlineH, canMove: pol0.maxChanges > 0 });
    await sendOwnerNotif({ lang: OWNLANG, brandName: brandName, name: name, sUtc: sUtc, party: 1, service: service, staff: saved.pending ? (OWNLANG === "en" ? "To assign (choose the therapist in the app)" : "À attribuer (choisis la praticienne dans l'app)") : saved.staff, notes: notes, contact: (phone || email), tz: tz, ownerEmail: cfg.email, beauty: true });
    return json(res, 200, { ok: true, id: saved.id, staff: saved.staff, emailed: emailed, manage: (pol0.enabled && cal.manageUrl) || "" });
  }

  // ====== GET : disponibilidad ======
  if (req.method === "GET") {
    const date = String(q.date || "").trim();
    const party = parseInt(q.party, 10) || 2;
    const isGroup = String(q.group || "") === "1" || String(q.group || "") === "true";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: "date invalide (YYYY-MM-DD)" });
    // ---- Mode GROUPE : tous les créneaux du service (sans filtrer par disponibilité de table) ----
    if (isGroup) {
      const wkeyG = DAY_KEYS[new Date(date + "T12:00:00Z").getUTCDay()];
      const winsG = windows[wkeyG] || [];
      if (!winsG.length) return json(res, 200, { slots: [], reason: "closed", group: true });
      const nowG = Date.now(); const slotsG = [];
      winsG.forEach(function (w) {
        const a = parseHM(w.start), z = parseHM(w.end);
        if (a == null || z == null) return;
        for (let t = a; t < z; t += step) {
          const sUtc = zonedToUtc(date, hm(t), tz).getTime();
          if (sUtc < nowG + 60 * 60 * 1000) continue;
          slotsG.push(hm(t));
        }
      });
      return json(res, 200, { slots: slotsG, turn: turn, group: true });
    }
    if (!tables.length) return json(res, 200, { slots: [], reason: "no_tables" });
    const cands = tablesFor(party);
    if (!cands.length) return json(res, 200, { slots: [], reason: "party_too_big" });
    const wkey = DAY_KEYS[new Date(date + "T12:00:00Z").getUTCDay()];
    const wins = windows[wkey] || [];
    if (!wins.length) return json(res, 200, { slots: [], reason: "closed" });
    const existing = await dayReservations(date);
    const pausesR = activePauses();
    const now = Date.now();
    const slots = [];
    let pausedHitR = false;
    wins.forEach(function (w) {
      const a = parseHM(w.start), z = parseHM(w.end);
      if (a == null || z == null) return;
      for (let t = a; t < z; t += step) {
        const sUtc = zonedToUtc(date, hm(t), tz).getTime();
        if (sUtc < now + 60 * 60 * 1000) continue; // au moins 1h à l'avance
        const eUtc = sUtc + turn * 60000;
        if (!freeTable(cands, existing, sUtc, eUtc)) continue;
        if (inPause(pausesR, sUtc, eUtc)) { pausedHitR = true; continue; }
        slots.push(hm(t));
      }
    });
    if (!slots.length && pausedHitR) return json(res, 200, { slots: [], reason: "paused", turn: turn });
    return json(res, 200, { slots: slots, turn: turn });
  }

  // ====== POST action=paid (interne) : réservation payée / carte enregistrée → confirmée + e-mails ======
  if (beauty && req.method === "POST" && b.action === "paid") {
    if (!b._secret || b._secret !== KEY) return json(res, 403, { error: "interne" });
    const xr = await sb("reservations?id=eq." + encodeURIComponent(String(b.id)) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=*", {}, URL, KEY);
    const x = xr.ok && Array.isArray(xr.data) && xr.data[0];
    if (!x) return json(res, 404, { error: "introuvable" });
    if (x.status === "confirmed" && x.paid_at) return json(res, 200, { ok: true, already: true });
    const upd = Object.assign({ status: "confirmed" }, b.set || {});
    const ur = await sb("reservations?id=eq." + encodeURIComponent(String(x.id)), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(upd) }, URL, KEY);
    if (!ur.ok) return json(res, 500, { error: "maj impossible", detail: JSON.stringify(ur.data).slice(0, 200) });
    const sUtc = new Date(x.date_time), eUtc = new Date(x.end_time), xl = langOf(x);
    const who = x.staff_pending ? (roomOf(x.room_id) ? roomOf(x.room_id).name : "") : ([staffNameOf(x.staff_id), staffNameOf(x.staff2_id)].filter(Boolean).join(" & ") || (roomOf(x.room_id) ? roomOf(x.room_id).name : ""));
    const whoOwner = x.staff_pending ? (OWNLANG === "en" ? "To assign (choose the therapist in the app)" : "À attribuer (choisis la praticienne dans l'app)") : who;
    const cal = calPack(x.id, blogId, brandCfg, x.service, sUtc, eUtc, 0, xl), pol0 = policy();
    const emailed = await sendConfirm({ lang: xl, brandName: brandCfg, name: x.name, email: x.email, sUtc: sUtc, party: 1, service: x.service, staff: who, tz: tz, phone: cfg.phone || "", replyTo: cfg.email, beauty: true,
      manageUrl: pol0.enabled ? cal.manageUrl : "", ics: cal.ics, gcal: cal.gcal, deadlineH: pol0.deadlineH, canMove: pol0.maxChanges > 0, payLine: b.payLine || "" });
    await sendOwnerNotif({ lang: OWNLANG, brandName: brandCfg, name: x.name, sUtc: sUtc, party: 1, service: x.service, staff: whoOwner, notes: (b.payLine ? "[" + b.payLine + "] " : "") + (x.notes || ""), contact: (x.phone || x.email), tz: tz, ownerEmail: cfg.email, beauty: true });
    return json(res, 200, { ok: true, emailed: emailed, manage: (pol0.enabled && cal.manageUrl) || "" });
  }

  // ====== POST action=notify : envoyer une confirmation (réservation créée dans l'app) ======
  if (req.method === "POST" && b.action === "notify") {
    const email = String(b.email || "").trim();
    if (!email) return json(res, 400, { error: "email requis" });
    let cal = {}, pol1 = null, nLang = beauty && b.beauty ? LANGDEF : "fr";
    if (beauty && b.beauty && b.id) {
      let xr = await sb("reservations?id=eq." + encodeURIComponent(String(b.id)) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=id,email,date_time,end_time,service,lang", {}, URL, KEY);
      if (!xr.ok) xr = await sb("reservations?id=eq." + encodeURIComponent(String(b.id)) + "&blog_id=eq." + encodeURIComponent(blogId) + "&select=id,email,date_time,end_time,service", {}, URL, KEY);
      const xx = xr.ok && Array.isArray(xr.data) && xr.data[0];
      if (xx && String(xx.email || "").trim().toLowerCase() === email.toLowerCase()) {
        pol1 = policy();
        nLang = langOf(xx);
        if (pol1.enabled) cal = calPack(xx.id, blogId, String(b.brandName || brandCfg).slice(0, 80), xx.service, new Date(xx.date_time), new Date(xx.end_time), 0, nLang);
      }
    }
    const emailed = await sendConfirm({
      lang: nLang, manageUrl: cal.manageUrl || "", ics: cal.ics, gcal: cal.gcal, deadlineH: pol1 ? pol1.deadlineH : 24, canMove: pol1 ? pol1.maxChanges > 0 : true,
      brandName: String(b.brandName || (b.beauty ? "L'institut" : "Le restaurant")).slice(0, 80), name: String(b.name || "").slice(0, 120),
      email: email, sUtc: new Date(b.dt || Date.now()), party: parseInt(b.party, 10) || 1,
      allergens: String(b.allergens || "").slice(0, 300), tz: tz, phone: cfg.phone || "", replyTo: cfg.email || b.replyTo,
      beauty: !!b.beauty, service: String(b.service || "").slice(0, 120), staff: String(b.staff || "").slice(0, 80)
    });
    return json(res, 200, { ok: true, emailed: emailed });
  }

  // ====== POST action=refuse : email amical de refus (demande de groupe non retenue) ======
  if (req.method === "POST" && b.action === "refuse") {
    const email = String(b.email || "").trim();
    if (!email) return json(res, 400, { error: "email requis" });
    const emailed = await sendRefusal({
      brandName: String(b.brandName || "Le restaurant").slice(0, 80), name: String(b.name || "").slice(0, 120),
      email: email, sUtc: new Date(b.dt || Date.now()), party: parseInt(b.party, 10) || 1,
      tz: tz, phone: cfg.phone || "", replyTo: cfg.email || b.replyTo
    });
    return json(res, 200, { ok: true, emailed: emailed });
  }

  // ====== POST group=true : demande de GROUPE (en attente de confirmation) ======
  if (req.method === "POST" && (b.group === true || b.group === "true" || b.mode === "group")) {
    const date = String(b.date || "").trim(), time = String(b.time || "").trim();
    const party = parseInt(b.party, 10) || 0;
    const children = Math.max(0, parseInt(b.children, 10) || 0);
    const name = String(b.name || "").trim().slice(0, 120);
    const phone = String(b.phone || "").trim().slice(0, 40);
    const email = String(b.email || "").trim().slice(0, 160);
    const allergens = String(b.allergens || "").trim().slice(0, 300);
    const notes = String(b.notes || "").trim().slice(0, 500);
    const brandName = String(b.brandName || "").trim().slice(0, 80) || "Le restaurant";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,2}:\d{2}$/.test(time)) return json(res, 400, { error: "date/heure invalides" });
    if (!name || party < 1) return json(res, 400, { error: "Nom et nombre de convives requis" });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json(res, 400, { error: "Un email valide est requis pour recevoir la confirmation." });
    if (!b.consent) return json(res, 400, { error: "Consentement requis" });
    const sUtc = zonedToUtc(date, time, tz);
    const eUtc = new Date(sUtc.getTime() + turn * 60000);
    const payload = {
      blog_id: blogId, name: name, phone: phone, email: email, contact: (phone || email),
      adults: Math.max(1, party - children), children: children, covers: party,
      date_time: sUtc.toISOString(), end_time: eUtc.toISOString(), table_id: null,
      source: "site-groupe", allergens: allergens, notes: notes, status: "pending", consent: true, marketing_consent: !!b.marketing
    };
    const ins = await sb("reservations", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(payload) }, URL, KEY);
    if (!ins.ok) return json(res, 500, { error: "Impossible d'enregistrer la demande. Réessaie." });
    await sendOwnerNotif({ brandName: brandName, name: name, sUtc: sUtc, party: party, allergens: allergens, notes: notes, contact: (phone || email), tz: tz, ownerEmail: cfg.email, group: true });
    return json(res, 200, { ok: true, pending: true, id: (ins.data && ins.data[0] && ins.data[0].id) || null });
  }

  // ====== POST action=cancel : email d'annulation (réservation confirmée annulée par le restaurant) ======
  if (req.method === "POST" && b.action === "cancel") {
    const email = String(b.email || "").trim();
    if (!email) return json(res, 400, { error: "email requis" });
    const emailed = await sendCancellation({
      brandName: String(b.brandName || "Le restaurant").slice(0, 80), name: String(b.name || "").slice(0, 120),
      email: email, sUtc: new Date(b.dt || Date.now()), party: parseInt(b.party, 10) || 1,
      tz: tz, phone: cfg.phone || "", replyTo: cfg.email || b.replyTo
    });
    return json(res, 200, { ok: true, emailed: emailed });
  }

  // ====== POST action=remind : email « on vous attend » (client en retard) ======
  if (req.method === "POST" && b.action === "remind") {
    const email = String(b.email || "").trim();
    if (!email) return json(res, 400, { error: "email requis" });
    const emailed = await sendWaiting({
      brandName: String(b.brandName || "Le restaurant").slice(0, 80), name: String(b.name || "").slice(0, 120),
      email: email, sUtc: new Date(b.dt || Date.now()), party: parseInt(b.party, 10) || 1,
      tz: tz, phone: cfg.phone || "", replyTo: cfg.email || b.replyTo
    });
    return json(res, 200, { ok: true, emailed: emailed });
  }

  // ====== POST : réserver (atomique) ======
  if (req.method === "POST") {
    const date = String(b.date || "").trim(), time = String(b.time || "").trim();
    const party = parseInt(b.party, 10) || 0;
    const children = Math.max(0, parseInt(b.children, 10) || 0);
    const name = String(b.name || "").trim().slice(0, 120);
    const phone = String(b.phone || "").trim().slice(0, 40);
    const email = String(b.email || "").trim().slice(0, 160);
    const allergens = String(b.allergens || "").trim().slice(0, 300);
    const notes = String(b.notes || "").trim().slice(0, 500);
    const brandName = String(b.brandName || "").trim().slice(0, 80) || "Le restaurant";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,2}:\d{2}$/.test(time)) return json(res, 400, { error: "date/heure invalides" });
    if (!name || party < 1) return json(res, 400, { error: "Nom et nombre de convives requis" });
    if (!b.consent) return json(res, 400, { error: "Consentement requis" });
    if (!tables.length) return json(res, 400, { error: "Réservation en ligne non configurée" });

    const sUtc = zonedToUtc(date, time, tz);
    const eUtc = new Date(sUtc.getTime() + turn * 60000);
    if (inPause(activePauses(), sUtc.getTime(), eUtc.getTime())) return json(res, 409, { error: "Nous ne prenons pas de réservation en ligne sur ce créneau. Merci de choisir un autre moment 🙏" });
    const cands = tablesFor(party);
    if (!cands.length) return json(res, 409, { error: "Aucune table ne peut accueillir " + party + " personnes." });

    // Intento por cada mesa libre; la restricción de exclusión de Postgres garantiza que no haya solape aunque haya carrera.
    const existing = await dayReservations(date);
    let ordered = cands.slice();
    const ft = freeTable(cands, existing, sUtc.getTime(), eUtc.getTime());
    if (!ft) return json(res, 409, { error: "Ce créneau n'est plus disponible." });
    // poner la mesa elegida primero, luego el resto como respaldo ante carreras
    ordered = [ft].concat(cands.filter(function (t) { return t.id !== ft.id; }));

    let saved = null, lastErr = null;
    for (let i = 0; i < ordered.length; i++) {
      const t = ordered[i];
      const payload = {
        blog_id: blogId, name: name, phone: phone, email: email,
        contact: (phone || email), adults: Math.max(1, party - children), children: children, covers: party,
        date_time: sUtc.toISOString(), end_time: eUtc.toISOString(), table_id: t.id,
        source: "site", allergens: allergens, notes: notes, status: "confirmed", consent: true, marketing_consent: !!b.marketing
      };
      const ins = await sb("reservations", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(payload) }, URL, KEY);
      if (ins.ok) { saved = { id: (ins.data && ins.data[0] && ins.data[0].id) || null, table: t.name }; break; }
      lastErr = ins;
      const msg = JSON.stringify(ins.data || "");
      if (msg.indexOf("no_overlap") >= 0 || ins.status === 409) continue; // mesa ocupada por carrera → probar siguiente
      break; // otro error → parar
    }
    if (!saved) return json(res, 409, { error: "Ce créneau vient d'être réservé. Merci de choisir un autre horaire." });

    // Email de confirmación al cliente (si Resend configurado y hay email)
    const emailed = await sendConfirm({ brandName: brandName, name: name, email: email, sUtc: sUtc, party: party, allergens: allergens, tz: tz, phone: cfg.phone || "", replyTo: cfg.email || b.replyTo });
    // Notification au restaurant (nouvelle réservation)
    await sendOwnerNotif({ brandName: brandName, name: name, sUtc: sUtc, party: party, allergens: allergens, notes: notes, contact: (phone || email), tz: tz, ownerEmail: cfg.email, table: saved.table, group: false });
    return json(res, 200, { ok: true, id: saved.id, table: saved.table, emailed: emailed });
  }

  return json(res, 405, { error: "Méthode non autorisée" });
};

function esc(s) { return String(s == null ? "" : s).replace(/[<>&"]/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]; }); }

async function sendOwnerNotif(o) {
  if (o.lang === "en" && o.beauty) return sendOwnerNotifEn(o);
  const RK = (process.env.RESEND_API_KEY || "").trim();
  const FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  const to = String(o.ownerEmail || "").trim();
  if (!RK || !to) return false;
  try {
    const dt = new Date(o.sUtc).toLocaleString("fr-FR", { timeZone: o.tz || "Europe/Paris", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const party = o.party || 1;
    const isG = !!o.group;
    const title = isG ? "NOUVELLE DEMANDE DE GROUPE" : (o.beauty ? "NOUVEAU RENDEZ-VOUS" : "NOUVELLE RÉSERVATION");
    const accent = isG ? "#C4A265" : "#2E9E6B";
    const html =
      '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1A1510">' +
      '<div style="background:#1A1510;color:#F5F0E8;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:20px;font-weight:600">' + esc(o.brandName) + '</div><div style="color:' + accent + ';font-size:13px;letter-spacing:.05em">' + title + '</div></div>' +
      '<div style="border:1px solid #EAE4D9;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px">' +
      (isG ? '<p style="font-size:15px;line-height:1.6"><b>Une demande de groupe attend ta confirmation.</b> Ouvre l\'app .HOSPIRE PRO → Réservations pour l\'accepter. Le client sera prévenu automatiquement.</p>' : '<p style="font-size:15px;line-height:1.6">' + (o.beauty ? 'Un nouveau rendez-vous vient d\'arriver depuis ton site.' : 'Une nouvelle réservation vient d\'arriver depuis ton site.') + '</p>') +
      '<table style="font-size:14px;line-height:2;margin:8px 0">' +
      '<tr><td>👤</td><td style="padding-left:8px">' + esc(o.name) + '</td></tr>' +
      (o.beauty && o.service ? '<tr><td>💅</td><td style="padding-left:8px">' + esc(o.service) + '</td></tr>' : '') +
      '<tr><td>📅</td><td style="padding-left:8px">' + esc(dt) + '</td></tr>' +
      (o.beauty ? (o.staff ? '<tr><td>👩</td><td style="padding-left:8px">Avec ' + esc(o.staff) + '</td></tr>' : '') : '<tr><td>👥</td><td style="padding-left:8px">' + party + ' personne' + (party > 1 ? 's' : '') + '</td></tr>') +
      (o.contact ? '<tr><td>📞</td><td style="padding-left:8px">' + esc(o.contact) + '</td></tr>' : '') +
      (o.table ? '<tr><td>🍽️</td><td style="padding-left:8px">Table : ' + esc(o.table) + '</td></tr>' : '') +
      (o.allergens ? '<tr><td>⚠️</td><td style="padding-left:8px">' + esc(o.allergens) + '</td></tr>' : '') +
      (o.notes ? '<tr><td>📝</td><td style="padding-left:8px">' + esc(o.notes) + '</td></tr>' : '') +
      '</table>' +
      '<p style="font-size:12.5px;color:#8C857A">.HOSPIRE PRO — ton foyer digital</p>' +
      '</div></div>';
    const er = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" },
      body: JSON.stringify({ from: esc(o.brandName) + " <" + FROM + ">", to: [to], subject: (isG ? "🔔 Demande de groupe — " : (o.beauty ? "🔔 Nouveau rendez-vous — " : "🔔 Nouvelle réservation — ")) + o.brandName, html: html })
    });
    return er.ok;
  } catch (e) { return false; }
}

async function sendWaiting(o) {
  const RK = (process.env.RESEND_API_KEY || "").trim();
  const FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !o.email) return false;
  try {
    const dt = new Date(o.sUtc).toLocaleString("fr-FR", { timeZone: o.tz || "Europe/Paris", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const party = o.party || 1;
    const tel = (o.phone || "").replace(/\s+/g, "");
    const html =
      '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1A1510">' +
      '<div style="background:#1A1510;color:#F5F0E8;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:20px;font-weight:600">' + esc(o.brandName) + '</div><div style="color:#C4A265;font-size:13px;letter-spacing:.05em">ON VOUS ATTEND 🕐</div></div>' +
      '<div style="border:1px solid #EAE4D9;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px;font-size:15px;line-height:1.65">' +
      '<p>Bonjour ' + esc(o.name) + ',</p>' +
      '<p>Votre table pour <b>' + party + ' personne' + (party > 1 ? 's' : '') + '</b> (' + esc(dt) + ') vous attend chez ' + esc(o.brandName) + ' !</p>' +
      '<p>On garde votre place encore un petit moment. Si vous êtes en route, à tout de suite 🙂' + (tel ? (' Si vous avez un empêchement ou du retard, prévenez-nous vite au <a href="tel:' + esc(tel) + '" style="color:#B5904E;text-decoration:none;font-weight:600">' + esc(o.phone) + '</a>.') : ' Si vous avez un empêchement, prévenez-nous vite, merci.') + '</p>' +
      '<p style="color:#8C857A;font-size:13.5px">À très vite,<br>' + esc(o.brandName) + '</p>' +
      '</div></div>';
    const er = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" },
      body: JSON.stringify({ from: esc(o.brandName) + " <" + FROM + ">", to: [o.email], subject: "On vous attend chez " + o.brandName + " 🕐", html: html, reply_to: o.replyTo || undefined })
    });
    return er.ok;
  } catch (e) { return false; }
}

async function sendCancellation(o) {
  const RK = (process.env.RESEND_API_KEY || "").trim();
  const FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !o.email) return false;
  try {
    const dt = new Date(o.sUtc).toLocaleString("fr-FR", { timeZone: o.tz || "Europe/Paris", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const party = o.party || 1;
    const tel = (o.phone || "").replace(/\s+/g, "");
    const html =
      '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1A1510">' +
      '<div style="background:#1A1510;color:#F5F0E8;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:20px;font-weight:600">' + esc(o.brandName) + '</div><div style="color:#C9564F;font-size:13px;letter-spacing:.05em">RÉSERVATION ANNULÉE</div></div>' +
      '<div style="border:1px solid #EAE4D9;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px;font-size:15px;line-height:1.65">' +
      '<p>Bonjour ' + esc(o.name) + ',</p>' +
      '<p>Nous devons malheureusement annuler votre réservation prévue le <b>' + esc(dt) + '</b> (' + party + ' personne' + (party > 1 ? 's' : '') + '). Nous en sommes sincèrement désolés pour la gêne occasionnée.</p>' +
      '<p style="margin:14px 0"><b>Pour reprogrammer :</b><br>• Choisissez un nouveau créneau depuis notre page de réservation.<br>' + (tel ? ('• Ou appelez-nous au <a href="tel:' + esc(tel) + '" style="color:#B5904E;text-decoration:none;font-weight:600">' + esc(o.phone) + '</a>, nous ferons le maximum pour vous trouver une place.') : '• Ou contactez-nous directement, nous ferons le maximum pour vous accueillir.') + '</p>' +
      '<p style="color:#8C857A;font-size:13.5px">Avec toutes nos excuses, et au plaisir de vous recevoir,<br>' + esc(o.brandName) + '</p>' +
      '</div></div>';
    const er = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" },
      body: JSON.stringify({ from: esc(o.brandName) + " <" + FROM + ">", to: [o.email], subject: "Annulation de votre réservation chez " + o.brandName, html: html, reply_to: o.replyTo || undefined })
    });
    return er.ok;
  } catch (e) { return false; }
}

async function sendRefusal(o) {
  const RK = (process.env.RESEND_API_KEY || "").trim();
  const FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !o.email) return false;
  try {
    const dt = new Date(o.sUtc).toLocaleString("fr-FR", { timeZone: o.tz || "Europe/Paris", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const party = o.party || 1;
    const tel = (o.phone || "").replace(/\s+/g, "");
    const html =
      '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1A1510">' +
      '<div style="background:#1A1510;color:#F5F0E8;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:20px;font-weight:600">' + esc(o.brandName) + '</div><div style="color:#C4A265;font-size:13px;letter-spacing:.05em">À PROPOS DE VOTRE DEMANDE</div></div>' +
      '<div style="border:1px solid #EAE4D9;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px;font-size:15px;line-height:1.65">' +
      '<p>Bonjour ' + esc(o.name) + ',</p>' +
      '<p>Merci beaucoup pour votre demande de réservation pour <b>' + party + ' personne' + (party > 1 ? 's' : '') + '</b> le ' + esc(dt) + '.</p>' +
      '<p>Malheureusement, nous ne pouvons pas vous accueillir sur ce créneau. Nous en sommes vraiment désolés — l\'envie d\'accueillir votre groupe, elle, y est totalement !</p>' +
      '<p style="margin:14px 0"><b>Deux options :</b><br>• Retentez votre chance sur <b>une autre date</b> depuis notre page de réservation.<br>' + (tel ? ('• Appelez-nous au <a href="tel:' + esc(tel) + '" style="color:#B5904E;text-decoration:none;font-weight:600">' + esc(o.phone) + '</a> pour trouver ensemble la meilleure solution pour votre groupe.') : '• Contactez-nous directement pour organiser votre venue.') + '</p>' +
      '<p style="color:#8C857A;font-size:13.5px">Au plaisir de vous recevoir très bientôt,<br>' + esc(o.brandName) + '</p>' +
      '</div></div>';
    const er = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" },
      body: JSON.stringify({ from: esc(o.brandName) + " <" + FROM + ">", to: [o.email], subject: "Votre demande de réservation chez " + o.brandName, html: html, reply_to: o.replyTo || undefined })
    });
    return er.ok;
  } catch (e) { return false; }
}

async function sendConfirm(o) {
  if (o.lang === "en" && o.beauty) return sendConfirmEn(o);
  const RK = (process.env.RESEND_API_KEY || "").trim();
  const FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !o.email) return false;
  try {
    const dt = new Date(o.sUtc).toLocaleString("fr-FR", { timeZone: o.tz || "Europe/Paris", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const party = o.party || 1;
    const html =
      '<div style="font-family:Georgia,serif;max-width:520px;margin:auto;color:#1A1510">' +
      (o.beauty ? '<div style="background:#FCF5F3;color:#4A333A;border:1px solid #F4E4E8;border-bottom:none;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:20px;font-weight:600">' : '<div style="background:#1A1510;color:#F5F0E8;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:20px;font-weight:600">') + esc(o.brandName) + '</div><div style="color:' + (o.beauty ? '#B5567F' : '#C4A265') + ';font-size:13px;letter-spacing:.05em' + (o.beauty ? ';font-weight:700;font-family:Arial,sans-serif' : '') + '">' + (o.moved ? 'RENDEZ-VOUS MODIFIÉ' : (o.beauty ? 'RENDEZ-VOUS CONFIRMÉ' : 'RÉSERVATION CONFIRMÉE')) + '</div></div>' +
      '<div style="border:1px solid #EAE4D9;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px;font-family:Arial,sans-serif">' +
      '<p style="font-size:15px">Bonjour ' + esc(o.name) + ',</p>' +
      '<p style="font-size:15px;line-height:1.6">' + (o.moved ? 'Votre rendez-vous a bien été déplacé. Voici le nouveau récapitulatif :' : o.beauty ? 'Votre rendez-vous est confirmé. Voici le récapitulatif :' : 'Votre table est réservée. Voici le récapitulatif :') + '</p>' +
      '<table style="font-size:14px;line-height:2;margin:8px 0">' +
      (o.beauty && o.service ? '<tr><td>💅</td><td style="padding-left:8px">' + esc(o.service) + '</td></tr>' : '') +
      '<tr><td>📅</td><td style="padding-left:8px">' + (o.moved && o.oldUtc ? '<s style="color:#B295A0">' + esc(_when(o.oldUtc, o.tz)) + '</s><br>→ <b>' + esc(dt) + '</b>' : esc(dt)) + '</td></tr>' +
      (o.beauty ? (o.staff ? '<tr><td>👩</td><td style="padding-left:8px">Avec ' + esc(o.staff) + '</td></tr>' : '') : '<tr><td>👥</td><td style="padding-left:8px">' + party + ' personne' + (party > 1 ? 's' : '') + '</td></tr>') +
      (o.allergens ? '<tr><td>⚠️</td><td style="padding-left:8px">Allergènes : ' + esc(o.allergens) + '</td></tr>' : '') +
      (o.payLine ? '<tr><td>💳</td><td style="padding-left:8px">' + esc(o.payLine) + '</td></tr>' : '') +
      '</table>' +
      (o.manageUrl ? manageBlock(o) : ('<p style="font-size:13px;color:#8C857A;line-height:1.6">Une question, une modification ou une annulation ?' + (o.phone ? (' Appelez-nous au <a href="tel:' + esc(o.phone).replace(/\s+/g, '') + '" style="color:#B5904E;text-decoration:none">' + esc(o.phone) + '</a>.') : ' Contactez directement le restaurant.') + '</p>')) +
      '<p style="font-size:13px;color:#8C857A">À très bientôt,<br>' + esc(o.brandName) + '</p>' +
      '</div></div>';
    const er = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({ from: esc(o.brandName) + " <" + FROM + ">", to: [o.email], subject: (o.moved ? "Rendez-vous modifié chez " : (o.beauty ? "Votre rendez-vous chez " : "Votre réservation chez ")) + o.brandName + " ✓", html: html, reply_to: o.replyTo || undefined }, o.ics ? { attachments: [{ filename: "rendez-vous.ics", content: o.ics }] } : {}))
    });
    return er.ok;
  } catch (e) { return false; }
}

// ===================== Emails « gestion par la cliente » (beauté) =====================
const _R = { rose: "#E88FA8", roseD: "#B5567F", cream: "#FCF5F3", ink: "#4A333A", muted: "#9C7F89", line: "#F4E4E8" };
function _bHead(brand, label, color) {
  return '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:' + _R.ink + '">' +
    '<div style="background:' + _R.cream + ';border:1px solid ' + _R.line + ';border-bottom:none;padding:22px 24px;border-radius:16px 16px 0 0"><div style="font-family:Georgia,serif;font-size:21px;font-weight:600;color:' + _R.ink + '">' + esc(brand) + '</div><div style="color:' + (color || _R.roseD) + ';font-size:12.5px;letter-spacing:.08em;font-weight:700;margin-top:3px">' + label + '</div></div>' +
    '<div style="border:1px solid ' + _R.line + ';border-top:none;border-radius:0 0 16px 16px;padding:22px 24px;font-size:15px;line-height:1.65;background:#fff">';
}
const _bFoot = '</div></div>';
function _btn(href, txt, ghost) {
  return '<a href="' + esc(href) + '" style="display:inline-block;margin:5px 4px;padding:12px 22px;border-radius:100px;font-weight:700;font-size:14.5px;text-decoration:none;' +
    (ghost ? 'background:#fff;color:' + _R.roseD + ';border:1.5px solid ' + _R.rose : 'background:' + _R.rose + ';color:#fff;border:1.5px solid ' + _R.rose) + '">' + txt + '</a>';
}
async function _send(to, brand, subject, html, replyTo, attachments) {
  const RK = (process.env.RESEND_API_KEY || "").trim();
  const FROM = (process.env.RESEND_FROM || "reservations@hospireclub.com").trim();
  if (!RK || !to) return false;
  try {
    const body = { from: esc(brand) + " <" + FROM + ">", to: [to], subject: subject, html: html, reply_to: replyTo || undefined };
    if (attachments && attachments.length) body.attachments = attachments;
    const er = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + RK, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return er.ok;
  } catch (e) { return false; }
}
function _when(d, tz) { return new Date(d).toLocaleString("fr-FR", { timeZone: tz || "Europe/Paris", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); }
function _telLine(phone) { const tel = String(phone || "").replace(/\s+/g, ""); return tel ? ' <a href="tel:' + esc(tel) + '" style="color:' + _R.roseD + ';font-weight:600;text-decoration:none">' + esc(phone) + '</a>' : ''; }

// Bloc boutons ajouté aux confirmations / rappels beauté
function manageBlock(o) {
  if (!o.manageUrl) return "";
  const dl = (o.deadlineH != null) ? o.deadlineH : 24;
  return '<div style="text-align:center;margin:18px 0 4px">' +
    (o.confirmUrl ? _btn(o.confirmUrl, "✓ Je confirme ma venue") : '') +
    (o.canMove === false ? '' : _btn(o.manageUrl + "&a=move", "Modifier", !!o.confirmUrl)) +
    _btn(o.manageUrl + "&a=cancel", "Annuler", true) + '</div>' +
    (o.gcal ? '<p style="text-align:center;font-size:13px;margin:6px 0 0"><a href="' + esc(o.gcal) + '" style="color:' + _R.roseD + ';text-decoration:none">📅 Ajouter à mon agenda</a></p>' : '') +
    '<p style="text-align:center;font-size:12px;color:' + _R.muted + ';line-height:1.6;margin:12px 0 0">Modification ou annulation en ligne jusqu\'à ' + dl + ' h avant le rendez-vous.' + (o.phone ? ' Ensuite, appelez-nous au' + _telLine(o.phone) + '.' : '') + '</p>';
}

async function sendOwnerChange(o) {
  if (o.lang === "en") return sendOwnerChangeEn(o);
  const to = String(o.ownerEmail || "").trim(); if (!to) return false;
  const mv = o.kind === "move";
  const html = _bHead(o.brandName, mv ? "RENDEZ-VOUS DÉPLACÉ PAR LA CLIENTE" : "RENDEZ-VOUS ANNULÉ PAR LA CLIENTE", mv ? "#B5904E" : "#C9564F") +
    '<p style="margin:0 0 10px"><b>' + esc(o.name || "Une cliente") + '</b> ' + (mv ? 'a changé son rendez-vous depuis le lien de son email.' : 'a annulé son rendez-vous depuis le lien de son email.') + '</p>' +
    '<table style="font-size:14px;line-height:2;margin:6px 0">' +
    (o.service ? '<tr><td>💅</td><td style="padding-left:8px">' + esc(o.service) + '</td></tr>' : '') +
    '<tr><td>📅</td><td style="padding-left:8px">' + (mv ? '<s style="color:' + _R.muted + '">' + esc(_when(o.oldUtc, o.tz)) + '</s><br><b>→ ' + esc(_when(o.newUtc, o.tz)) + '</b>' : '<s>' + esc(_when(o.oldUtc, o.tz)) + '</s>') + '</td></tr>' +
    (o.staff ? '<tr><td>👩</td><td style="padding-left:8px">' + (mv ? 'Avec ' : '') + esc(o.staff) + '</td></tr>' : '') +
    (o.reason ? '<tr><td>💬</td><td style="padding-left:8px">« ' + esc(o.reason) + ' »</td></tr>' : '') +
    (o.contact ? '<tr><td>📞</td><td style="padding-left:8px">' + esc(o.contact) + '</td></tr>' : '') +
    '</table>' +
    '<p style="font-size:13px;color:' + _R.muted + '">' + (mv ? 'L\'agenda de l\'app est déjà à jour.' : 'Le créneau est de nouveau réservable en ligne. Si des clientes attendaient une place ce jour-là, elles ont été prévenues automatiquement.') + '</p>' +
    '<p style="font-size:12px;color:' + _R.muted + '">.HOSPIRE PRO</p>' + _bFoot;
  const short = new Date(o.oldUtc).toLocaleString("fr-FR", { timeZone: o.tz || "Europe/Paris", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return _send(to, o.brandName, (mv ? "↻ RDV déplacé — " : "❌ RDV annulé — ") + (o.name || "Cliente") + " · " + short, html);
}

async function sendClientCancelled(o) {
  if (o.lang === "en") return sendClientCancelledEn(o);
  const html = _bHead(o.brandName, "ANNULATION CONFIRMÉE") +
    '<p>Bonjour ' + esc(o.name || "") + ',</p>' +
    '<p>Votre rendez-vous' + (o.service ? ' <b>' + esc(o.service) + '</b>' : '') + ' du <b>' + esc(_when(o.sUtc, o.tz)) + '</b> est bien annulé. Merci de nous avoir prévenus 🌸</p>' +
    '<div style="text-align:center;margin:16px 0 6px">' + _btn(o.url, "Reprendre rendez-vous") + '</div>' +
    '<p style="font-size:13px;color:' + _R.muted + '">À bientôt,<br>' + esc(o.brandName) + '</p>' + _bFoot;
  return _send(o.email, o.brandName, "Annulation confirmée — " + o.brandName, html, o.replyTo);
}

async function sendWaitlistOpen(o) {
  if (o.lang === "en") return sendWaitlistOpenEn(o);
  const html = _bHead(o.brandName, "UNE PLACE S'EST LIBÉRÉE ✨") +
    '<p>Bonjour ' + esc(o.name || "") + ',</p>' +
    '<p>Bonne nouvelle : un créneau vient de se libérer le <b>' + esc(o.label) + '</b>. Vous nous aviez demandé d\'être prévenue.</p>' +
    '<p style="font-size:14px;color:' + _R.muted + '">Premier arrivé, premier servi : réservez vite si l\'horaire vous convient.</p>' +
    '<div style="text-align:center;margin:16px 0 6px">' + _btn(o.url, "Voir les créneaux") + '</div>' +
    '<p style="font-size:13px;color:' + _R.muted + '">À très vite,<br>' + esc(o.brandName) + '</p>' + _bFoot;
  return _send(o.email, o.brandName, "Une place s'est libérée chez " + o.brandName + " ✨", html, o.replyTo);
}

// ===================== Emails en ANGLAIS (beauté) — choisis par la langue du RDV / de l'institut =====================
function _whenEn(d, tz) { return new Date(d).toLocaleString("en-GB", { timeZone: tz || "Europe/Paris", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }); }
function manageBlockEn(o) {
  if (!o.manageUrl) return "";
  const dl = (o.deadlineH != null) ? o.deadlineH : 24;
  return '<div style="text-align:center;margin:18px 0 4px">' +
    (o.confirmUrl ? _btn(o.confirmUrl, "✓ I confirm I'm coming") : '') +
    (o.canMove === false ? '' : _btn(o.manageUrl + "&a=move", "Change", !!o.confirmUrl)) +
    _btn(o.manageUrl + "&a=cancel", "Cancel", true) + '</div>' +
    (o.gcal ? '<p style="text-align:center;font-size:13px;margin:6px 0 0"><a href="' + esc(o.gcal) + '" style="color:' + _R.roseD + ';text-decoration:none">📅 Add to my calendar</a></p>' : '') +
    '<p style="text-align:center;font-size:12px;color:' + _R.muted + ';line-height:1.6;margin:12px 0 0">You can change or cancel online up to ' + dl + ' h before your appointment.' + (o.phone ? ' After that, please call us on' + _telLine(o.phone) + '.' : '') + '</p>';
}
async function sendConfirmEn(o) {
  const dt = _whenEn(o.sUtc, o.tz);
  const html = _bHead(o.brandName, o.moved ? "APPOINTMENT CHANGED" : "APPOINTMENT CONFIRMED") +
    '<p>Hello ' + esc(o.name || "") + ',</p>' +
    '<p>' + (o.moved ? 'Your appointment has been moved. Here are the new details:' : 'Your appointment is confirmed. Here are the details:') + '</p>' +
    '<table style="font-size:14px;line-height:2;margin:8px 0">' +
    (o.service ? '<tr><td>💆</td><td style="padding-left:8px">' + esc(o.service) + '</td></tr>' : '') +
    '<tr><td>📅</td><td style="padding-left:8px">' + (o.moved && o.oldUtc ? '<s style="color:#B295A0">' + esc(_whenEn(o.oldUtc, o.tz)) + '</s><br>→ <b>' + esc(dt) + '</b>' : esc(dt)) + '</td></tr>' +
    (o.staff ? '<tr><td>👩</td><td style="padding-left:8px">With ' + esc(o.staff) + '</td></tr>' : '') +
    (o.payLine ? '<tr><td>💳</td><td style="padding-left:8px">' + esc(o.payLine) + '</td></tr>' : '') +
    '</table>' +
    (o.manageUrl ? manageBlockEn(o) : (o.phone ? '<p style="font-size:13px;color:' + _R.muted + '">Any question or change? Call us on' + _telLine(o.phone) + '.</p>' : '')) +
    '<p style="font-size:13px;color:' + _R.muted + '">See you soon,<br>' + esc(o.brandName) + '</p>' + _bFoot;
  const att = o.ics ? [{ filename: "appointment.ics", content: o.ics }] : null;
  return _send(o.email, o.brandName, (o.moved ? "Appointment changed at " : "Your appointment at ") + o.brandName + " ✓", html, o.replyTo, att);
}
async function sendClientCancelledEn(o) {
  const html = _bHead(o.brandName, "CANCELLATION CONFIRMED") +
    '<p>Hello ' + esc(o.name || "") + ',</p>' +
    '<p>Your appointment' + (o.service ? ' <b>' + esc(o.service) + '</b>' : '') + ' on <b>' + esc(_whenEn(o.sUtc, o.tz)) + '</b> has been cancelled. Thank you for letting us know 🌸</p>' +
    '<div style="text-align:center;margin:16px 0 6px">' + _btn(o.url, "Book again") + '</div>' +
    '<p style="font-size:13px;color:' + _R.muted + '">See you soon,<br>' + esc(o.brandName) + '</p>' + _bFoot;
  return _send(o.email, o.brandName, "Cancellation confirmed — " + o.brandName, html, o.replyTo);
}
async function sendWaitlistOpenEn(o) {
  const html = _bHead(o.brandName, "A SPOT HAS OPENED UP ✨") +
    '<p>Hello ' + esc(o.name || "") + ',</p>' +
    '<p>Good news: a time slot has just opened up on <b>' + esc(o.label) + '</b>. You asked us to let you know.</p>' +
    '<p style="font-size:14px;color:' + _R.muted + '">First come, first served — book quickly if the time suits you.</p>' +
    '<div style="text-align:center;margin:16px 0 6px">' + _btn(o.url, "See available times") + '</div>' +
    '<p style="font-size:13px;color:' + _R.muted + '">See you soon,<br>' + esc(o.brandName) + '</p>' + _bFoot;
  return _send(o.email, o.brandName, "A spot has opened up at " + o.brandName + " ✨", html, o.replyTo);
}
async function sendOwnerChangeEn(o) {
  const to = String(o.ownerEmail || "").trim(); if (!to) return false;
  const mv = o.kind === "move";
  const html = _bHead(o.brandName, mv ? "APPOINTMENT MOVED BY THE CLIENT" : "APPOINTMENT CANCELLED BY THE CLIENT", mv ? "#B5904E" : "#C9564F") +
    '<p style="margin:0 0 10px"><b>' + esc(o.name || "A client") + '</b> ' + (mv ? 'changed their appointment from the link in their email.' : 'cancelled their appointment from the link in their email.') + '</p>' +
    '<table style="font-size:14px;line-height:2;margin:6px 0">' +
    (o.service ? '<tr><td>💆</td><td style="padding-left:8px">' + esc(o.service) + '</td></tr>' : '') +
    '<tr><td>📅</td><td style="padding-left:8px">' + (mv ? '<s style="color:' + _R.muted + '">' + esc(_whenEn(o.oldUtc, o.tz)) + '</s><br><b>→ ' + esc(_whenEn(o.newUtc, o.tz)) + '</b>' : '<s>' + esc(_whenEn(o.oldUtc, o.tz)) + '</s>') + '</td></tr>' +
    (o.staff ? '<tr><td>👩</td><td style="padding-left:8px">' + esc(o.staff) + '</td></tr>' : '') +
    (o.reason ? '<tr><td>💬</td><td style="padding-left:8px">“' + esc(o.reason) + '”</td></tr>' : '') +
    (o.contact ? '<tr><td>📞</td><td style="padding-left:8px">' + esc(o.contact) + '</td></tr>' : '') +
    '</table>' +
    '<p style="font-size:13px;color:' + _R.muted + '">' + (mv ? 'Your agenda in the app is already up to date.' : 'The time slot is bookable online again. Clients on the waiting list for that day have been notified automatically.') + '</p>' +
    '<p style="font-size:12px;color:' + _R.muted + '">.HOSPIRE PRO</p>' + _bFoot;
  const short = new Date(o.oldUtc).toLocaleString("en-GB", { timeZone: o.tz || "Europe/Paris", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return _send(to, o.brandName, (mv ? "↻ Appointment moved — " : "❌ Appointment cancelled — ") + (o.name || "Client") + " · " + short, html);
}
async function sendOwnerNotifEn(o) {
  const to = String(o.ownerEmail || "").trim(); if (!to) return false;
  const html = _bHead(o.brandName, "NEW APPOINTMENT", "#2E9E6B") +
    '<p style="margin:0 0 10px">A new appointment has just been booked on your website.</p>' +
    '<table style="font-size:14px;line-height:2;margin:6px 0">' +
    '<tr><td>👤</td><td style="padding-left:8px">' + esc(o.name) + '</td></tr>' +
    (o.service ? '<tr><td>💆</td><td style="padding-left:8px">' + esc(o.service) + '</td></tr>' : '') +
    '<tr><td>📅</td><td style="padding-left:8px">' + esc(_whenEn(o.sUtc, o.tz)) + '</td></tr>' +
    (o.staff ? '<tr><td>👩</td><td style="padding-left:8px">With ' + esc(o.staff) + '</td></tr>' : '') +
    (o.contact ? '<tr><td>📞</td><td style="padding-left:8px">' + esc(o.contact) + '</td></tr>' : '') +
    (o.notes ? '<tr><td>📝</td><td style="padding-left:8px">' + esc(o.notes) + '</td></tr>' : '') +
    '</table><p style="font-size:12px;color:' + _R.muted + '">.HOSPIRE PRO</p>' + _bFoot;
  return _send(to, o.brandName, "🔔 New appointment — " + o.brandName, html);
}
