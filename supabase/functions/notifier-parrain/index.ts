// Envoie un mail au parrain :
//  - "inscription" : un ami s'est inscrit avec son code         (modèle parrainage_inscription)
//  - "parrainage"  : son bonus est arrivé (1re visite du filleul) (modèle parrainage_bonus)
// Textes : modèles du patron (sinon textes d'origine), variables {prenom}, {filleul}, {bonus}…
// Appelée uniquement par la base (déclencheur), protégée par un secret partagé stocké dans Vault.
// La fonction ne reçoit qu'un id de mouvement : l'appelant ne choisit ni le destinataire ni le contenu.
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const RESEND_FROM = Deno.env.get("RESEND_FROM") ?? "Programme fidélité <onboarding@resend.dev>";
const SITE = Deno.env.get("SITE_URL") ?? "https://romaincastronovo-creator.github.io/fidelite-restaurant";

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const esc = (x: unknown) =>
  String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const couleur = (c: unknown, d: string) => (/^#[0-9a-fA-F]{6}$/.test(String(c ?? "")) ? String(c) : d);
const s = (n: number) => (n > 1 ? "s" : "");
const nb = (n: number, mot: string) => (n > 0 ? `${n} ${mot}${s(n)}` : "");

function egal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

type Vars = Record<string, string>;
function remplir(txt: string, v: Vars, retirerLignes: boolean) {
  const out: string[] = [];
  for (const l of txt.replace(/\r/g, "").split("\n")) {
    let vide = false;
    const r = l.replace(/\{(\w+)\}/g, (m, k) => { if (!(k in v)) return m; if (!v[k]) vide = true; return v[k]; });
    if (vide && retirerLignes) continue;
    out.push(retirerLignes ? r : r.replace(/ {2,}/g, " "));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Méthode non autorisée", { status: 405 });

  const recu = req.headers.get("x-notif-secret") ?? "";
  const { data: secret, error: errSecret } = await db.rpc("notif_secret");
  if (errSecret || !secret || !egal(recu, String(secret))) return new Response("Interdit", { status: 403 });

  let mouvementId: number;
  try {
    mouvementId = Number((await req.json()).mouvement_id);
    if (!Number.isInteger(mouvementId) || mouvementId <= 0) throw 0;
  } catch {
    return new Response("Requête invalide", { status: 400 });
  }

  // Un seul mail par événement, même si l'appel est rejoué
  const { data: mv } = await db.from("mouvements")
    .update({ mail_statut: "envoi" })
    .eq("id", mouvementId).is("mail_statut", null)
    .select("id, type, client_id, filleul_id, restaurant_id, quantite")
    .maybeSingle();
  if (!mv) return new Response("Déjà traité", { status: 200 });

  const fin = async (statut: string, envoye = false) => {
    await db.from("mouvements").update({
      mail_statut: statut.slice(0, 300),
      mail_envoye_at: envoye ? new Date().toISOString() : null,
    }).eq("id", mv.id);
  };

  try {
    let parrainId: string | null, filleulId: string | null;
    if (mv.type === "inscription") {
      const { data: f } = await db.from("clients").select("id, parrain_id").eq("id", mv.client_id).single();
      filleulId = f?.id ?? null;
      parrainId = f?.parrain_id ?? null;
    } else if (mv.type === "parrainage") {
      parrainId = mv.client_id;
      filleulId = mv.filleul_id;
    } else {
      await fin("ignoré : type " + mv.type);
      return new Response("Ignoré", { status: 200 });
    }
    if (!parrainId) { await fin("ignoré : pas de parrain"); return new Response("Ignoré", { status: 200 }); }

    const [{ data: p }, { data: f }, { data: r }] = await Promise.all([
      db.from("clients").select("prenom, email, tampons, carte_token, plat_prefere").eq("id", parrainId).single(),
      filleulId
        ? db.from("clients").select("prenom").eq("id", filleulId).single()
        : Promise.resolve({ data: null }),
      db.from("restaurants").select("id, nom, slug, couleur_principale, couleur_secondaire, tampons_requis, recompense, bonus_parrainage, actif, mails_parrainage_actifs")
        .eq("id", mv.restaurant_id).single(),
    ]);
    if (!p || !r || !r.actif) { await fin("ignoré : données manquantes"); return new Response("Ignoré", { status: 200 }); }
    if (!r.mails_parrainage_actifs) { await fin("ignoré : mails de parrainage désactivés par le restaurant"); return new Response("Ignoré", { status: 200 }); }

    const type = mv.type === "inscription" ? "parrainage_inscription" : "parrainage_bonus";
    const { data: modeles, error: errM } = await db.rpc("modeles_restaurant", { p_resto: r.id });
    if (errM) throw errM;
    const m = (modeles as { type: string; sujet: string; titre: string; corps: string; bouton: string; image_url: string | null }[])
      .find((x) => x.type === type);
    if (!m) throw new Error("modèle introuvable");

    const bonus = mv.type === "inscription" ? r.bonus_parrainage : mv.quantite;
    const reste = Math.max(0, r.tampons_requis - p.tampons);
    const v: Vars = {
      prenom: p.prenom, filleul: f?.prenom ?? "Un ami", plat: p.plat_prefere ?? "", restaurant: r.nom,
      recompense: r.recompense, tampons: String(Math.min(p.tampons, r.tampons_requis)), tampons_requis: String(r.tampons_requis),
      reste: nb(reste, "tampon"), bonus: bonus > 0 ? `${bonus} tampon${s(bonus)} bonus` : "",
    };

    const c1 = couleur(r.couleur_principale, "#c0392b");
    const c2 = couleur(r.couleur_secondaire, "#f5f0e6");
    const lien = `${SITE}/carte.html?r=${encodeURIComponent(r.slug)}#t=${encodeURIComponent(p.carte_token)}`;
    const img = m.image_url && m.image_url.startsWith(`${SUPABASE_URL}/storage/v1/object/public/campagnes/`)
      ? `<tr><td style="padding-top:16px"><img src="${esc(m.image_url)}" alt="" width="424" style="width:100%;max-width:424px;height:auto;border-radius:12px;display:block"></td></tr>`
      : "";
    const etat = reste === 0
      ? `🎉 Votre carte est pleine : ${esc(r.recompense)} vous attend !`
      : `Votre carte : ${Math.min(p.tampons, r.tampons_requis)}/${r.tampons_requis} — plus que ${reste} tampon${s(reste)} avant ${esc(r.recompense)}.`;
    const html = `<!DOCTYPE html><html lang="fr"><body style="margin:0;background:${c2};font-family:Arial,Helvetica,sans-serif;color:#1d1d1d">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${c2};padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:28px">
<tr><td style="font-size:14px;color:${c1};font-weight:bold;text-transform:uppercase;letter-spacing:1px">${esc(r.nom)}</td></tr>
<tr><td style="padding-top:12px;font-size:22px;font-weight:bold">${esc(remplir(m.titre, v, false))}</td></tr>
${img}
<tr><td style="padding-top:14px;font-size:16px;line-height:1.55">${esc(remplir(m.corps, v, true)).replace(/\n/g, "<br>")}</td></tr>
<tr><td style="padding-top:16px;font-size:14px;color:#555">${etat}</td></tr>
<tr><td style="padding-top:20px"><a href="${lien}" style="display:inline-block;background:${c1};color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 22px;border-radius:10px">${esc(m.bouton)}</a></td></tr>
<tr><td style="padding-top:22px;font-size:12px;color:#888">Vous recevez ce mail car vous participez au programme de fidélité de ${esc(r.nom)}. Ce lien ouvre votre carte personnelle : ne le transférez pas.</td></tr>
</table></td></tr></table></body></html>`;

    if (!RESEND_API_KEY) { await fin("erreur : RESEND_API_KEY manquante"); return new Response("Config manquante", { status: 500 }); }

    const rep = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: RESEND_FROM, to: [p.email], subject: remplir(m.sujet, v, false).replace(/[\r\n]+/g, " ").slice(0, 150), html }),
    });
    if (!rep.ok) {
      const detail = await rep.text().catch(() => "");
      await fin(`erreur Resend ${rep.status} : ${detail}`);
      return new Response("Erreur d'envoi", { status: 502 });
    }
    await fin("envoyé", true);
    return new Response("OK", { status: 200 });
  } catch (e) {
    await fin("erreur : " + (e instanceof Error ? e.message : String(e)));
    return new Response("Erreur", { status: 500 });
  }
});
