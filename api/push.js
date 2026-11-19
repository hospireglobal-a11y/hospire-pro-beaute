// .HOSPIRE PRO — Abonnement aux notifications push (téléphone / ordinateur de la propriétaire)
// GET  ?action=key                         → clé publique VAPID
// POST {action:'subscribe', token, blogId, sub}   → enregistre l'appareil (token = session Supabase du propriétaire)
// POST {action:'unsubscribe', token, blogId, endpoint}
// POST {action:'test', token, blogId}      → notification de test
const P = require("./_push.js");

function json(res, code, obj) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  res.status(code).json(obj);
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") return json(res, 200, {});
  const URL_ = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!URL_ || !KEY) return json(res, 500, { error: "Config Supabase manquante" });
  const keys = P.vapidKeys();
  if (!keys) return json(res, 500, { error: "Push non configuré" });

  if (req.method === "GET") return json(res, 200, { key: keys.pubB64 });
  if (req.method !== "POST") return json(res, 405, { error: "Méthode non autorisée" });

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

  const H = { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" };

  if (b.action === "subscribe") {
    const s = b.sub || {}; const k = s.keys || {};
    const endpoint = String(s.endpoint || "");
    if (!/^https:\/\//.test(endpoint) || !k.p256dh || !k.auth) return json(res, 400, { error: "Abonnement invalide" });
    const row = { blog_id: blogId, endpoint: endpoint, p256dh: String(k.p256dh), auth: String(k.auth), ua: String(req.headers["user-agent"] || "").slice(0, 200) };
    let r = await fetch(URL_ + "/rest/v1/push_subs?on_conflict=endpoint", { method: "POST", headers: Object.assign({ Prefer: "resolution=merge-duplicates,return=minimal" }, H), body: JSON.stringify(row) });
    if (!r.ok) { delete row.ua; r = await fetch(URL_ + "/rest/v1/push_subs?on_conflict=endpoint", { method: "POST", headers: Object.assign({ Prefer: "resolution=merge-duplicates,return=minimal" }, H), body: JSON.stringify(row) }); }
    if (!r.ok) { const t = await r.text(); return json(res, 500, { error: "Enregistrement impossible", detail: t.slice(0, 200) }); }
    return json(res, 200, { ok: true });
  }
  if (b.action === "unsubscribe") {
    const endpoint = String(b.endpoint || "");
    if (endpoint) await fetch(URL_ + "/rest/v1/push_subs?blog_id=eq." + encodeURIComponent(blogId) + "&endpoint=eq." + encodeURIComponent(endpoint), { method: "DELETE", headers: H });
    return json(res, 200, { ok: true });
  }
  if (b.action === "test") {
    const n = await P.sendPush(URL_, KEY, blogId, { title: "🔔 Notifications activées", body: "Tu seras prévenue ici à chaque annulation ou modification de rendez-vous.", url: "/" });
    return json(res, 200, { ok: true, sent: n });
  }
  return json(res, 400, { error: "Action inconnue" });
};
