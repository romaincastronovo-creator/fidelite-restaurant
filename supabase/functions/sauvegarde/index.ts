// Sauvegarde hebdomadaire gratuite de toutes les données du programme de fidélité.
// Appelée chaque dimanche par la base (tâche planifiée « sauvegarde-hebdo »), protégée par le secret partagé (Vault).
// 1) copie toutes les tables dans un fichier JSON du coffre privé « sauvegardes » (les 8 dernières sont gardées) ;
// 2) envoie ce fichier en pièce jointe par mail à l'administrateur (copie hors de Supabase).
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const RESEND_FROM = Deno.env.get("RESEND_FROM") ?? "Programme fidélité <onboarding@resend.dev>";
const DESTINATAIRE = Deno.env.get("SAUVEGARDE_EMAIL") ?? "romain.castronovo@gmail.com";
const A_GARDER = 8;
const TABLES = ["restaurants", "clients", "mouvements", "campagnes", "envois_mails", "modeles_mails", "membres", "demandes_lien", "admins"];

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
function egal(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function toutLire(table: string) {
  const lignes: unknown[] = [];
  for (let debut = 0; ; debut += 1000) {
    const { data, error } = await db.from(table).select("*").range(debut, debut + 999);
    if (error) throw new Error(`${table} : ${error.message}`);
    lignes.push(...(data ?? []));
    if (!data || data.length < 1000) return lignes;
  }
}
function base64(octets: Uint8Array) {
  let s = "";
  for (let i = 0; i < octets.length; i += 0x8000) s += String.fromCharCode(...octets.subarray(i, i + 0x8000));
  return btoa(s);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Méthode non autorisée", { status: 405 });
  const { data: secret } = await db.rpc("notif_secret");
  if (!secret || !egal(req.headers.get("x-notif-secret") ?? "", String(secret))) return new Response("Interdit", { status: 403 });

  const maintenant = new Date();
  const jour = maintenant.toISOString().slice(0, 10);
  const contenu: Record<string, unknown> = { cree_le: maintenant.toISOString(), tables: {} };
  const comptes: Record<string, number> = {};
  try {
    for (const t of TABLES) {
      const lignes = await toutLire(t);
      (contenu.tables as Record<string, unknown>)[t] = lignes;
      comptes[t] = lignes.length;
    }
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, erreur: String(e) }), { status: 500 });
  }
  const octets = new TextEncoder().encode(JSON.stringify(contenu));
  const nom = `sauvegarde-${jour}.json`;

  // 1) coffre privé
  const { error: errUp } = await db.storage.from("sauvegardes").upload(nom, octets, { contentType: "application/json", upsert: true });
  let supprimees = 0;
  if (!errUp) {
    const { data: liste } = await db.storage.from("sauvegardes").list("", { limit: 1000, sortBy: { column: "name", order: "desc" } });
    const anciennes = (liste ?? []).filter((f) => f.name.startsWith("sauvegarde-")).slice(A_GARDER).map((f) => f.name);
    if (anciennes.length) { await db.storage.from("sauvegardes").remove(anciennes); supprimees = anciennes.length; }
  }

  // 2) copie par mail
  let mail = "non envoyé (clé Resend absente)";
  if (RESEND_API_KEY) {
    const resume = TABLES.map((t) => `<li>${t} : ${comptes[t]}</li>`).join("");
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [DESTINATAIRE],
        subject: `Sauvegarde du programme de fidélité — ${jour}`,
        html: `<p>Voici la sauvegarde hebdomadaire de toutes les données (fichier joint).</p><ul>${resume}</ul>` +
          `<p>Une copie est aussi gardée dans Supabase (Storage → sauvegardes, ${A_GARDER} dernières semaines).</p>` +
          `<p>Ce fichier contient des données personnelles de clients : gardez-le en lieu sûr et ne le transférez pas.</p>`,
        attachments: [{ filename: nom, content: base64(octets) }],
      }),
    });
    mail = r.ok ? "envoyé" : `erreur ${r.status}`;
  }

  return new Response(JSON.stringify({ ok: !errUp, fichier: nom, taille: octets.length, comptes, coffre: errUp ? errUp.message : "ok", anciennes_supprimees: supprimees, mail }), {
    headers: { "Content-Type": "application/json" },
  });
});
