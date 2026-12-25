// Fiche d'installation (manifest) propre à chaque restaurant : nom, couleurs et icône du restaurant.
// Utilisée par Android/Chrome quand le client installe sa carte sur l'écran d'accueil.
// (iPhone/iPad utilisent l'icône indiquée directement dans la page.)
import { createClient } from "npm:@supabase/supabase-js@2";

const SITE = Deno.env.get("SITE_URL") ?? "https://romaincastronovo-creator.github.io/fidelite-restaurant";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const couleur = (c: unknown, d: string) => (/^#[0-9a-fA-F]{6}$/.test(String(c ?? "")) ? String(c) : d);

Deno.serve(async (req) => {
  const entetes = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=300" };
  const params = new URL(req.url).searchParams;
  const slug = (params.get("r") ?? "").toLowerCase();
  const patron = params.get("m") === "patron"; // espace patron seul (ancien lien)
  const pro = params.get("m") === "pro"; // appli du patron complète (pro.html)
  let r: Record<string, string> | null = null;
  if (/^[a-z0-9-]{3,40}$/.test(slug)) {
    const { data } = await db.rpc("restaurant_public", { p_slug: slug });
    r = (data && data[0]) || null;
  }
  const debut = pro ? `${SITE}/pro.html${r ? `?r=${encodeURIComponent(r.slug)}` : ""}`
    : patron ? `${SITE}/patron.html` : r ? `${SITE}/carte.html?r=${encodeURIComponent(r.slug)}` : `${SITE}/carte.html`;
  const generique = patron || pro ? "patron" : "carte";
  const icones = r && r.icone_url
    ? [
      { src: r.icone_petite_url || r.icone_url, sizes: "192x192", type: "image/png" },
      { src: r.icone_url, sizes: "512x512", type: "image/png" },
    ]
    : [
      { src: `${SITE}/icones/${generique}-192.png`, sizes: "192x192", type: "image/png" },
      { src: `${SITE}/icones/${generique}-512.png`, sizes: "512x512", type: "image/png" },
    ];
  const manifest = {
    id: patron && r ? `${SITE}/patron.html?r=${encodeURIComponent(r.slug)}` : debut,
    name: pro ? (r ? `${r.nom} Pro` : "Espace pro") : patron ? (r ? `${r.nom} — Patron` : "Espace patron") : r ? `${r.nom} — Ma carte` : "Ma carte de fidélité",
    short_name: pro ? (r ? `${String(r.nom).slice(0, 8)} Pro` : "Pro") : patron ? (r ? `${String(r.nom).slice(0, 9)} Pro` : "Patron") : r ? String(r.nom).slice(0, 12) : "Ma carte",
    start_url: debut,
    scope: `${SITE}/`,
    display: "standalone",
    background_color: couleur(r?.couleur_secondaire, "#f5f0e6"),
    theme_color: couleur(r?.couleur_principale, "#c0392b"),
    lang: "fr",
    icons: icones,
  };
  return new Response(JSON.stringify(manifest), { headers: entetes });
});
