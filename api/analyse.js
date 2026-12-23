// Freshki Design : reconnaissance d'un vêtement sur photo,
// abonnements payés par Mobile Money et Orange Money avec Fapshi,
// comptes des couturiers et sauvegarde de leur carnet (base Upstash Redis).
// Les clés se mettent dans Vercel, jamais dans ce fichier.
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';

const env = (n, d = '') => (process.env[n] || d).trim();
const MODELE = env('MODELE', 'claude-sonnet-5-6');
const PAR_JOUR = Number(env('PAR_JOUR')) || 3;        // avant l'ouverture des abonnements
const ESSAIS = Number(env('ESSAIS')) || 2;            // photos offertes par téléphone
const PHOTOS = { atelier: Number(env('PAR_JOUR_ATELIER')) || 3, pro: Number(env('PAR_JOUR_PRO')) || 5 }; // photos par jour pour un abonné
const BONUS = 7;                                      // jours offerts au parrain
const TOTAL_JOUR = Number(env('TOTAL_JOUR')) || 200;  // plafond de tout le serveur par jour

// Abonnements : ils s'ouvrent quand FAPSHI_USER et FAPSHI_KEY sont remplis dans Vercel.
// FAPSHI_MODE : "test" (aucun argent) ou "live" (vrais paiements).
const prix = (n, d) => { const v = Number(env(n)); return Number.isInteger(v) && v >= 100 ? v : d; };
const OFFRES = {
  mensuel: { lettre: 'm', formule: 'atelier', jours: 30, prix: prix('PRIX_MENSUEL', 2500) },
  annuel: { lettre: 'a', formule: 'atelier', jours: 365, prix: prix('PRIX_ANNUEL', 24900) },
  pro_mensuel: { lettre: 'p', formule: 'pro', jours: 30, prix: prix('PRIX_PRO_MENSUEL', 5000) },
  pro_annuel: { lettre: 'q', formule: 'pro', jours: 365, prix: prix('PRIX_PRO_ANNUEL', 49000) }
};
const PAR_LETTRE = Object.fromEntries(Object.keys(OFFRES).map(k => [OFFRES[k].lettre, k]));
const TEST = env('FAPSHI_MODE', 'test') !== 'live';
const FAPSHI = env('FAPSHI_URL') || (TEST ? 'https://sandbox.fapshi.com' : 'https://live.fapshi.com');
const OUVERT = Boolean(env('FAPSHI_USER') && env('FAPSHI_KEY'));
const APPAREILS = Number(env('APPAREILS')) || 3;      // téléphones par abonnement et par mois
const lien = n => /^https:\/\/[^\s"'<>]+$/.test(env(n)) ? env(n) : '';
const CONTACT = lien('LIEN_CONTACT'), LIEN_APP = lien('LIEN_APP');
const jourLocal = () => new Date(Date.now() + 3600000).toISOString().slice(0, 10); // heure du Cameroun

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
const BASE = Boolean(REDIS && JETON);
async function redis(commandes) {
  const r = await fetch(REDIS + '/pipeline', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { authorization: 'Bearer ' + JETON }, body: JSON.stringify(commandes) });
  const j = await r.json();
  if (!Array.isArray(j)) throw new Error('Redis ' + r.status + ' ' + (j?.error || ''));
  const e = j.find(x => x.error);
  if (e) throw new Error('Redis ' + e.error);
  return j.map(x => x.result);
}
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
  const jour = 'fd:total:' + jourLocal();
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
// Référence de commande : fd-<m|a|p|q>-<date en base 36>-<hasard>
const lire = t => {
  const m = /^fd-([mapq])-([0-9a-z]{6,10})-[0-9a-z]{4,12}$/.exec(t?.externalId || '');
  return m ? { offre: PAR_LETTRE[m[1]], date: parseInt(m[2], 36), statut: t.status, trans: t.transId, ref: t.externalId } : null;
};
async function historique(code) {
  const r = await fapshi('/transaction/' + code);
  if (r.statut === 404) return [];
  if (r.statut !== 200 || !Array.isArray(r.d)) throw new Error('Fapshi historique ' + r.statut + ' ' + r.message);
  return r.d.filter(t => t.userId === undefined || t.userId === code).map(lire).filter(Boolean).sort((a, b) => a.date - b.date);
}
// Deux compteurs de jours. La formule Pro démarre tout de suite ; les jours Atelier restants reprennent après elle.
function calcul(lignes) {
  let atelier = 0, pro = 0, offre = '';
  for (const p of lignes.sort((a, b) => a.date - b.date)) {
    const d = p.jours * 86400000;
    if (p.formule === 'pro') { pro = Math.max(pro, p.date) + d; if (atelier > p.date) atelier += d; }
    else atelier = Math.max(atelier, pro, p.date) + d;
    offre = p.offre;
  }
  if (!offre) return null;
  const fin = Math.max(atelier, pro), t = Date.now();
  return { offre, formule: pro > t ? 'pro' : 'atelier', expire: new Date(fin).toISOString(), pro: pro > t ? new Date(pro).toISOString() : null, actif: fin > t };
}
const dejaVu = new Map();
async function abonnement(code, frais) {
  const vu = dejaVu.get(code);
  if (!frais && vu && Date.now() - vu.t < 600000 && (!vu.r || Date.parse(vu.r.pro || vu.r.expire) > Date.now())) return vu.r;
  const lignes = (await historique(code)).filter(p => p.statut === 'SUCCESSFUL').map(p => ({ date: p.date, offre: p.offre, ...OFFRES[p.offre] }));
  if (BASE && lignes.length) await crediter(code).catch(e => console.error('Parrainage :', e.message));
  let panne = null;
  if (BASE) {
    try { const [b] = await redis([['HVALS', cleBonus(code)]]); for (const d of b || []) lignes.push({ date: Number(d), offre: 'bonus', formule: 'atelier', jours: BONUS }); }
    catch (e) { panne = e; }
  }
  const r = calcul(lignes);
  if (panne && !r?.actif) throw panne;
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
const numeroDe = v => String(v || '').replace(/[\s.-]/g, '').replace(/^(\+|00)?237(?=\d{9}$)/, '');
const dernierNumero = new Map();
async function payer(q, code, id) {
  const offre = Object.hasOwn(OFFRES, String(q.offre)) ? OFFRES[q.offre] : null;
  const numero = numeroDe(q.numero);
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
  const commande = { amount: offre.prix, userId: code, externalId: ref, message: `Freshki Design, abonnement ${{ mensuel: 'Atelier 1 mois', annuel: 'Atelier 1 an', pro_mensuel: 'Pro 1 mois', pro_annuel: 'Pro 1 an' }[q.offre]}` };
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

// Comptes. Rien n'est gardé en clair : ni mot de passe, ni code de secours, ni jeton de connexion.
const scrypt = promisify(scryptCb);
const empreinte = t => createHash('sha256').update(t).digest('hex');
const LETTRES = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const hasard = n => [...randomBytes(n)].map(b => LETTRES[b % 32]).join('');
const chiffrer = async (t, sel) => (await scrypt(t.normalize('NFKC'), sel, 32)).toString('hex');
const egal = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cleC = n => 'fd:c:' + n, cleD = n => 'fd:d:' + n, cleBonus = c => `fd:${TEST ? 't' : ''}bonus:${c}`;
const liste = t => { const o = {}; for (let i = 0; i + 1 < (t || []).length; i += 2) o[t[i]] = t[i + 1]; return o; };
const secoursDe = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const passeOk = p => typeof p === 'string' && p.length >= 6 && p.length <= 100;

const LUA_CREER = `if redis.call('EXISTS',KEYS[1])==1 then return 0 end redis.call('HSET',KEYS[1],unpack(ARGV)) return 1`;
// Enregistre les fiches modifiées (la plus récente gagne) et rend celles que le téléphone n'a pas encore.
const LUA_SYNC = `local rev=tonumber(redis.call('HGET',KEYS[2],'rev') or '0') local cur=tonumber(ARGV[1]) local max=tonumber(ARGV[2]) local ch=cjson.decode(ARGV[3]) local pris={} local plein=false local n=0
for _,x in ipairs(ch) do local old=redis.call('HGET',KEYS[1],x[1]) local ok=true if old then if cjson.decode(old).t>x[2] then ok=false end elseif redis.call('HLEN',KEYS[1])>=max then ok=false plein=true end
if ok then redis.call('HSET',KEYS[1],x[1],cjson.encode({r=rev+1,t=x[2],v=x[3]})) pris[x[1]]=true n=n+1 end end
if n>0 then rev=rev+1 redis.call('HSET',KEYS[2],'rev',rev) end
local l={} if cur<rev then local a=redis.call('HGETALL',KEYS[1]) for i=1,#a,2 do local j=cjson.decode(a[i+1]) if j.r>cur and not pris[a[i]] then l[#l+1]={a[i],j.t,j.v} end end end
return cjson.encode({rev=rev,l=l,plein=plein})`;
// Une semaine offerte au parrain, une seule fois par filleul.
const LUA_BONUS = `if redis.call('SETNX',KEYS[1],ARGV[2])==0 then return 0 end redis.call('HSET',KEYS[2],ARGV[1],ARGV[2]) return 1`;

async function crediter(code) {
  const [num] = await redis([['GET', 'fd:k:' + code]]);
  if (!num) return;
  const [parrain] = await redis([['HGET', cleC(num), 'parrain']]);
  if (!parrain) return;
  const [cp] = await redis([['HGET', cleC(parrain), 'code']]);
  if (!cp || cp === code) return;
  const [neuf] = await redis([['EVAL', LUA_BONUS, 2, `fd:${TEST ? 't' : ''}cr:${num}`, cleBonus(cp), num, String(Date.now())]]);
  if (neuf) dejaVu.delete(cp);
}
async function ouvrirSession(num, gen) {
  const jeton = num + '.' + randomBytes(32).toString('hex');
  await redis([['SET', 'fd:s:' + empreinte(jeton), num + '|' + gen, 'EX', 400 * 86400]]);
  return jeton;
}
async function session(q) {
  const m = /^(6\d{8})\.[0-9a-f]{64}$/.exec(q.jeton || '');
  if (!m) return null;
  const k = 'fd:s:' + empreinte(q.jeton), [v, c] = await redis([['GET', k], ['HGETALL', cleC(m[1])], ['EXPIRE', k, 400 * 86400]]), compte = liste(c);
  return v && compte.gen && v === m[1] + '|' + compte.gen ? { num: m[1], compte } : null;
}
async function trop(num, ip) { // freine les essais de mots de passe
  const h = new Date().toISOString().slice(0, 13);
  const a = await ajouter(`fd:lg:${num}:${empreinte(ip).slice(0, 16)}:${h}`, 1, 1), b = await ajouter(`fd:lg:${num}:${h}`, 1, 1), c = await ajouter(`fd:ip:${empreinte(ip).slice(0, 16)}:${h}`, 1, 1);
  return a > 8 || b > 40 || c > 60;
}
const profil = (num, c) => ({ numero: num, nom: c.nom || '', code: c.code || '', invitation: c.invit || '' });
// Le compte garde un seul code d'abonnement : celui du téléphone remplace celui du compte s'il est seul à être actif.
async function rattacher(num, c, code) {
  if (!code || code === c.code) return c;
  let garder = Boolean(c.code);
  if (garder && OUVERT) { const [a, b] = [await abonnement(c.code), await abonnement(code)]; garder = Boolean(a?.actif) || !b?.actif; }
  if (garder) return c;
  const [pris] = await redis([['GET', 'fd:k:' + code]]);
  if (pris && pris !== num) return c; // cet abonnement appartient déjà à un autre compte
  const cmd = [['HSET', cleC(num), 'code', code], ['SET', 'fd:k:' + code, num]];
  if (c.code) { const [b] = await redis([['HGETALL', cleBonus(c.code)]]); if (b?.length) cmd.push(['HSET', cleBonus(code), ...b], ['DEL', cleBonus(c.code)]); cmd.push(['DEL', 'fd:k:' + c.code]); }
  await redis(cmd);
  dejaVu.delete(code); if (c.code) dejaVu.delete(c.code);
  return { ...c, code };
}
const COMPTE = {
  async inscrire(q, code, ip) {
    const num = numeroDe(q.numero), inv = secoursDe(q.parrain);
    if (!/^6\d{8}$/.test(num)) return [{ erreur: 'numero' }, 400];
    if (!passeOk(q.passe)) return [{ erreur: 'passe' }, 400];
    if (await trop(num, ip)) return [{ erreur: 'trop' }, 429];
    let parrain = '';
    if (inv) { parrain = /^[A-Z2-9]{6}$/.test(inv) ? (await redis([['GET', 'fd:p:' + inv]]))[0] || '' : ''; if (!parrain || parrain === num) return [{ erreur: 'parrain' }, 400]; }
    const sel = randomBytes(16).toString('hex'), secours = hasard(12), gen = randomBytes(8).toString('hex');
    let invit = '';
    for (let i = 0; i < 5 && !invit; i++) { const t = hasard(6); if ((await redis([['SET', 'fd:p:' + t, num, 'NX']]))[0]) invit = t; }
    // Le code d'abonnement de ce téléphone peut déjà appartenir à un autre compte.
    let c = code;
    if (c) { const [pris] = await redis([['GET', 'fd:k:' + c]]); if (pris && pris !== num) c = ''; }
    if (!c) c = 'FD-' + hasard(16).match(/.{4}/g).join('-');
    const champs = { sel, passe: await chiffrer(q.passe, sel), secours: await chiffrer(secours, sel), gen, nom: String(q.nom || '').trim().slice(0, 60), code: c, invit, parrain, cree: new Date().toISOString() };
    const [neuf] = await redis([['EVAL', LUA_CREER, 1, cleC(num), ...Object.entries(champs).flat()]]);
    if (!neuf) { if (invit) await redis([['DEL', 'fd:p:' + invit]]); return [{ erreur: 'existe' }, 409]; }
    await redis([['SET', 'fd:k:' + c, num]]);
    return [{ jeton: await ouvrirSession(num, gen), secours: secours.match(/.{4}/g).join('-'), ...profil(num, champs) }, 200];
  },
  async connecter(q, code, ip) {
    const num = numeroDe(q.numero);
    if (!/^6\d{8}$/.test(num)) return [{ erreur: 'numero' }, 400];
    if (await trop(num, ip)) return [{ erreur: 'trop' }, 429];
    let c = liste((await redis([['HGETALL', cleC(num)]]))[0]);
    const essai = await chiffrer(String(q.passe || '').slice(0, 100), c.sel || 'x');
    if (!c.passe || !egal(essai, c.passe)) return [{ erreur: 'identifiants' }, 401];
    c = await rattacher(num, c, code).catch(e => { console.error('Rattacher :', e.message); return c; });
    return [{ jeton: await ouvrirSession(num, c.gen), ...profil(num, c) }, 200];
  },
  async oublie(q, code, ip) {
    const num = numeroDe(q.numero);
    if (!/^6\d{8}$/.test(num)) return [{ erreur: 'numero' }, 400];
    if (!passeOk(q.passe)) return [{ erreur: 'passe' }, 400];
    if (await trop(num, ip)) return [{ erreur: 'trop' }, 429];
    const c = liste((await redis([['HGETALL', cleC(num)]]))[0]);
    const essai = await chiffrer(secoursDe(q.secours).slice(0, 40), c.sel || 'x');
    if (!c.secours || !egal(essai, c.secours)) return [{ erreur: 'secours' }, 401];
    const secours = hasard(12), gen = randomBytes(8).toString('hex'); // les autres téléphones sont déconnectés
    await redis([['HSET', cleC(num), 'passe', await chiffrer(q.passe, c.sel), 'secours', await chiffrer(secours, c.sel), 'gen', gen]]);
    return [{ jeton: await ouvrirSession(num, gen), secours: secours.match(/.{4}/g).join('-'), ...profil(num, c) }, 200];
  },
  async sync(q) {
    const s = await session(q);
    if (!s) return [{ erreur: 'session' }, 401];
    const l = [];
    for (const x of Array.isArray(q.l) ? q.l.slice(0, 200) : []) {
      if (!Array.isArray(x) || !/^[com]:[A-Za-z0-9]{1,30}$/.test(x[0]) || !(x[1] >= 0)) return [{ erreur: 'demande' }, 400];
      const v = x[2] == null ? false : String(x[2]);
      if (v && v.length > 16000) return [{ erreur: 'demande' }, 400];
      l.push([x[0], Math.min(Math.round(x[1]), Date.now() + 60000), v]);
    }
    if (typeof q.nom === 'string' && q.nom.trim().slice(0, 60) !== (s.compte.nom || '')) { s.compte.nom = q.nom.trim().slice(0, 60); await redis([['HSET', cleC(s.num), 'nom', s.compte.nom]]); }
    const [r, bonus] = await redis([['EVAL', LUA_SYNC, 2, cleD(s.num), cleC(s.num), String(Math.max(0, Math.round(+q.depuis || 0))), '6000', JSON.stringify(l)], ['HLEN', cleBonus(s.compte.code)]]);
    const d = JSON.parse(r);
    return [{ rev: d.rev, plein: d.plein, l: Array.isArray(d.l) ? d.l : [], filleuls: bonus || 0, ...profil(s.num, s.compte) }, 200];
  },
  async sortir(q) {
    if (await session(q)) await redis([['DEL', 'fd:s:' + empreinte(q.jeton)]]);
    return [{ ok: true }, 200];
  },
  async supprimer(q, code, ip) {
    const s = await session(q);
    if (!s) return [{ erreur: 'session' }, 401];
    if (await trop(s.num, ip)) return [{ erreur: 'trop' }, 429];
    if (!egal(await chiffrer(String(q.passe || '').slice(0, 100), s.compte.sel), s.compte.passe)) return [{ erreur: 'identifiants' }, 401];
    await redis([['DEL', cleC(s.num), cleD(s.num), 'fd:k:' + s.compte.code, 'fd:p:' + s.compte.invit, 'fd:s:' + empreinte(q.jeton)]]);
    return [{ ok: true }, 200];
  }
};

const ENTETES = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' };
const repondre = (corps, status = 200) => Response.json(corps, { status, headers: ENTETES });

async function traiter(req) {
  const cle = Boolean(process.env.ANTHROPIC_API_KEY);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: ENTETES });
  if (req.method === 'GET') return repondre({
    service: 'Freshki Design', cle_installee: cle, compteur_durable: Boolean(REDIS && JETON),
    comptes: BASE, app: LIEN_APP,
    paiement: { ouvert: OUVERT, test: TEST, essais: ESSAIS, par_mois: PHOTOS.atelier * 30, jour_atelier: PHOTOS.atelier, jour_pro: PHOTOS.pro, bonus: BONUS, contact: CONTACT, ...Object.fromEntries(Object.keys(OFFRES).map(k => [k, OFFRES[k].prix])) }
  });
  if (req.method !== 'POST') return repondre({ erreur: 'methode' }, 405);

  let q;
  try { q = await req.json(); } catch { return repondre({ erreur: 'demande' }, 400); }
  const id = String(q?.telephone || '').slice(0, 40), code = String(q?.code || '');
  if (!/^[a-z0-9]{8,40}$/.test(id) || (code && !/^FD(-[A-Z2-9]{4}){4}$/.test(code))) return repondre({ erreur: code ? 'code' : 'demande' }, 400);

  if (Object.hasOwn(COMPTE, String(q.action))) {
    if (!BASE) return repondre({ erreur: 'compte_ferme' }, 503);
    const ip = String(req.headers.get('x-real-ip') || req.headers.get('x-forwarded-for') || id).split(',')[0].trim().slice(0, 60);
    try { return repondre(...await COMPTE[q.action](q, code, ip)); }
    catch (e) { console.error('Compte :', e.message); return repondre({ erreur: 'service' }, 502); }
  }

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
  const place = abonne ? await reserver(`fd:abo:${code}:${jourLocal()}`, PHOTOS[abonne.formule], 2)
    : OUVERT ? await reserver('fd:essai:' + id, ESSAIS, 730)
    : await reserver(`fd:jour:${id}:${jourLocal()}`, PAR_JOUR, 2);
  if (place.refus) return repondre({ erreur: place.refus === 'quota' && OUVERT && !abonne ? 'essai' : place.refus }, 429);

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
