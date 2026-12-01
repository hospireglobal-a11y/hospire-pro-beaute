// .HOSPIRE PRO — Normalisation + fusion d'un fichier de clientes (import Excel/CSV : Salonkee, Planity, export maison…)
// Module partagé : utilisé par api/clients.js (bouton « Importer mes clientes ») et par les scripts d'import internes.
// Entrée : lignes déjà « mappées » { prename, name, fullname, email, phone, areaCode, lang, gender, birthday,
//          marketing_email, marketing_sms, loyalty_points, first_visit, last_visit }
// Sortie : { clients: [...], stats: {...}, fusions: [[noms…], …] }

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function clean(v) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim(); }
function nkey(v) { return clean(v).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").trim(); }

// Dates : 05.10.1988 · 05/10/1988 · 1988-10-05 · numéro de série Excel · objet Date
function toDate(v) {
  if (v == null || v === "") return null;
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
  const s = clean(v);
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return ok(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
  if (m) { let y = +m[3]; if (y < 100) y += (y > 30 ? 1900 : 2000); return ok(y, +m[2], +m[1]); }
  if (/^\d{4,5}(\.\d+)?$/.test(s)) { const d = new Date(Date.UTC(1899, 11, 30) + Math.round(parseFloat(s)) * 86400000); return d.toISOString().slice(0, 10); }
  return null;
  function ok(y, mo, d) { if (y < 1900 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null; return y + "-" + ("0" + mo).slice(-2) + "-" + ("0" + d).slice(-2); }
}

// Téléphone → +<indicatif><numéro>, chiffres seulement. Indicatif par défaut : 41 (Suisse) ou celui fourni.
function toPhone(num, area, defCC) {
  let d = clean(num).replace(/[^\d+]/g, "");
  if (!d.replace(/\D/g, "")) return null;
  let cc = clean(area).replace(/\D/g, "");
  if (d.startsWith("+")) { return "+" + d.slice(1).replace(/\D/g, ""); }
  if (d.startsWith("00")) { return "+" + d.slice(2).replace(/\D/g, ""); }
  d = d.replace(/\D/g, "");
  if (!cc) cc = defCC || "41";
  d = d.replace(/^0+/, "");
  if (d.startsWith(cc) && d.length > cc.length + 8) d = d.slice(cc.length);
  if (d.length < 6) return null;
  return "+" + cc + d;
}
function phoneKey(p) { const d = String(p || "").replace(/\D/g, ""); return d.length >= 9 ? d.slice(-9) : d; }

function yes(v) {
  if (v === true || v === 1) return true;
  const s = nkey(v);
  return s === "1" || s === "true" || s === "oui" || s === "yes" || s === "y" || s === "x" || s === "vrai" || s === "si";
}

function lev(a, b) {
  if (a === b) return 0; if (!a.length) return b.length; if (!b.length) return a.length;
  let prev = []; for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) { const cur = [i]; for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[b.length];
}
// Deux noms « proches » = même personne probable (fautes de frappe, prénom seul vs prénom + nom)
function similarNames(a, b) {
  const fa = nkey(a).split(" ").filter(Boolean), fb = nkey(b).split(" ").filter(Boolean);
  if (!fa.length || !fb.length) return false;
  const x = fa[0].replace(/^(mr|mme|mrs|ms|m)$/, ""), y = fb[0].replace(/^(mr|mme|mrs|ms|m)$/, "");
  const p = x || fa[1] || "", q = y || fb[1] || "";
  if (!p || !q) return false;
  if (p === q) return true;
  const L = Math.max(p.length, q.length);
  return lev(p, q) <= (L >= 6 ? 2 : 1);
}

function normalizeRows(rows, opts) {
  opts = opts || {};
  const today = opts.today || new Date().toISOString().slice(0, 10);
  const out = []; let noContact = 0, noName = 0, badEmail = 0;
  (rows || []).forEach(function (r) {
    r = r || {};
    const name = clean(r.fullname) || clean(clean(r.prename) + " " + clean(r.name));
    let email = clean(r.email).toLowerCase();
    if (email && !EMAIL_RX.test(email)) { badEmail++; email = ""; }
    const phone = toPhone(r.phone, r.areaCode, opts.defaultCountry);
    if (!name) { noName++; return; }
    if (!email && !phone) { noContact++; return; }
    const fv = toDate(r.first_visit), lv0 = toDate(r.last_visit);
    const fvPast = fv && fv <= today ? fv : null;
    const lv = lv0 && lv0 <= today ? lv0 : fvPast; // une « dernière visite » future = RDV à venir, pas une visite
    const lp = parseInt(clean(r.loyalty_points).replace(/\D/g, ""), 10);
    const g = nkey(r.gender);
    out.push({
      name: name.slice(0, 120), phone: phone, email: email || null,
      lang: (/^(fr|en|it|de|es|pt)/.exec(nkey(r.lang)) || [null])[0],
      gender: g === "f" || g === "femme" || g === "female" ? "F" : (g === "m" || g === "h" || g === "homme" || g === "male" ? "M" : (g ? "O" : null)),
      birthday: toDate(r.birthday),
      marketing_email: yes(r.marketing_email), marketing_sms: yes(r.marketing_sms),
      loyalty_points: isNaN(lp) ? null : lp, first_visit: fvPast, last_visit: lv
    });
  });
  return { rows: out, stats: { noContact: noContact, noName: noName, badEmail: badEmail } };
}

// Fusion : même email (toujours) ; même téléphone seulement si les prénoms sont proches.
function mergeClients(list) {
  const par = list.map(function (_, i) { return i; });
  function f(i) { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; }
  const byEmail = {}, byPhone = {};
  list.forEach(function (c, i) {
    if (c.email) { if (byEmail[c.email] != null) par[f(i)] = f(byEmail[c.email]); else byEmail[c.email] = i; }
  });
  list.forEach(function (c, i) {
    const k = phoneKey(c.phone); if (!k) return;
    const cands = byPhone[k] || (byPhone[k] = []);
    let hit = null;
    for (let j = 0; j < cands.length; j++) { if (similarNames(list[cands[j]].name, c.name)) { hit = cands[j]; break; } }
    if (hit != null) par[f(i)] = f(hit); else cands.push(i);
  });
  const groups = {};
  list.forEach(function (c, i) { const r = f(i); (groups[r] = groups[r] || []).push(c); });
  const out = [], fusions = [];
  Object.keys(groups).forEach(function (k) {
    const g = groups[k].slice().sort(function (a, b) { return String(b.last_visit || "").localeCompare(String(a.last_visit || "")) || (b.name.length - a.name.length); });
    const m = Object.assign({}, g[0]);
    g.slice(1).forEach(function (c) { absorb(m, c); });
    if (g.length > 1) fusions.push(g.map(function (c) { return c.name; }));
    out.push(m);
  });
  // Un même téléphone gardé par 2 personnes différentes : autorisé (pas d'index unique sur le téléphone)
  return { clients: out, fusions: fusions };
}
function absorb(m, c) {
  ["phone", "email", "lang", "gender", "birthday"].forEach(function (k) { if (!m[k] && c[k]) m[k] = c[k]; });
  if (c.first_visit && (!m.first_visit || c.first_visit < m.first_visit)) m.first_visit = c.first_visit;
  if (c.last_visit && (!m.last_visit || c.last_visit > m.last_visit)) m.last_visit = c.last_visit;
  if (nkey(c.name).split(" ").length > nkey(m.name).split(" ").length && similarNames(c.name, m.name)) m.name = c.name; // garder le nom le plus complet
  m.marketing_email = !!(m.marketing_email || c.marketing_email);
  m.marketing_sms = !!(m.marketing_sms || c.marketing_sms);
  if (c.loyalty_points != null) m.loyalty_points = Math.max(m.loyalty_points || 0, c.loyalty_points);
  return m;
}

function prepare(rows, opts) {
  const n = normalizeRows(rows, opts);
  const m = mergeClients(n.rows);
  const cl = m.clients;
  return {
    clients: cl, fusions: m.fusions,
    stats: Object.assign({}, n.stats, {
      sourceRows: (rows || []).length, kept: n.rows.length, mergedGroups: m.fusions.length, absorbed: n.rows.length - cl.length, final: cl.length,
      withEmail: cl.filter(function (c) { return c.email; }).length, withPhone: cl.filter(function (c) { return c.phone; }).length,
      emailSubscribers: cl.filter(function (c) { return c.email && c.marketing_email; }).length
    })
  };
}

module.exports = { prepare: prepare, normalizeRows: normalizeRows, mergeClients: mergeClients, absorb: absorb, similarNames: similarNames, toPhone: toPhone, toDate: toDate, phoneKey: phoneKey, nkey: nkey };
