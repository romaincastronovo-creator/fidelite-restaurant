// Envoie un mail au parrain :
//  - "inscription" : un ami s'est inscrit avec son code
//  - "parrainage"  : son tampon bonus est arrivé (1re visite du filleul)
// Appelée uniquement par la base (déclencheur), protégée par un secret partagé stocké dans Vault.
// La fonction ne reçoit qu'un id de mouvement : l'appelant ne choisit ni le destinataire ni le contenu.
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const RESEND_FROM = Deno.env.get("RESEND_FROM") ?? "Programme fidélité <onboarding@resend.dev>";
const CARTE_URL = Deno.env.get("CARTE_URL") ??
  "https://romaincastronovo-creator.github.io/fidelite-restaurant/carte.html";

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)
  );
}
const couleur = (c: unknown, d: string) => (/^#[0-9a-fA-F]{6}$/.test(String(c ?? "")) ? String(c) : d);

function egal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function gabarit(o: {
  c1: string; c2: string; resto: string; titre: string; texte: string; lien: string; bouton: string;
}) {
  return `<!DOCTYPE html><html lang="fr"><body style="margin:0;background:${o.c2};font-family:Arial,Helvetica,sans-serif;color:#1d1d1d">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${o.c2};padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:28px">
<tr><td style="font-size:14px;color:${o.c1};font-weight:bold;text-transform:uppercase;letter-spacing:1px">${o.resto}</td></tr>
<tr><td style="padding-top:12px;font-size:22px;font-weight:bold">${o.titre}</td></tr>
<tr><td style="padding-top:12px;font-size:16px;line-height:1.5">${o.texte}</td></tr>
<tr><td style="padding-top:22px"><a href="${o.lien}" style="display:inline-block;background:${o.c1};color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 22px;border-radius:10px">${o.bouton}</a></td></tr>
<tr><td style="padding-top:22px;font-size:12px;color:#888">Vous recevez ce mail car vous participez au programme de fidélité de ${o.resto}. Ce lien ouvre votre carte personnelle : ne le transférez pas.</td></tr>
</table></td></tr></table></body></html>`;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Méthode non autorisée", { status: 405 });

  // 1) Authentification par secret partagé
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

  // 2) On "réserve" le mouvement : un seul mail par événement, même si l'appel est rejoué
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
    // 3) Qui est le parrain, qui est le filleul ?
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
      db.from("clients").select("prenom, email, tampons, carte_token").eq("id", parrainId).single(),
      filleulId
        ? db.from("clients").select("prenom").eq("id", filleulId).single()
        : Promise.resolve({ data: null }),
      db.from("restaurants").select("nom, slug, couleur_principale, couleur_secondaire, tampons_requis, recompense, bonus_parrainage, actif")
        .eq("id", mv.restaurant_id).single(),
    ]);
    if (!p || !r || !r.actif) { await fin("ignoré : données manquantes"); return new Response("Ignoré", { status: 200 }); }

    const resto = esc(r.nom);
    const filleul = esc(f?.prenom ?? "Un ami");
    const lien = `${CARTE_URL}?r=${encodeURIComponent(r.slug)}#t=${encodeURIComponent(p.carte_token)}`;
    const c1 = couleur(r.couleur_principale, "#c0392b");
    const c2 = couleur(r.couleur_secondaire, "#f5f0e6");
    const bonus = r.bonus_parrainage;
    const s = (n: number) => (n > 1 ? "s" : "");

    let sujet: string, titre: string, texte: string;
    if (mv.type === "inscription") {
      sujet = `${f?.prenom ?? "Un ami"} a utilisé votre code de parrainage 🎉`;
      titre = `Merci ${esc(p.prenom)} !`;
      texte = `<strong>${filleul}</strong> vient de rejoindre le programme de fidélité de ${resto} avec votre code.` +
        (bonus > 0
          ? `<br><br>Dès sa première visite, vous recevrez <strong>${bonus} tampon${s(bonus)} bonus</strong> sur votre carte.`
          : "");
    } else {
      const reste = Math.max(0, r.tampons_requis - p.tampons);
      sujet = `Votre tampon bonus est arrivé chez ${r.nom} ✅`;
      titre = `+${mv.quantite} tampon${s(mv.quantite)} pour vous !`;
      texte = `<strong>${filleul}</strong> a fait sa première visite chez ${resto} : votre bonus de parrainage a été ajouté.` +
        `<br><br>Vous êtes à <strong>${Math.min(p.tampons, r.tampons_requis)}/${r.tampons_requis}</strong>. ` +
        (reste === 0
          ? `🎉 <strong>${esc(r.recompense)}</strong> vous attend à votre prochaine visite !`
          : `Plus que ${reste} tampon${s(reste)} avant : <strong>${esc(r.recompense)}</strong>.`);
    }

    if (!RESEND_API_KEY) { await fin("erreur : RESEND_API_KEY manquante"); return new Response("Config manquante", { status: 500 }); }

    // 4) Envoi via Resend
    const rep = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [p.email],
        subject: sujet,
        html: gabarit({ c1, c2, resto, titre, texte, lien, bouton: "Voir ma carte" }),
      }),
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
