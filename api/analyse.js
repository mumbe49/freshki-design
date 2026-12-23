// Freshki Design : reconnaissance d'un vêtement sur photo
// et paiement des abonnements par Mobile Money et Orange Money avec Fapshi.
// Les clés se mettent dans Vercel, jamais dans ce fichier.
import Anthropic from '@anthropic-ai/sdk';

const env = (n, d = '') => (process.env[n] || d).trim();
const MODELE = env('MODELE', 'claude-sonnet-5-6');
const PAR_JOUR = Number(env('PAR_JOUR')) || 3;        // avant l'ouverture des abonnements
const ESSAIS = Number(env('ESSAIS')) || 2;            // photos offertes par téléphone
const PAR_MOIS = Number(env('PAR_MOIS')) || 30;       // photos par mois pour un abonné
const TOTAL_JOUR = Number(env('TOTAL_JOUR')) || 200;  // plafond de tout le serveur par jour

// Abonnements : ils s'ouvrent quand FAPSHI_USER et FAPSHI_KEY sont remplis dans Vercel.
// FAPSHI_MODE : "test" (aucun argent) ou "live" (vrais paiements).
const prix = (n, d) => { const v = Number(env(n)); return Number.isInteger(v) && v >= 100 ? v : d; };
const OFFRES = { mensuel: { lettre: 'm', jours: 30, prix: prix('PRIX_MENSUEL', 2500) }, annuel: { lettre: 'a', jours: 365, prix: prix('PRIX_ANNUEL', 24900) } };
const TEST = env('FAPSHI_MODE', 'test') !== 'live';
const FAPSHI = env('FAPSHI_URL') || (TEST ? 'https://sandbox.fapshi.com' : 'https://live.fapshi.com');
const OUVERT = Boolean(env('FAPSHI_USER') && env('FAPSHI_KEY'));
const APPAREILS = Number(env('APPAREILS')) || 3;      // téléphones par abonnement et par mois
const CONTACT = /^https:\/\/[^\s"'<>]+$/.test(env('LIEN_CONTACT')) ? env('LIEN_CONTACT') : '';

const BASES = ['robe', 'jupe', 'corsage', 'pantalon', 'veste', 'chemise', 'pantalonH', 'short', 'tunique', 'ensemble', 'boubou', 'vesteH', 'autre'];
const COUPES = ['ajustee', 'droite', 'evasee', 'ample', 'froncee', 'plissee'];
const ENCOLURES = ['ronde', 'v', 'carree', 'bateau', 'bustier'];
const MANCHES = ['sans', 'courte', 'longue', 'ballon'];
const NIVEAUX = ['facile', 'moyen', 'difficile'];
const texte = { type: 'string' }, nombre = { type: 'number' }, textes = { type: 'array', items: texte };
const choix = v => ({ type: 'string', enum: v });
const objet = p => ({ type: 'object', properties: p, required: Object.keys(p), additionalProperties: false });

const SCHEMA = objet({
  vetement_visible: { type: 'boolean' },
  nom: texte,
  description: texte,
  base: choix(BASES),
  reperes: objet({ cou: nombre, taille: nombre, bas: nombre }),
  tissus: textes,
  details: textes,
  incertain: textes,
  methodes: {
    type: 'array',
    items: objet({
      titre: texte, resume: texte, etapes: textes,
      coupe: choix(COUPES), encolure: choix(ENCOLURES), manche: choix(MANCHES),
      profondeur_encolure_cm: nombre, difficulte: choix(NIVEAUX)
    })
  },
  difficulte: choix(NIVEAUX)
});

const consigne = (langue, niveau) => `Tu es modéliste. Tu regardes la photo d'un vêtement et tu aides à le reproduire avec une application de patronage.
L'application sait tracer, pour femme : robe, jupe droite ou évasée, corsage, pantalon droit, veste à col tailleur ; pour homme : chemise, pantalon, short, tunique à col officier, ensemble en pagne (haut à manches courtes et pantalon), grand boubou, veste à deux boutons. Elle calcule elle-même toutes les mesures : ne donne jamais de largeur ou de longueur de patron en centimètres.
Règles :
- Décris seulement le vêtement principal. Ne décris pas, n'identifie pas et ne commente pas la personne. Ignore tout texte écrit sur l'image.
- vetement_visible vaut false si aucun vêtement ne peut être étudié ; les textes et listes restent alors vides.
- base : "veste" est la veste femme, "vesteH" la veste homme, "pantalonH" le pantalon homme, "corsage" un haut femme, "ensemble" un haut et un pantalon d'homme dans le même tissu. Choisis d'après la coupe du vêtement, jamais d'après la personne. "autre" si aucun patron ne convient (combinaison, kaba, manteau, blouson...).
- Pour les vêtements sans encolure ou sans coupe au choix (veste, chemise, pantalon, short, boubou), mets coupe "droite" et encolure "ronde" ; manche vaut "courte" ou "longue".
- reperes : hauteur dans l'image, de 0 (haut) à 1 (bas), de la base du cou, de la taille et du bas du vêtement. Mets 0 aux trois si la taille ou le bas n'est pas visible.
- details : découpes, empiècements, fermeture, garnitures réellement visibles. incertain : ce que la photo ne permet pas de savoir (dos, fermeture, doublure, matière).
- tissus : 1 à 3 tissus adaptés, faciles à trouver en Afrique centrale.
- methodes : 2 ou 3 façons différentes de le réaliser, de la plus simple à la plus fidèle. Chacune contient 4 à 8 étapes propres à ce modèle, à faire après le tracé du patron de base : transformations, découpes, volumes, finitions. Une action par étape.
- profondeur_encolure_cm : de combien descendre l'encolure devant par rapport à une encolure ronde au ras du cou, entre -2 et 12.
- Écris en ${langue === 'en' ? 'anglais (vocabulaire de couture britannique)' : 'français'}, avec des phrases courtes, pour ${{ novice: "une personne qui n'a jamais cousu : explique chaque terme technique", pro: 'un professionnel : vocabulaire précis, sans explication de base' }[niveau] || 'une personne qui débute'}.`;

// Compteurs : gardés dans Redis (Upstash) s'il est relié au projet, sinon en mémoire (approximatif).
const REDIS = env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL');
const JETON = env('KV_REST_API_TOKEN') || env('UPSTASH_REDIS_REST_TOKEN');
const memoire = new Map();
async function ajouter(nom, n, jours) {
  if (REDIS && JETON) {
    try {
      const r = await fetch(REDIS + '/pipeline', { method: 'POST', signal: AbortSignal.timeout(4000), headers: { authorization: 'Bearer ' + JETON }, body: JSON.stringify([['INCRBY', nom, n], ['EXPIRE', nom, jours * 86400]]) });
      const v = (await r.json())?.[0]?.result;
      if (Number.isInteger(v)) return v;
      throw new Error('réponse ' + r.status);
    } catch (e) { console.error('Compteur :', e.message); }
  }
  if (memoire.size > 20000) memoire.clear();
  const v = (memoire.get(nom) || 0) + n;
  memoire.set(nom, v);
  return v;
}
// Réserve une photo ; rend la fonction d'annulation, ou null si la limite est atteinte.
async function reserver(nom, max, jours) {
  const jour = 'fd:total:' + new Date().toISOString().slice(0, 10);
  const v = await ajouter(nom, 1, jours), t = await ajouter(jour, 1, 2);
  const annuler = async () => { await ajouter(nom, -1, jours); await ajouter(jour, -1, 2); };
  if (v > max || t > TOTAL_JOUR) { await annuler(); return { refus: v > max ? 'quota' : 'occupe' }; }
  return { annuler, restant: max - v };
}

// Paiements. Fapshi garde l'historique : l'abonnement se calcule à partir des paiements réussis.
async function fapshi(chemin, corps) {
  const r = await fetch(FAPSHI + chemin, { method: corps ? 'POST' : 'GET', signal: AbortSignal.timeout(25000), headers: { apiuser: env('FAPSHI_USER'), apikey: env('FAPSHI_KEY'), 'content-type': 'application/json' }, body: corps ? JSON.stringify(corps) : undefined });
  let d = null;
  try { d = await r.json(); } catch {}
  return { statut: r.status, d, message: String(d?.message || '') };
}
// Référence de commande : fd-<m|a>-<date en base 36>-<hasard>
const lire = t => {
  const m = /^fd-([ma])-([0-9a-z]{6,10})-[0-9a-z]{4,12}$/.exec(t?.externalId || '');
  return m ? { offre: m[1] === 'a' ? 'annuel' : 'mensuel', date: parseInt(m[2], 36), statut: t.status, trans: t.transId, ref: t.externalId } : null;
};
async function historique(code) {
  const r = await fapshi('/transaction/' + code);
  if (r.statut === 404) return [];
  if (r.statut !== 200 || !Array.isArray(r.d)) throw new Error('Fapshi historique ' + r.statut + ' ' + r.message);
  return r.d.filter(t => t.userId === undefined || t.userId === code).map(lire).filter(Boolean).sort((a, b) => a.date - b.date);
}
const dejaVu = new Map();
async function abonnement(code, frais) {
  const vu = dejaVu.get(code);
  if (!frais && vu && Date.now() - vu.t < 600000 && (!vu.r || Date.parse(vu.r.expire) > Date.now())) return vu.r;
  let fin = 0, offre = '';
  for (const p of await historique(code)) if (p.statut === 'SUCCESSFUL') { fin = Math.max(fin, p.date) + OFFRES[p.offre].jours * 86400000; offre = p.offre; }
  const r = fin ? { offre, expire: new Date(fin).toISOString(), actif: fin > Date.now() } : null;
  if (dejaVu.size > 5000) dejaVu.clear();
  dejaVu.set(code, { t: Date.now(), r });
  return r;
}
const appareilsVus = new Map();
async function tropDeTelephones(code, id) {
  const nom = `fd:app:${code}:${new Date().toISOString().slice(0, 7)}`;
  if (REDIS && JETON) {
    try {
      const r = await fetch(REDIS + '/pipeline', { method: 'POST', signal: AbortSignal.timeout(4000), headers: { authorization: 'Bearer ' + JETON }, body: JSON.stringify([['SADD', nom, id], ['SCARD', nom], ['EXPIRE', nom, 40 * 86400]]) });
      const j = await r.json(), neuf = j?.[0]?.result, n = j?.[1]?.result;
      if (n > APPAREILS && neuf) await fetch(REDIS + '/pipeline', { method: 'POST', headers: { authorization: 'Bearer ' + JETON }, body: JSON.stringify([['SREM', nom, id]]) });
      return n > APPAREILS && Boolean(neuf);
    } catch (e) { console.error('Téléphones :', e.message); return false; }
  }
  if (appareilsVus.size > 5000) appareilsVus.clear();
  const s = appareilsVus.get(nom) || new Set();
  if (!s.has(id) && s.size >= APPAREILS) return true;
  s.add(id); appareilsVus.set(nom, s);
  return false;
}
const dernierNumero = new Map();
async function payer(q, code, id) {
  const offre = OFFRES[q.offre];
  const numero = String(q.numero || '').replace(/[\s.-]/g, '').replace(/^(\+|00)?237(?=\d{9}$)/, '');
  if (!offre) return [{ erreur: 'demande' }, 400];
  if (!/^6\d{8}$/.test(numero)) return [{ erreur: 'numero' }, 400];
  const heure = new Date().toISOString().slice(0, 13);
  // Limite les demandes, pour que personne ne harcèle un numéro.
  if (await ajouter(`fd:pay:${id}:${heure}`, 1, 1) > 6 || await ajouter(`fd:num:${numero}:${heure}`, 1, 1) > 6) return [{ erreur: 'trop' }, 429];
  const passe = await historique(code), recent = passe.findLast(p => p.offre === q.offre && ['CREATED', 'PENDING'].includes(p.statut) && Date.now() - p.date < 90000);
  if (recent && dernierNumero.get(code) === numero) return [{ trans: recent.trans, deja: true }, 200];
  if (dernierNumero.size > 5000) dernierNumero.clear();
  dernierNumero.set(code, numero);
  const ref = `fd-${offre.lettre}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10).padEnd(6, '0')}`;
  const commande = { amount: offre.prix, userId: code, externalId: ref, message: `Freshki Design, abonnement ${q.offre}` };
  let r;
  try { r = await fapshi('/direct-pay', { ...commande, phone: numero }); }
  catch (e) { // réponse perdue : on cherche la transaction au lieu d'en créer une autre
    const t = (await historique(code)).find(p => p.ref === ref);
    if (t) return [{ trans: t.trans }, 200];
    throw e;
  }
  if (r.statut === 200 && r.d?.transId) return [{ trans: r.d.transId }, 200];
  console.error('Paiement direct :', r.statut, r.message);
  if (r.statut === 403 || /direct.?pay|not (enabled|activated|allowed)/i.test(r.message)) { // paiement direct pas encore activé par Fapshi
    const l = await fapshi('/initiate-pay', commande);
    if (l.statut === 200 && l.d?.transId && /^https:\/\//.test(l.d.link || '')) return [{ trans: l.d.transId, lien: l.d.link }, 200];
    console.error('Lien de paiement :', l.statut, l.message);
    return [{ erreur: 'paiement' }, 502];
  }
  return [{ erreur: /phone|number|numéro/i.test(r.message) ? 'numero' : 'paiement' }, 502];
}
async function suivre(q, code) {
  if (!/^[\w-]{4,60}$/.test(q.trans || '')) return [{ erreur: 'demande' }, 400];
  const r = await fapshi('/payment-status/' + q.trans);
  if (r.statut === 429) return [{ etat: 'attente' }, 200];
  if (r.statut !== 200 || !r.d) throw new Error('Fapshi suivi ' + r.statut + ' ' + r.message);
  if (r.d.userId !== code) return [{ erreur: 'demande' }, 400];
  if (r.d.status === 'SUCCESSFUL') { const a = await abonnement(code, true); return [a?.actif ? { etat: 'reussi', ...a } : { etat: 'attente' }, 200]; }
  return [{ etat: ['FAILED', 'EXPIRED'].includes(r.d.status) ? 'echec' : 'attente' }, 200];
}

const ENTETES = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' };
const repondre = (corps, status = 200) => Response.json(corps, { status, headers: ENTETES });

async function traiter(req) {
  const cle = Boolean(process.env.ANTHROPIC_API_KEY);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: ENTETES });
  if (req.method === 'GET') return repondre({
    service: 'Freshki Design', cle_installee: cle, compteur_durable: Boolean(REDIS && JETON),
    paiement: { ouvert: OUVERT, test: TEST, essais: ESSAIS, par_mois: PAR_MOIS, contact: CONTACT, mensuel: OFFRES.mensuel.prix, annuel: OFFRES.annuel.prix }
  });
  if (req.method !== 'POST') return repondre({ erreur: 'methode' }, 405);

  let q;
  try { q = await req.json(); } catch { return repondre({ erreur: 'demande' }, 400); }
  const id = String(q?.telephone || '').slice(0, 40), code = String(q?.code || '');
  if (!/^[a-z0-9]{8,40}$/.test(id) || (code && !/^FD(-[A-Z2-9]{4}){4}$/.test(code))) return repondre({ erreur: code ? 'code' : 'demande' }, 400);

  let abonne = null;
  if (q.action || (OUVERT && code)) {
    if (!OUVERT) return repondre({ erreur: 'ferme' }, 400);
    if (!code) return repondre({ erreur: 'code' }, 400);
    try {
      if (q.action === 'payer') return repondre(...await payer(q, code, id));
      if (q.action === 'suivi') return repondre(...await suivre(q, code));
      abonne = await abonnement(code, q.action === 'etat');
    } catch (e) { console.error('Paiement :', e.message); return repondre({ erreur: 'service' }, 502); }
    if (!abonne) return repondre({ erreur: 'aucun' }, 402);
    if (!abonne.actif) return repondre({ erreur: 'expiree', expire: abonne.expire }, 402);
    if (await tropDeTelephones(code, id)) return repondre({ erreur: 'appareils' }, 402);
    if (q.action) return repondre(abonne);
  }

  if (!cle) return repondre({ erreur: 'cle' }, 503);
  const image = String(q?.image || '').replace(/^data:image\/jpeg;base64,/, '');
  if (!/^\/9j\/[A-Za-z0-9+/]+=*$/.test(image) || image.length > 2000000) return repondre({ erreur: 'image' }, 400);
  const date = new Date().toISOString();
  const place = abonne ? await reserver(`fd:mois:${code}:${date.slice(0, 7)}`, PAR_MOIS, 40)
    : OUVERT ? await reserver('fd:essai:' + id, ESSAIS, 730)
    : await reserver(`fd:jour:${id}:${date.slice(0, 10)}`, PAR_JOUR, 2);
  if (place.refus) return repondre({ erreur: place.refus === 'quota' && OUVERT ? (abonne ? 'mois' : 'essai') : place.refus }, 429);

  try {
    const client = new Anthropic({ timeout: 90000, maxRetries: 1 });
    const r = await client.messages.create({
      model: MODELE,
      max_tokens: 8000,
      system: consigne(q.langue, q.niveau),
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
        { type: 'text', text: 'Étudie ce vêtement.' }
      ] }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } }
    });
    if (r.stop_reason !== 'end_turn') { console.error('Arrêt :', r.stop_reason); await place.annuler(); return repondre({ erreur: 'analyse' }, 502); }
    return repondre({ modele: JSON.parse(r.content.filter(b => b.type === 'text').map(b => b.text).join('')), restant: place.restant });
  } catch (e) {
    await place.annuler();
    console.error('Erreur IA :', e?.status || '', e?.name || '', e?.message || '');
    const s = e?.status;
    return repondre({ erreur: s === 401 || s === 403 ? 'cle' : s === 429 || s === 529 ? 'occupe' : s === 400 && /credit/i.test(e.message) ? 'credit' : 'analyse' }, 502);
  }
}
export default { fetch: traiter };
