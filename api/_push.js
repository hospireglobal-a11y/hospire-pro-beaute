// .HOSPIRE PRO — Web Push (notifications sur le téléphone de la propriétaire), sans dépendance.
// Clés VAPID dérivées de façon déterministe d'un secret serveur (VAPID_SECRET, sinon SUPABASE_SERVICE_KEY) :
// aucune variable d'environnement supplémentaire n'est nécessaire, la clé privée ne quitte jamais le serveur.
// Chiffrement : RFC 8291 (aes128gcm) + en-tête VAPID RFC 8292 (JWT ES256).
const crypto = require("crypto");

function b64u(buf) { return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function unb64u(s) { s = String(s || "").replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Buffer.from(s, "base64"); }
function hmac(k, d) { return crypto.createHmac("sha256", k).update(d).digest(); }

let _keys = null;
function vapidKeys() {
  if (_keys) return _keys;
  const seed = (process.env.VAPID_SECRET || process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!seed) return null;
  const d = hmac(seed, "hospire-vapid-v1");
  const ecdh = crypto.createECDH("prime256v1"); ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const key = crypto.createPrivateKey({ key: { kty: "EC", crv: "P-256", d: b64u(d), x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33, 65)) }, format: "jwk" });
  _keys = { pub: pub, pubB64: b64u(pub), key: key };
  return _keys;
}

function vapidHeader(endpoint, keys) {
  const aud = new URL(endpoint).origin;
  const h = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const p = b64u(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:reservations@hospireclub.com" }));
  const sig = crypto.sign("sha256", Buffer.from(h + "." + p), { key: keys.key, dsaEncoding: "ieee-p1363" });
  return "vapid t=" + h + "." + p + "." + b64u(sig) + ", k=" + keys.pubB64;
}

function encrypt(sub, payload) {
  const uaPub = unb64u(sub.p256dh), auth = unb64u(sub.auth);
  const as = crypto.createECDH("prime256v1"); as.generateKeys();
  const asPub = as.getPublicKey();
  const shared = as.computeSecret(uaPub);
  const prkKey = hmac(auth, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPub, asPub, Buffer.from([1])])).slice(0, 32);
  const salt = crypto.randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).slice(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).slice(0, 12);
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}

async function pushOne(sub, data, keys) {
  const body = encrypt(sub, JSON.stringify(data));
  const ctrl = new AbortController(); const to = setTimeout(function () { ctrl.abort(); }, 6000);
  try {
    const r = await fetch(sub.endpoint, {
      method: "POST", signal: ctrl.signal,
      headers: { TTL: "86400", Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", Authorization: vapidHeader(sub.endpoint, keys) },
      body: body
    });
    return r.status;
  } catch (e) { return 0; } finally { clearTimeout(to); }
}

// Envoie une notification à tous les appareils abonnés de la marque. Ne jette jamais d'erreur.
async function sendPush(SBURL, KEY, blogId, data) {
  try {
    const keys = vapidKeys(); if (!keys) return 0;
    const H = { apikey: KEY, Authorization: "Bearer " + KEY, "Content-Type": "application/json" };
    const r = await fetch(SBURL + "/rest/v1/push_subs?blog_id=eq." + encodeURIComponent(blogId) + "&select=id,endpoint,p256dh,auth", { headers: H });
    if (!r.ok) return 0;
    const subs = await r.json();
    if (!Array.isArray(subs) || !subs.length) return 0;
    let ok = 0;
    await Promise.all(subs.map(async function (s) {
      const st = await pushOne(s, data, keys);
      if (st >= 200 && st < 300) ok++;
      else if (st === 404 || st === 410) { try { await fetch(SBURL + "/rest/v1/push_subs?id=eq." + encodeURIComponent(s.id), { method: "DELETE", headers: H }); } catch (e) {} }
    }));
    return ok;
  } catch (e) { return 0; }
}

module.exports = { vapidKeys: vapidKeys, sendPush: sendPush, encrypt: encrypt, vapidHeader: vapidHeader, b64u: b64u, unb64u: unb64u };
