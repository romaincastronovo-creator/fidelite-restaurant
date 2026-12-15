// Gestion des comptes (patrons et serveurs). Tourne côté serveur parce que créer un compte
// demande la clé secrète « service », qui ne doit jamais être dans une page web.
// Qui peut faire quoi :
//  - administrateur (table admins) : tout
//  - patron d'un restaurant        : gérer les serveurs de SON restaurant (créer, retirer, changer leur mot de passe)
import { createClient } from "npm:@supabase/supabase-js@2";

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

  const { data: resto } = await db.from("restaurants").select("id, nom, owner_id").eq("id", restoId).maybeSingle();
  if (!resto) return erreur("Restaurant introuvable", 404);
  const estPatron = resto.owner_id === moi;
  if (!estAdmin && !estPatron) return erreur("Accès refusé", 403);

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
        const email = String(c.email ?? "").trim().toLowerCase();
        if (!EMAIL.test(email)) return erreur("Email invalide");
        let uid = (await db.rpc("uid_par_email", { p_email: email })).data as string | null;
        let cree = false;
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

      default:
        return erreur("Action inconnue");
    }
  } catch (e) {
    return erreur(e instanceof Error ? e.message : String(e), 500);
  }
});
