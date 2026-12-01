// .HOSPIRE PRO — « Importer mes clientes » (Excel/CSV déjà lu dans le navigateur, colonnes mappées)
// POST { token, blogId, op: "preview" | "import", rows: [...], defaultCountry? }
//   preview → statistiques sans rien écrire ; import → fusion avec la base existante (table clients) puis écriture.
// Sécurité : token = session Supabase du propriétaire de CETTE marque (ou admin). La clé service ne quitte jamais le serveur.
const C = require("./_clients.js");

function json(res, code, obj) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  res.status(code).json(obj);
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") return json(res, 200, {});
  if (req.method !== "POST") return json(res, 405, { error: "POST requis" });
  const URL_ = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!URL_ || !KEY) return json(res, 500, { error: "Config Supabase manquante" });
  let b = req.body; if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = {}; } } b = b || {};
  const blogId = String(b.blogId || "").trim();
  if (!blogId) return json(res, 400, { error: "blogId requis" });
  if (!b.token) return json(res, 401, { error: "Session requise" });
  try {
    const ur = await fetch(URL_ + "/auth/v1/user", { headers: { apikey: KEY, Authorization: "Bearer " + b.token } });
    const u = await ur.json().catch(function () { return {}; });
    if (!ur.ok) return json(res, 401, { error: "Session invalide" });
    const meta = (u && u.user_metadata) || {};
    if (meta.admin !== true && String(meta.blogId || "") !== blogId) return json(res, 403, { error: "Accès refusé pour cette marque" });
  } catch (e) { return json(res, 401, { error: "Auth invalide" }); }

  const rows = Array.isArray(b.rows) ? b.rows.slice(0, 20000) : [];
  if (!rows.length) return json(res, 400, { error: "Fichier vide" });
  const prep = C.prepare(rows, { defaultCountry: String(b.defaultCountry || "41").replace(/\D/g, "") || "41" });

  const H = { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" };
  // Base existante de la marque (pagination 1000)
  let existing = [];
  try {
    for (let off = 0; off < 50000; off += 1000) {
      const r = await fetch(URL_ + "/rest/v1/clients?blog_id=eq." + encodeURIComponent(blogId) + "&select=*&order=created_at.asc&limit=1000&offset=" + off, { headers: H });
      if (!r.ok) { const t = await r.text(); return json(res, 500, { error: "Table clients indisponible", detail: t.slice(0, 160) }); }
      const part = await r.json(); existing = existing.concat(part); if (part.length < 1000) break;
    }
  } catch (e) { return json(res, 502, { error: "Lecture de la base impossible" }); }

  // Rapprochement avec l'existant : email, sinon téléphone + prénom proche
  const byEmail = {}, byPhone = {};
  existing.forEach(function (x) { if (x.email) byEmail[String(x.email).toLowerCase()] = x; const k = C.phoneKey(x.phone); if (k) (byPhone[k] = byPhone[k] || []).push(x); });
  const toInsert = [], toUpdate = [];
  prep.clients.forEach(function (c) {
    let hit = c.email ? byEmail[c.email] : null;
    if (!hit && c.phone) { const l = byPhone[C.phoneKey(c.phone)] || []; hit = l.filter(function (x) { return C.similarNames(x.name, c.name); })[0] || null; }
    if (hit) { const m = C.absorb(Object.assign({}, hit), c); toUpdate.push(m); }
    else toInsert.push(Object.assign({ blog_id: blogId, source: String(b.source || "import").slice(0, 30) }, c));
  });
  const stats = Object.assign({}, prep.stats, { existing: existing.length, newClients: toInsert.length, updated: toUpdate.length });
  if (b.op !== "import") return json(res, 200, { ok: true, preview: true, stats: stats, fusions: prep.fusions.slice(0, 50) });

  // Écriture par lots
  let written = 0, failed = 0;
  async function post(batch, merge) {
    const r = await fetch(URL_ + "/rest/v1/clients" + (merge ? "?on_conflict=id" : ""), { method: "POST", headers: Object.assign({ Prefer: (merge ? "resolution=merge-duplicates," : "") + "return=minimal" }, H), body: JSON.stringify(batch) });
    if (r.ok) written += batch.length; else { failed += batch.length; try { stats.lastError = (await r.text()).slice(0, 200); } catch (e) {} }
  }
  const cols = ["blog_id", "name", "phone", "email", "lang", "gender", "birthday", "marketing_email", "marketing_sms", "loyalty_points", "first_visit", "last_visit", "source"];
  const pick = function (o, extra) { const x = {}; cols.concat(extra || []).forEach(function (k) { x[k] = o[k] === undefined ? null : o[k]; }); return x; };
  for (let i = 0; i < toInsert.length; i += 500) await post(toInsert.slice(i, i + 500).map(function (o) { return pick(o); }), false);
  for (let i = 0; i < toUpdate.length; i += 500) await post(toUpdate.slice(i, i + 500).map(function (o) { const x = pick(o, ["id"]); x.updated_at = new Date().toISOString(); return x; }), true);
  stats.written = written; stats.failed = failed;
  return json(res, failed && !written ? 500 : 200, { ok: !failed, stats: stats, fusions: prep.fusions.slice(0, 50) });
};
