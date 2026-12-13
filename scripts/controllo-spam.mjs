// Controllo settimanale anti-spam dei siti WordPress attuali
// freudlab.it e ali-milano.it.
//
// Guarda solo ciò che vede un qualunque visitatore (nessuna password):
//   1. tutte le pagine elencate nella sitemap (pagine, articoli, eventi,
//      categorie, tag) più la home;
//   2. il contenuto di tutti gli articoli, le pagine e gli eventi pubblicati,
//      letto dall'API pubblica di WordPress e di The Events Calendar (così
//      sono coperti anche quelli che non compaiono nella sitemap);
//   3. l'elenco pubblico degli autori, per accorgersi di utenti nuovi.
//
// Cerca le tracce dello spam trovato nel 2022–2025: link nascosti fuori
// schermo, blocchi invisibili con dentro link, link verso siti di orologi
// replica e simili.
//
// Se trova qualcosa esce con errore: su GitHub Actions il controllo risulta
// "fallito" e GitHub manda una mail. Se è tutto pulito non succede niente.
//
// Uso: node scripts/controllo-spam.mjs freudlab
//      node scripts/controllo-spam.mjs ali-milano

import { appendFileSync } from 'node:fs';

// Autori pubblici noti a dicembre 2026. Se ne compare uno nuovo, va
// verificato: aggiungerlo qui solo dopo aver controllato che è legittimo.
const SITI = {
  freudlab: { sito: 'https://freudlab.it', autori: ['admin', 'freudlab', 'gestione', 'pierfrancesco'] },
  'ali-milano': { sito: 'https://ali-milano.it', autori: ['domali21', 'gestione', 'superuser'] },
};

const scelto = SITI[process.argv[2]];
if (!scelto) {
  console.error(`Uso: node scripts/controllo-spam.mjs <${Object.keys(SITI).join('|')}>`);
  process.exit(2);
}
const SITO = scelto.sito;
const DOMINIO = new URL(SITO).hostname;
const AUTORI_NOTI = scelto.autori;
const UA = 'Mozilla/5.0 (compatible; controllo-spam/1.0; +https://github.com/QuinoFPV/siti-ali-freudlab)';

// Parole e domini tipici dello spam già trovato (si controllano solo dentro
// i link, non nel testo normale: "replica" in italiano è anche una parola comune).
const SPAM = /replic|rolex|breitling|uhren|montre|horloge|orologi|relojes|hodinek|fake[- ]?watch|binocolo|reddotsight|scae\.it|opse\.it|aermatica|viagra|cialis|porn|escort|betting|casinò online|online casino/i;

// Link "aggiungi al calendario" degli eventi: ripetono tutta la descrizione
// dell'evento dentro l'indirizzo, quindi conterrebbero un eventuale spam già
// segnalato a parte (e parole comuni come "scommesse").
const LINK_CALENDARIO = /^https:\/\/(?:www\.google\.com\/calendar|outlook\.(?:office|live)\.com\/owa)|[?&]ical=|\/ical\/?$/i;

// Stili che nascondono un elemento alla vista.
const NASCOSTO = /position:\s*absolute;?\s*(?:left|top):\s*-\d{3,}px|(?:overflow:\s*hidden[^"']*height:\s*[01]px|height:\s*[01]px[^"']*overflow:\s*hidden)|display:\s*none|visibility:\s*hidden|font-size:\s*0(?:px)?\b/i;

const problemi = [];
const avvisi = [];

async function scarica(url, tentativi = 3) {
  for (let i = 1; i <= tentativi; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'user-agent': UA, accept: '*/*' },
        signal: AbortSignal.timeout(30_000),
        redirect: 'follow',
      });
      if (r.status === 404 || r.status === 410) return { stato: r.status, testo: '' };
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return { stato: r.status, testo: await r.text(), intestazioni: r.headers };
    } catch (e) {
      if (i === tentativi) throw new Error(`${url}: ${e.message}`);
      await new Promise((ok) => setTimeout(ok, 2000 * i));
    }
  }
}

// Esegue `fn` su tutti gli elementi, al massimo `n` alla volta.
async function aGruppi(elementi, n, fn) {
  const coda = [...elementi];
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (coda.length) await fn(coda.shift());
    }),
  );
}

