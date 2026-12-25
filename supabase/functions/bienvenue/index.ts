// Mail de bienvenue envoyé à chaque nouveau client (inscription par QR, parrainage ou ajout par le patron) :
// le lien de son appli (sa carte) et comment l'installer sur son téléphone.
// Appelée uniquement par la base (déclencheur sur clients), protégée par le secret partagé (Vault).
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const RESEND_FROM = Deno.env.get("RESEND_FROM") ?? "Programme fidélité <onboarding@resend.dev>";
const SITE = Deno.env.get("SITE_URL") ?? "https://romaincastronovo-creator.github.io/fidelite-restaurant";

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const couleur = (c: unknown, d: string) => (/^#[0-9a-fA-F]{6}$/.test(String(c ?? "")) ? String(c) : d);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function egal(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Méthode non autorisée", { status: 405 });
  const { data: secret } = await db.rpc("notif_secret");
  if (!secret || !egal(req.headers.get("x-notif-secret") ?? "", String(secret))) return new Response("Interdit", { status: 403 });

  let id = "";
  try { id = String((await req.json()).client_id ?? ""); if (!UUID.test(id)) throw 0; }
  catch { return new Response("Requête invalide", { status: 400 }); }

  // Un seul envoi à la fois par client
  const { data: c } = await db.from("clients").update({ bienvenue_statut: "envoi" })
    .eq("id", id).is("bienvenue_statut", null)
    .select("id, prenom, email, carte_token, restaurant_id, tampons").maybeSingle();
  if (!c) return new Response("Déjà traité", { status: 200 });
  const fin = async (st: string) => {
    await db.from("clients").update({ bienvenue_statut: st.slice(0, 300), bienvenue_at: new Date().toISOString() }).eq("id", id);
    await db.from("envois_mails").insert({ restaurant_id: c.restaurant_id, client_id: id, type: "bienvenue", statut: st.slice(0, 300) });
  };

  try {
    const { data: r } = await db.from("restaurants")
      .select("nom, slug, couleur_principale, couleur_secondaire, actif, tampons_requis, recompense, logo_url").eq("id", c.restaurant_id).single();
    if (!r || !r.actif) { await fin("ignoré : restaurant désactivé"); return new Response("Ignoré", { status: 200 }); }
    if (!RESEND_API_KEY) { await fin("erreur : RESEND_API_KEY manquante"); return new Response("Config", { status: 500 }); }
    // Garde-fou anti-abus : au plus 40 mails de bienvenue par restaurant et par 24 h
    // (empêche quelqu'un d'inscrire des centaines d'adresses pour épuiser les envois gratuits)
    const depuis = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const { count } = await db.from("envois_mails").select("id", { count: "exact", head: true })
      .eq("restaurant_id", c.restaurant_id).eq("type", "bienvenue").eq("statut", "envoyé").gte("created_at", depuis);
    if ((count ?? 0) >= 40) { await fin("ignoré : limite de 40 mails de bienvenue par jour atteinte"); return new Response("Limite", { status: 200 }); }

    const c1 = couleur(r.couleur_principale, "#c0392b"), c2 = couleur(r.couleur_secondaire, "#f5f0e6");
    const lien = `${SITE}/carte.html?r=${encodeURIComponent(r.slug)}#t=${encodeURIComponent(c.carte_token)}`;
    const logo = r.logo_url && String(r.logo_url).startsWith(SUPABASE_URL + "/storage/v1/object/public/")
      ? `<tr><td style="padding-bottom:12px"><img src="${esc(r.logo_url)}" alt="" width="64" style="border-radius:12px"></td></tr>` : "";
    const etape = (n: number, t: string) =>
      `<tr><td style="padding:6px 0;font-size:15px;line-height:1.5"><span style="display:inline-block;width:24px;height:24px;border-radius:12px;background:${c1};color:#fff;text-align:center;font-weight:bold;font-size:13px;line-height:24px;margin-right:8px">${n}</span>${t}</td></tr>`;
    const html = `<!DOCTYPE html><html lang="fr"><body style="margin:0;background:${c2};font-family:Arial,Helvetica,sans-serif;color:#1d1d1d">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${c2};padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:28px">
${logo}
<tr><td style="font-size:14px;color:${c1};font-weight:bold;text-transform:uppercase;letter-spacing:1px">${esc(r.nom)}</td></tr>
<tr><td style="padding-top:10px;font-size:22px;font-weight:bold">Bienvenue ${esc(c.prenom)} !</td></tr>
<tr><td style="padding-top:10px;font-size:16px;line-height:1.55">Votre carte de fidélité est prête : <b>${esc(r.tampons_requis)} tampons = ${esc(r.recompense)}</b>.</td></tr>
<tr><td style="padding:22px 0 8px"><a href="${lien}" style="display:inline-block;background:${c1};color:#ffffff;text-decoration:none;font-weight:bold;padding:15px 24px;border-radius:12px;font-size:16px">Ouvrir mon appli</a></td></tr>
<tr><td style="padding-top:14px;font-size:15px;font-weight:bold">L'installer sur votre téléphone</td></tr>
${etape(1, "Touchez <b>Ouvrir mon appli</b>")}
${etape(2, "iPhone : bouton <b>Partager</b> ⬆︎ puis <b>« Sur l'écran d'accueil »</b>")}
${etape(3, "Android : menu <b>⋮</b> puis <b>« Installer l'application »</b>")}
<tr><td style="padding-top:12px;font-size:15px;line-height:1.5">À chaque visite, montrez le QR code de votre appli à la caisse.</td></tr>
<tr><td style="padding-top:24px;font-size:12px;color:#888;line-height:1.5">Ce lien est personnel : ne le transférez pas. Vous ne vous êtes pas inscrit ? Ignorez ce mail.</td></tr>
</table></td></tr></table></body></html>`;

    const rep = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: RESEND_FROM, to: [c.email], subject: `Bienvenue chez ${r.nom} : votre carte de fidélité`.slice(0, 150), html }),
    });
    if (!rep.ok) { await fin(`erreur Resend ${rep.status} : ${(await rep.text().catch(() => "")).slice(0, 200)}`); return new Response("Erreur", { status: 502 }); }
    await fin("envoyé");
    return new Response("OK", { status: 200 });
  } catch (e) {
    await fin("erreur : " + (e instanceof Error ? e.message : String(e)));
    return new Response("Erreur", { status: 500 });
  }
});
