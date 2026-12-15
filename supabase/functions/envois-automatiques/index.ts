// Envois automatiques, lancés toutes les heures par la base (pg_cron) ou tout de suite
// quand un patron programme une campagne "maintenant".
//  1) campagnes programmées arrivées à échéance (plat à la une, nouveauté…)
//  2) anniversaires du jour (à partir de 9h, heure de Bruxelles)
//  3) clients inactifs depuis X jours (réglable par restaurant, envois entre 10h et 19h)
//  4) clients à X tampons de la récompense (« plus que 2 tampons », entre 10h et 19h)
// Les mails reprennent le plat préféré du client quand il l'a indiqué.
// Seuls les clients ayant accepté les mails sont concernés. Chaque mail contient un lien de désinscription.
// Protégée par le même secret partagé (Vault) que notifier-parrain.
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const RESEND_FROM = Deno.env.get("RESEND_FROM") ?? "Programme fidélité <onboarding@resend.dev>";
const SITE = Deno.env.get("SITE_URL") ?? "https://romaincastronovo-creator.github.io/fidelite-restaurant";
const BUDGET_PAR_PASSAGE = 90; // reste sous les limites du plan gratuit Resend

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

type Resto = {
  id: string; nom: string; slug: string; couleur_principale: string; couleur_secondaire: string;
  tampons_requis: number; recompense: string; cadeau_anniversaire: string; jours_inactivite: number;
  offre_retour: string | null;
};
type Dest = {
  envoi_id: number; dest_prenom: string; dest_email: string; dest_tampons: number;
  dest_carte_token: string; dest_desinscription_token: string; dest_plat: string | null;
};

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const couleur = (c: unknown, d: string) => (/^#[0-9a-fA-F]{6}$/.test(String(c ?? "")) ? String(c) : d);
const s = (n: number) => (n > 1 ? "s" : "");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function egal(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function gabarit(r: Resto, d: Dest, titre: string, corpsHtml: string, imageUrl?: string | null) {
  const c1 = couleur(r.couleur_principale, "#c0392b");
  const c2 = couleur(r.couleur_secondaire, "#f5f0e6");
  const lienCarte = `${SITE}/carte.html?r=${encodeURIComponent(r.slug)}#t=${encodeURIComponent(d.dest_carte_token)}`;
  const lienDesinscription = `${SITE}/desinscription.html#t=${encodeURIComponent(d.dest_desinscription_token)}`;
  const reste = Math.max(0, r.tampons_requis - d.dest_tampons);
  const etatCarte = reste === 0
    ? `🎉 Votre carte est pleine : ${esc(r.recompense)} vous attend !`
    : `Votre carte : ${Math.min(d.dest_tampons, r.tampons_requis)}/${r.tampons_requis} — plus que ${reste} tampon${s(reste)} avant ${esc(r.recompense)}.`;
  const img = imageUrl && imageUrl.startsWith(`${SUPABASE_URL}/storage/v1/object/public/campagnes/`)
    ? `<tr><td style="padding-top:16px"><img src="${esc(imageUrl)}" alt="" width="424" style="width:100%;max-width:424px;height:auto;border-radius:12px;display:block"></td></tr>`
    : "";
  return {
    html: `<!DOCTYPE html><html lang="fr"><body style="margin:0;background:${c2};font-family:Arial,Helvetica,sans-serif;color:#1d1d1d">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${c2};padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:28px">
<tr><td style="font-size:14px;color:${c1};font-weight:bold;text-transform:uppercase;letter-spacing:1px">${esc(r.nom)}</td></tr>
<tr><td style="padding-top:12px;font-size:22px;font-weight:bold">${titre}</td></tr>
${img}
<tr><td style="padding-top:14px;font-size:16px;line-height:1.55">${corpsHtml}</td></tr>
<tr><td style="padding-top:16px;font-size:14px;color:#555">${etatCarte}</td></tr>
<tr><td style="padding-top:20px"><a href="${lienCarte}" style="display:inline-block;background:${c1};color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 22px;border-radius:10px">Voir ma carte</a></td></tr>
<tr><td style="padding-top:24px;font-size:12px;color:#888;line-height:1.5">Vous recevez ce mail car vous avez accepté les offres de ${esc(r.nom)}.
<a href="${lienDesinscription}" style="color:#888">Se désinscrire</a></td></tr>
</table></td></tr></table></body></html>`,
    desinscription: lienDesinscription,
  };
}

async function envoyer(dest: Dest, sujet: string, html: string, desinscription: string) {
  if (!RESEND_API_KEY) return "erreur : RESEND_API_KEY manquante";
  for (let essai = 0; essai < 2; essai++) {
    const rep = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: RESEND_FROM, to: [dest.dest_email], subject: sujet.replace(/[\r\n]+/g, " ").slice(0, 150), html,
        headers: { "List-Unsubscribe": `<${desinscription}>` },
      }),
    });
    if (rep.ok) return "envoyé";
    if (rep.status === 429 && essai === 0) { await pause(1500); continue; }
    return `erreur Resend ${rep.status} : ${(await rep.text().catch(() => "")).slice(0, 200)}`;
  }
  return "erreur : trop de tentatives";
}

