// Gestion des comptes (patrons et serveurs). Tourne côté serveur parce que créer un compte
// demande la clé secrète « service », qui ne doit jamais être dans une page web.
// Qui peut faire quoi :
//  - administrateur (table admins) : créer un restaurant et relier son patron ; pour le reste (équipe, mots de passe),
//    il lui faut l'accord du patron (code d'accès), sauf si le restaurant n'a pas encore de patron
//  - patron d'un restaurant        : gérer les serveurs de SON restaurant (créer, retirer, changer leur mot de passe)
//  - « envoyer_appli » : envoie au patron un mail avec son appli et un lien pour choisir son mot de passe
import { createClient } from "npm:@supabase/supabase-js@2";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const RESEND_FROM = Deno.env.get("RESEND_FROM") ?? "Programme fidélité <onboarding@resend.dev>";
const SITE = Deno.env.get("SITE_URL") ?? "https://romaincastronovo-creator.github.io/fidelite-restaurant";
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const rep = (corps: unknown, status = 200) =>
  new Response(JSON.stringify(corps), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const erreur = (message: string, status = 400) => rep({ message }, status);
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return erreur("Méthode non autorisée", 405);

  // 1) Qui appelle ?
  const jeton = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: qui, error: errQui } = await db.auth.getUser(jeton);
  if (errQui || !qui?.user) return erreur("Non connecté", 401);
  const moi = qui.user.id;
  const { data: adm } = await db.from("admins").select("user_id").eq("user_id", moi).maybeSingle();
  const estAdmin = !!adm;

  let c: Record<string, string>;
  try { c = await req.json(); } catch { return erreur("Requête invalide"); }
  const action = String(c.action ?? "");
  const restoId = String(c.restaurant_id ?? "");
  if (!UUID.test(restoId)) return erreur("Restaurant invalide");

  const { data: resto } = await db.from("restaurants").select("id, nom, slug, owner_id, acces_admin_jusqua, couleur_principale").eq("id", restoId).maybeSingle();
  if (!resto) return erreur("Restaurant introuvable", 404);
  const estPatron = resto.owner_id === moi;
  if (!estAdmin && !estPatron) return erreur("Accès refusé", 403);
  // Accord du patron : restaurant sans patron, admin = patron, ou code d'accès en cours
  const accord = estPatron || (estAdmin && (!resto.owner_id || (resto.acces_admin_jusqua && new Date(resto.acces_admin_jusqua) > new Date())));
  const SANS_ACCORD = "Il faut l'accord du patron : demandez-lui un code d'accès (dans son onglet Resto).";
  if (["equipe", "creer_serveur", "retirer_serveur", "mot_de_passe"].includes(action) && !accord) return erreur(SANS_ACCORD, 403);

  const mdpValide = (m: unknown) => typeof m === "string" && m.length >= 10 && m.length <= 72;
  const creerCompte = async (email: string, mdp: string) => {
    const { data, error } = await db.auth.admin.createUser({ email, password: mdp, email_confirm: true });
    if (error) throw new Error(error.message.includes("already") ? "Un compte existe déjà avec cet email" : error.message);
    return data.user!.id;
  };

  try {
    switch (action) {
      // Liste des serveurs du restaurant
      case "equipe": {
        const { data, error } = await db.rpc("equipe_restaurant", { p_resto: restoId });
        if (error) throw error;
        return rep({ equipe: data });
      }

      // Admin : créer (ou relier) le compte du patron
      case "creer_patron": {
        if (!estAdmin) return erreur("Réservé à l'administrateur", 403);
        if (resto.owner_id && resto.owner_id !== moi && !accord) return erreur("Ce restaurant a déjà un patron. " + SANS_ACCORD, 403);
        const email = String(c.email ?? "").trim().toLowerCase();
        if (!EMAIL.test(email)) return erreur("Email invalide");
        let uid = (await db.rpc("uid_par_email", { p_email: email })).data as string | null;
        let cree = false;
        // un compte administrateur ne peut jamais devenir patron (sinon l'accord du patron n'aurait plus de sens)
        if (uid && (await db.from("admins").select("user_id").eq("user_id", uid).maybeSingle()).data) return erreur("Ce compte est administrateur : utilisez un autre email pour le patron.");
        if (uid && uid === resto.owner_id) return erreur("C'est déjà le patron de ce restaurant.");
        if (!uid) {
          if (!mdpValide(c.mot_de_passe)) return erreur("Mot de passe : 10 caractères minimum");
          uid = await creerCompte(email, c.mot_de_passe);
          cree = true;
        }
        const { error } = await db.from("restaurants").update({ owner_id: uid }).eq("id", restoId);
        if (error) throw error;
        return rep({ ok: true, compte_cree: cree, message: cree ? "Compte patron créé et relié" : "Compte existant relié au restaurant (mot de passe inchangé)" });
      }

      // Patron ou admin : ajouter un serveur (toujours un NOUVEAU compte)
      case "creer_serveur": {
        const email = String(c.email ?? "").trim().toLowerCase();
        if (!EMAIL.test(email)) return erreur("Email invalide");
        if (!mdpValide(c.mot_de_passe)) return erreur("Mot de passe : 10 caractères minimum");
        if ((await db.rpc("uid_par_email", { p_email: email })).data) return erreur("Un compte existe déjà avec cet email : utilisez une autre adresse");
        const uid = await creerCompte(email, c.mot_de_passe);
        const { error } = await db.from("membres").insert({ restaurant_id: restoId, user_id: uid, role: "serveur" });
        if (error) { await db.auth.admin.deleteUser(uid); throw error; }
        return rep({ ok: true, message: "Compte serveur créé" });
      }

      // Patron ou admin : retirer un serveur (son compte est supprimé)
      case "retirer_serveur": {
        const uid = String(c.user_id ?? "");
        if (!UUID.test(uid)) return erreur("Compte invalide");
        const { data: lien } = await db.from("membres").select("user_id").eq("restaurant_id", restoId).eq("user_id", uid).maybeSingle();
        if (!lien) return erreur("Ce compte ne fait pas partie de l'équipe", 404);
        await db.from("membres").delete().eq("restaurant_id", restoId).eq("user_id", uid);
        const [{ count: autres }, { data: proprio }, { data: estAdm }] = await Promise.all([
          db.from("membres").select("user_id", { count: "exact", head: true }).eq("user_id", uid),
          db.from("restaurants").select("id").eq("owner_id", uid).limit(1),
          db.from("admins").select("user_id").eq("user_id", uid).maybeSingle(),
        ]);
        if (!autres && !(proprio && proprio.length) && !estAdm) await db.auth.admin.deleteUser(uid);
        return rep({ ok: true, message: "Serveur retiré" });
      }

      // Changer un mot de passe : admin (patron ou serveur), patron (ses serveurs uniquement)
      case "mot_de_passe": {
        const uid = c.cible === "patron" ? String(resto.owner_id ?? "") : String(c.user_id ?? "");
        if (!UUID.test(uid)) return erreur("Compte invalide");
        if (!mdpValide(c.mot_de_passe)) return erreur("Mot de passe : 10 caractères minimum");
        const { data: membre } = await db.from("membres").select("user_id").eq("restaurant_id", restoId).eq("user_id", uid).maybeSingle();
        const cibleEstPatron = resto.owner_id === uid;
        if (!(membre || (cibleEstPatron && estAdmin))) return erreur("Accès refusé", 403);
        const { error } = await db.auth.admin.updateUserById(uid, { password: c.mot_de_passe });
        if (error) throw error;
        return rep({ ok: true, message: "Mot de passe changé" });
      }

      // Admin ou patron : envoyer au patron le mail « votre appli » (lien pour choisir son mot de passe + installation)
      case "envoyer_appli": {
        if (!resto.owner_id) return erreur("Ce restaurant n'a pas encore de compte patron : créez-le d'abord.");
        const { data: u } = await db.auth.admin.getUserById(resto.owner_id);
        const email = u?.user?.email;
        if (!email) return erreur("Email du patron introuvable");
        if (!RESEND_API_KEY) return erreur("Envoi de mails non configuré");
        const { data: lien, error: errLien } = await db.auth.admin.generateLink({ type: "recovery", email, options: { redirectTo: `${SITE}/patron.html` } });
        // (après avoir choisi son mot de passe, le patron ouvre son appli pro.html avec le bouton 2)
        if (errLien) throw errLien;
        const c1 = /^#[0-9a-fA-F]{6}$/.test(resto.couleur_principale ?? "") ? resto.couleur_principale : "#c0392b";
        const bouton = (href: string, texte: string) =>
          `<p style="margin:18px 0"><a href="${esc(href)}" style="background:${c1};color:#fff;padding:13px 20px;border-radius:10px;text-decoration:none;font-weight:bold;display:inline-block">${esc(texte)}</a></p>`;
        const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1d1d1d">
          <h2 style="color:${c1}">Votre appli fidélité « ${esc(resto.nom)} » est prête</h2>
          <p>Bonjour,</p><p>Voici votre espace patron : scanner les cartes, ajouter des tampons, voir vos clients, régler vos mails et votre restaurant.</p>
          <p><b>1. Choisissez votre mot de passe</b> (lien valable 1 heure) :</p>
          ${bouton(lien.properties.action_link, "Choisir mon mot de passe")}
          <p style="font-size:13px;color:#666">Lien expiré ? Ouvrez <a href="${SITE}/patron.html">votre espace patron</a>, puis « Mot de passe oublié ». Votre identifiant : <b>${esc(email)}</b></p>
          <p><b>2. Installez votre appli</b> (gratuit, sans App Store) :</p>
          ${bouton(`${SITE}/pro.html?r=${encodeURIComponent(resto.slug)}`, "Ouvrir mon appli")}
          <p style="font-size:13px;color:#666">iPhone / iPad : dans Safari, Partager → « Sur l'écran d'accueil ». Android : menu ⋮ → « Installer l'application ».</p>
          <p style="font-size:12px;color:#888">Mail envoyé à la demande de votre prestataire du programme de fidélité. Ne transférez pas ce mail : le premier lien donne accès à votre compte.</p></div>`;
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: RESEND_FROM, to: [email], subject: `Votre appli fidélité ${resto.nom}`, html }),
        });
        if (!r.ok) {
          const t = await r.text();
          return erreur(/own email address|testing emails|verify a domain/i.test(t)
            ? `Mail non parti : en mode test, le service d'envoi n'accepte que votre propre adresse. Utilisez « Partager » (WhatsApp, SMS, Mail) en attendant un nom de domaine.`
            : `Mail non parti (erreur ${r.status})`, 502);
        }
        return rep({ ok: true, message: `Mail envoyé à ${email}` });
      }

      default:
        return erreur("Action inconnue");
    }
  } catch (e) {
    return erreur(e instanceof Error ? e.message : String(e), 500);
  }
});