const breve = (s, max = 160) => s.replace(/\s+/g, ' ').trim().slice(0, max);

// Analizza un pezzo di HTML e annota i link sospetti.
// `pagina` è l'indirizzo pubblico: se la stessa cosa è già stata segnalata
// per quella pagina (letta dalla sitemap), non la si ripete.
function analizza(html, dove, pagina = dove) {
  const giaVisti = new Set(problemi.filter((p) => p.pagina === pagina).map((p) => p.pezzo));
  const dentroBlocchi = new Set();
  const segna = (tipo, pezzo) => {
    const b = breve(pezzo);
    if (giaVisti.has(b)) return;
    giaVisti.add(b);
    problemi.push({ dove, pagina, tipo, pezzo: b });
  };

  // 1. Blocchi nascosti (div/span/p) che contengono link esterni.
  for (const m of html.matchAll(/<(div|span|p)\b[^>]*style\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/\1>/gi)) {
    const [blocco, , stile, dentro] = m;
    if (!NASCOSTO.test(stile)) continue;
    const esterni = [...dentro.matchAll(/href\s*=\s*["'](https?:[^"']+)["']/gi)]
      .map((x) => x[1])
      .filter((u) => !u.includes(DOMINIO));
    if (!esterni.length) continue;
    segna('blocco nascosto con link', blocco);
    for (const a of dentro.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)) dentroBlocchi.add(a[0]);
  }

  // 2. Link con uno stile che li nasconde, o con href/testo da spam.
  for (const m of html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)) {
    const a = m[0];
    if (dentroBlocchi.has(a)) continue;
    const apertura = a.match(/<a\b[^>]*>/i)[0];
    const href = (apertura.match(/href\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
    const stile = (apertura.match(/style\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
    const testo = a.replace(/<[^>]+>/g, '');
    if (LINK_CALENDARIO.test(href.replace(/&#0?38;|&amp;/g, '&'))) continue;
    if (stile && NASCOSTO.test(stile) && /^https?:/i.test(href)) segna('link nascosto', a);
    else if (SPAM.test(href) || SPAM.test(testo)) segna('link sospetto', a);
  }
}

// --- 1. Pagine dalla sitemap ---------------------------------------------
// Yoast usa sitemap_index.xml, WordPress da solo wp-sitemap.xml: si prova
// la prima che esiste. Un indice può contenere altre sitemap (file .xml).
const loc = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, '&'));

async function urlDallaSitemap() {
  let indice;
  for (const nome of ['sitemap_index.xml', 'wp-sitemap.xml']) {
    const r = await scarica(`${SITO}/${nome}`);
    if (r.testo.includes('<loc>')) {
      indice = r.testo;
      break;
    }
  }
  if (!indice) throw new Error('nessuna sitemap leggibile (sitemap_index.xml o wp-sitemap.xml)');
  const url = new Set([`${SITO}/`]);
  const daLeggere = loc(indice);
  for (let i = 0; i < daLeggere.length && i < 200; i++) {
    const s = daLeggere[i];
    if (!/\.xml(\?|$)/i.test(s)) {
      url.add(s);
      continue;
    }
    for (const u of loc((await scarica(s)).testo)) (/\.xml(\?|$)/i.test(u) ? daLeggere.push(u) : url.add(u));
  }
  return url;
}

// --- 2. Contenuti dall'API pubblica ---------------------------------------
async function contenutiDallApi(tipo) {
  const voci = [];
  for (let pagina = 1; pagina < 50; pagina++) {
    const r = await scarica(`${SITO}/wp-json/wp/v2/${tipo}?per_page=100&page=${pagina}&_fields=id,link,content,excerpt`);
    if (r.stato === 400 || !r.testo) break; // pagina oltre l'ultima
    const lista = JSON.parse(r.testo);
    if (!Array.isArray(lista) || !lista.length) break;
    voci.push(...lista);
    const totPagine = Number(r.intestazioni?.get('x-wp-totalpages') || 1);
    if (pagina >= totPagine) break;
  }
  return voci;
}

// Eventi di The Events Calendar (anche passati), con la loro descrizione.
async function eventiDallApi() {
  const voci = [];
  for (let pagina = 1; pagina < 50; pagina++) {
    const r = await scarica(`${SITO}/wp-json/tribe/events/v1/events?per_page=50&page=${pagina}&start_date=2000-01-01`);
    if (!r.testo) break;
    const j = JSON.parse(r.testo);
    if (!Array.isArray(j.events) || !j.events.length) break;
    voci.push(...j.events);
    if (pagina >= (j.total_pages || 1)) break;
  }
  return voci;
}

// --- Esecuzione -------------------------------------------------------------
const inizio = Date.now();
let pagineControllate = 0;
let contenutiControllati = 0;

// Errori di rete: se il sito non risponde proprio, il controllo fallisce
// (è comunque una cosa da sapere); se manca qualche pagina, è solo un avviso.
let insieme = new Set();
try {
  insieme = await urlDallaSitemap();
} catch (e) {
  problemi.push({ dove: SITO, tipo: 'sito non raggiungibile', pezzo: e.message });
}

// Gli eventi non sempre sono nella sitemap: si aggiungono le loro pagine.
let eventi = [];
try {
  eventi = await eventiDallApi();
  for (const ev of eventi) if (ev.url) insieme.add(ev.url);
} catch (e) {
  avvisi.push(`API eventi: ${e.message}`);
}
const url = [...insieme];

await aGruppi(url, 4, async (u) => {
  try {
    const r = await scarica(u);
    if (!r.testo) return avvisi.push(`${u}: HTTP ${r.stato}`);
    analizza(r.testo, u);
    pagineControllate++;
  } catch (e) {
    avvisi.push(e.message);
  }
});

for (const tipo of ['posts', 'pages']) {
  try {
    for (const v of await contenutiDallApi(tipo)) {
      analizza(`${v.content?.rendered || ''}\n${v.excerpt?.rendered || ''}`, `${v.link} (contenuto, id ${v.id})`, v.link);
      contenutiControllati++;
    }
  } catch (e) {
    avvisi.push(`API ${tipo}: ${e.message}`);
  }
}

for (const ev of eventi) {
  analizza(`${ev.description || ''}\n${ev.excerpt || ''}`, `${ev.url} (evento, id ${ev.id})`, ev.url);
  contenutiControllati++;
}

try {
  const r = await scarica(`${SITO}/wp-json/wp/v2/users?per_page=100&_fields=slug,name`);
  const autori = JSON.parse(r.testo).map((a) => a.slug);
  for (const a of autori.filter((x) => !AUTORI_NOTI.includes(x))) {
    problemi.push({ dove: `${SITO}/author/${a}/`, tipo: 'autore nuovo', pezzo: `utente "${a}" non presente nell'elenco degli autori noti` });
  }
} catch (e) {
  avvisi.push(`elenco autori: ${e.message}`);
}

if (url.length && pagineControllate < url.length / 2) {
  problemi.push({ dove: SITO, tipo: 'troppe pagine non lette', pezzo: `lette ${pagineControllate} pagine su ${url.length}` });
}

// --- Rapporto ---------------------------------------------------------------
const secondi = Math.round((Date.now() - inizio) / 1000);
const righe = [];
righe.push(`# Controllo anti-spam di ${DOMINIO}`);
righe.push('');
righe.push(`Pagine lette: **${pagineControllate}** su ${url.length} · contenuti dall'API: **${contenutiControllati}** · durata: ${secondi} s`);
righe.push('');
if (problemi.length) {
  righe.push(`## ⚠️ Trovati ${problemi.length} elementi sospetti`);
  righe.push('');
  righe.push('| Dove | Tipo | Estratto |');
  righe.push('|---|---|---|');
  for (const p of problemi) righe.push(`| ${p.dove} | ${p.tipo} | \`${p.pezzo.replace(/[|`]/g, ' ')}\` |`);
} else {
  righe.push('## ✅ Nessuna traccia di spam');
}
if (avvisi.length) {
  righe.push('');
  righe.push(`<details><summary>${avvisi.length} pagine non lette (avvisi, non errori)</summary>\n\n${avvisi.map((a) => `- ${a}`).join('\n')}\n\n</details>`);
}
const rapporto = righe.join('\n');
console.log(rapporto);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, rapporto + '\n');

process.exit(problemi.length ? 1 : 0);