async function noter(envoiId: number, statut: string) {
  await db.from("envois_mails").update({ statut: statut.slice(0, 300) }).eq("id", envoiId);
}

const restos = new Map<string, Resto>();
async function resto(id: string): Promise<Resto | null> {
  if (restos.has(id)) return restos.get(id)!;
  const { data } = await db.from("restaurants")
    .select("id, nom, slug, couleur_principale, couleur_secondaire, tampons_requis, recompense, cadeau_anniversaire, jours_inactivite, offre_retour")
    .eq("id", id).single();
  if (data) restos.set(id, data as Resto);
  return (data as Resto) ?? null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Méthode non autorisée", { status: 405 });
  const { data: secret } = await db.rpc("notif_secret");
  if (!secret || !egal(req.headers.get("x-notif-secret") ?? "", String(secret))) {
    return new Response("Interdit", { status: 403 });
  }

  let budget = BUDGET_PAR_PASSAGE;
  const bilan = { campagnes: 0, anniversaires: 0, inactifs: 0, proches: 0, erreurs: 0 };
  const traiter = async (dest: Dest, r: Resto, sujet: string, titre: string, corps: string, img?: string | null) => {
    const g = gabarit(r, dest, titre, corps, img);
    const statut = await envoyer(dest, sujet, g.html, g.desinscription);
    await noter(dest.envoi_id, statut);
    if (statut !== "envoyé") bilan.erreurs++;
    budget--;
    await pause(550); // Resend gratuit : 2 envois / seconde
    return statut === "envoyé";
  };

  try {
    // 1) Campagnes
    const { data: campagnes } = await db.rpc("campagnes_a_traiter");
    for (const k of campagnes ?? []) {
      const r = await resto(k.restaurant_id);
      if (!r) continue;
      while (budget > 0) {
        const { data: lot, error } = await db.rpc("reserver_destinataires_campagne", { p_campagne: k.id, p_limite: Math.min(budget, 50) });
        if (error) throw error;
        if (!lot || !lot.length) { await db.rpc("terminer_campagne", { p_id: k.id }); break; }
        for (const d of lot as Dest[]) {
          const corps = `Bonjour ${esc(d.dest_prenom)},<br><br>` + esc(k.message).replace(/\r?\n/g, "<br>");
          if (await traiter(d, r, `${k.titre} — ${r.nom}`, esc(k.titre), corps, k.image_url)) bilan.campagnes++;
        }
      }
    }

    // 2) Anniversaires
    if (budget > 0) {
      const { data: lot, error } = await db.rpc("reserver_anniversaires", { p_limite: budget });
      if (error) throw error;
      for (const d of (lot ?? []) as (Dest & { resto_id: string })[]) {
        const r = await resto(d.resto_id);
        if (!r) { await noter(d.envoi_id, "erreur : restaurant introuvable"); continue; }
        const corps = `Toute l'équipe de ${esc(r.nom)} vous souhaite un très joyeux anniversaire ! 🎉<br><br>` +
          `Pour fêter ça, on vous offre : <strong>${esc(r.cadeau_anniversaire)}</strong>.<br>` +
          `Présentez ce mail ou votre carte lors de votre prochaine visite (valable 30 jours).` +
          (d.dest_plat ? `<br><br>Et pourquoi ne pas fêter ça avec votre préféré : <strong>${esc(d.dest_plat)}</strong> ?` : "");
        if (await traiter(d, r, `Joyeux anniversaire ${d.dest_prenom} 🎂 Un cadeau vous attend`, `Joyeux anniversaire ${esc(d.dest_prenom)} ! 🎂`, corps)) bilan.anniversaires++;
      }
    }

    // 3) Clients inactifs
    if (budget > 0) {
      const { data: lot, error } = await db.rpc("reserver_inactifs", { p_limite: budget });
      if (error) throw error;
      for (const d of (lot ?? []) as (Dest & { resto_id: string })[]) {
        const r = await resto(d.resto_id);
        if (!r) { await noter(d.envoi_id, "erreur : restaurant introuvable"); continue; }
        const corps = `Ça fait un moment qu'on ne vous a pas vu chez ${esc(r.nom)}… et vous nous manquez !` +
          (d.dest_plat ? ` Une petite envie de <strong>${esc(d.dest_plat)}</strong> ?` : "") +
          (r.offre_retour ? `<br><br>Pour fêter votre retour, on vous offre : <strong>${esc(r.offre_retour)}</strong>. Montrez ce mail en caisse (valable 15 jours).` : "") +
          `<br><br>Votre carte de fidélité vous attend : chaque visite vous rapproche de <strong>${esc(r.recompense)}</strong>.`;
        if (await traiter(d, r, `${d.dest_prenom}, vous nous manquez chez ${r.nom} !`, `Vous nous manquez, ${esc(d.dest_prenom)} !`, corps)) bilan.inactifs++;
      }
    }

    // 4) Plus que X tampons avant la récompense
    if (budget > 0) {
      const { data: lot, error } = await db.rpc("reserver_proches", { p_limite: budget });
      if (error) throw error;
      for (const d of (lot ?? []) as (Dest & { resto_id: string })[]) {
        const r = await resto(d.resto_id);
        if (!r) { await noter(d.envoi_id, "erreur : restaurant introuvable"); continue; }
        const reste = Math.max(1, r.tampons_requis - d.dest_tampons);
        const corps = `Votre carte affiche <strong>${d.dest_tampons}/${r.tampons_requis}</strong>. ` +
          `Encore ${reste} tampon${s(reste)} et <strong>${esc(r.recompense)}</strong> est pour vous !` +
          (d.dest_plat ? `<br><br>Une petite envie de <strong>${esc(d.dest_plat)}</strong> cette semaine ?` : "") +
          `<br><br>On vous attend chez ${esc(r.nom)}.`;
        if (await traiter(d, r, `${d.dest_prenom}, plus que ${reste} tampon${s(reste)} avant ${r.recompense} !`, `Vous y êtes presque, ${esc(d.dest_prenom)} !`, corps)) bilan.proches++;
      }
    }
  } catch (e) {
    console.error("envois-automatiques", e);
    return new Response(JSON.stringify({ ...bilan, erreur: String((e as Error)?.message ?? e) }), { status: 500 });
  }
  return new Response(JSON.stringify(bilan), { status: 200, headers: { "Content-Type": "application/json" } });
});
