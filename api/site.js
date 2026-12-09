// .HOSPIRE PRO — Contenu du site (public, lecture seule)
// La web del cliente lee de aquí su carte / horaires / infos y los pinta.
// GET /api/site?b=BLOGID  ->  { carte:[{section,name,price}], hours:[{d,h}], info:{phone,resa,address} }
// Variables: SUPABASE_URL, SUPABASE_SERVICE_KEY

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS");
  res.setHeader("Cache-Control", "public, max-age=60, s-maxage=60");
  if (req.method === "OPTIONS") return res.status(200).end();

  const URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!URL || !KEY) return res.status(500).json({ error: "Config manquante" });

  const blogId = String((req.query && (req.query.b || req.query.blogId)) || "").trim();
  if (!blogId) return res.status(400).json({ error: "b (blogId) requis" });

  try {
    const r = await fetch(URL + "/rest/v1/site_content?blog_id=eq." + encodeURIComponent(blogId) + "&select=data", {
      headers: { apikey: KEY, Authorization: "Bearer " + KEY }
    });
    const j = await r.json();
    const data = (j && j[0] && j[0].data) || {};
    // Nettoyage à la sortie : trim + espaces internes réduits (corrige les données déjà sauvegardées, sans toucher la BD)
    const clean = function (s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); };
    const carte = (Array.isArray(data.carte) ? data.carte : []).map(function (d) {
      d = d || {};
      const o = { menu: clean(d.menu), section: clean(d.section), name: clean(d.name), price: clean(d.price), desc: clean(d.desc), dur: clean(d.dur) };
      // Beauté (additif) : badges et visibilité en ligne — absents = comportement d'avant
      if (d.pop) o.pop = true;
      if (d.nouveau) o.nouveau = true;
      if (d.off) o.off = true;
      // Règles de réservation (beauté, optionnelles) : praticiennes autorisées, salle, places, 2 praticiennes, sans praticienne
      if (Array.isArray(d.staff) && d.staff.length) o.staff = d.staff.map(function (x) { return clean(x); }).filter(Boolean);
      if (d.room) { o.room = clean(d.room); o.seats = Math.max(1, parseInt(d.seats, 10) || 1); }
      if (parseInt(d.nstaff, 10) > 1) o.nstaff = 2;
      if (d.noStaff) o.noStaff = true;
      // Paiement en ligne (beauté) : règle par soin + ancien prix barré (offre)
      if (d.pay) o.pay = clean(d.pay);
      if (d.promo) o.promo = clean(d.promo);
      return o;
    });
    const hours = (Array.isArray(data.hours) ? data.hours : []).map(function (d) {
      d = d || {};
      return { d: clean(d.d), h: clean(d.h) };
    });
    const info0 = data.info || {};
    const info = {};
    Object.keys(info0).forEach(function (k) { info[k] = clean(info0[k]); });
    const catIcons = {};
    if (data.catIcons && typeof data.catIcons === "object") Object.keys(data.catIcons).forEach(function (k) { const v = clean(data.catIcons[k]); if (/^[a-z]{2,12}$/.test(v)) catIcons[clean(k)] = v; });
    const theme = {};
    if (data.theme && typeof data.theme === "object") Object.keys(data.theme).forEach(function (k) { const v = clean(data.theme[k]); if (/^[a-z]{2,8}$/i.test(k) && /^#[0-9a-f]{3,8}$/i.test(v)) theme[k] = v; });
    return res.status(200).json({ carte: carte, hours: hours, info: info, name: clean(data.name), catIcons: catIcons, theme: theme });
  } catch (e) {
    return res.status(502).json({ error: String(e) });
  }
};
