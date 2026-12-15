// Envoie au client le lien de sa carte de fidélité (carte perdue / nouveau téléphone).
// Appelée uniquement par la base (déclencheur sur demandes_lien), protégée par le secret partagé (Vault).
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

  let id: number;
  try { id = Number((await req.json()).demande_id); if (!Number.isInteger(id) || id <= 0) throw 0; }
  catch { return new Response("Requête invalide", { status: 400 }); }

  // Un seul envoi par demande
  const { data: dem } = await db.from("demandes_lien").update({ mail_statut: "envoi" })
    .eq("id", id).is("mail_statut", null).select("id, client_id, restaurant_id").maybeSingle();
  if (!dem) return new Response("Déjà traité", { status: 200 });
  const fin = (st: string) => db.from("demandes_lien").update({ mail_statut: st.slice(0, 300) }).eq("id", id);

  try {
    const [{ data: c }, { data: r }] = await Promise.all([
      db.from("clients").select("prenom, email, carte_token").eq("id", dem.client_id).single(),
      db.from("restaurants").select("nom, slug, couleur_principale, couleur_secondaire, actif").eq("id", dem.restaurant_id).single(),
    ]);
    if (!c || !r || !r.actif) { await fin("ignoré : données manquantes"); return new Response("Ignoré", { status: 200 }); }
    if (!RESEND_API_KEY) { await fin("erreur : RESEND_API_KEY manquante"); return new Response("Config", { status: 500 }); }

    const c1 = couleur(r.couleur_principale, "#c0392b"), c2 = couleur(r.couleur_secondaire, "#f5f0e6");
    const lien = `${SITE}/carte.html?r=${encodeURIComponent(r.slug)}#t=${encodeURIComponent(c.carte_token)}`;
    const html = `<!DOCTYPE html><html lang="fr"><body style="margin:0;background:${c2};font-family:Arial,Helvetica,sans-serif;color:#1d1d1d">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${c2};padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:28px">
<tr><td style="font-size:14px;color:${c1};font-weight:bold;text-transform:uppercase;letter-spacing:1px">${esc(r.nom)}</td></tr>
<tr><td style="padding-top:12px;font-size:22px;font-weight:bold">Votre carte de fidélité</td></tr>
<tr><td style="padding-top:12px;font-size:16px;line-height:1.55">Bonjour ${esc(c.prenom)},<br><br>Voici le lien pour retrouver votre carte et vos tampons sur ce téléphone. Ouvrez-le, puis ajoutez la page à votre écran d'accueil.</td></tr>
<tr><td style="padding-top:20px"><a href="${lien}" style="display:inline-block;background:${c1};color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 22px;border-radius:10px">Ouvrir ma carte</a></td></tr>
<tr><td style="padding-top:24px;font-size:12px;color:#888;line-height:1.5">Ce lien est personnel : ne le transférez pas. Vous n'avez rien demandé ? Ignorez simplement ce mail.</td></tr>
</table></td></tr></table></body></html>`;

    const rep = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: RESEND_FROM, to: [c.email], subject: `Votre carte de fidélité ${r.nom}`.slice(0, 150), html }),
    });
    if (!rep.ok) { await fin(`erreur Resend ${rep.status} : ${(await rep.text().catch(() => "")).slice(0, 200)}`); return new Response("Erreur", { status: 502 }); }
    await fin("envoyé");
    return new Response("OK", { status: 200 });
  } catch (e) {
    await fin("erreur : " + (e instanceof Error ? e.message : String(e)));
    return new Response("Erreur", { status: 500 });
  }
});
