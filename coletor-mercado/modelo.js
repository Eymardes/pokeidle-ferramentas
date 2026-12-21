// Modelo de preço e liquidez, todo local, aprendido com as vendas reais do histórico do jogo.
//
// Ideia (k vizinhos mais próximos com peso, em escala logarítmica de preço):
// - Cada venda vira um ponto: espécie, shiny, moeda, nota, nível, P, TM, AoE, refino, IV do stat principal,
//   preço por unidade e quanto tempo ficou anunciado até vender (em - precoEm).
// - Para estimar um pokemon, cada venda ganha um peso pela "distância" até ele. Mesma espécie pesa muito mais.
//   Se a espécie quase não tem vendas (pokemon raro), o modelo usa espécies parecidas: mesma faixa de hunt,
//   de BST, de dificuldade de captura e o mesmo jeito de capturar (bola, mega, arena, boss). A confiança cai.
// - Anúncios que venceram sem vender e anúncios abertos há mais de N dias entram como "não vendeu nesse preço".
// - Liquidez: para um preço x, olha os vizinhos com preço perto de x e conta quantos venderam em até N dias.
//   Isso dá a chance de vender, e o prazo típico vem do tempo até a venda dos que venderam.
// - A oportunidade é escolhida pelo LUCRO ESPERADO = chance de vender × (o que você recebe − o que pagou).

const especiesDados = require('./especies.json');
const ESPECIES = new Map(Object.entries(especiesDados.especies).map(([id, v]) => [Number(id), {
  nome: v[0], bst: v[1], hunt: v[2], captura: v[3], abates: v[4], principal: v[5],
}]));

const L10 = (x) => Math.log10(Math.max(1, x || 1));
const LN = (x) => Math.log(Math.max(1e-9, x));
const MAX_PONTOS = 400000; // limite de memória (as mais antigas saem primeiro)

function infoEspecie(id) {
  const e = ESPECIES.get(id);
  if (!e) return { hunt: 0, bst: 0, rar: 0, captura: '', principal: 'atk' };
  return { hunt: L10(e.hunt || 1), bst: e.bst, rar: L10(e.abates || 1), captura: e.captura, principal: e.principal };
}

function ivPrincipal(especie, ivs) {
  if (!ivs) return null;
  const k = infoEspecie(especie).principal;
  return ivs[k] ?? null;
}

// Quantil ponderado de uma lista [{v, w}]
function quantil(lista, q) {
  if (!lista.length) return null;
  const s = [...lista].sort((a, b) => a.v - b.v);
  const total = s.reduce((t, x) => t + x.w, 0);
  if (total <= 0) return null;
  let acc = 0;
  for (const x of s) { acc += x.w; if (acc >= q * total) return x.v; }
  return s[s.length - 1].v;
}

// Espécies parecidas (para pokemon raro, sem vendas próprias): mesma forma de captura, hunt e BST perto
const cacheSimilares = new Map();
function similares(id) {
  if (cacheSimilares.has(id)) return cacheSimilares.get(id);
  const a = infoEspecie(id);
  const lista = [];
  for (const [outro] of ESPECIES) {
    if (outro === id) continue;
    const b = infoEspecie(outro);
    const d = ((a.hunt - b.hunt) / 0.25) ** 2 + ((a.bst - b.bst) / 60) ** 2 + ((a.rar - b.rar) / 0.3) ** 2 + (a.captura !== b.captura ? 4 : 0);
    if (d < 9) lista.push([outro, d]);
  }
  lista.sort((x, y) => x[1] - y[1]);
  const r = lista.slice(0, 25).map(x => x[0]);
  cacheSimilares.set(id, r);
  return r;
}

class Modelo {
  constructor() {
    this.pontos = new Map();   // espécie -> vendas
    this.falhas = new Map();   // espécie -> anúncios que não venderam (venceram, ou abertos há muito tempo)
    this.idsVenda = new Set();
    this.total = 0;
  }

  static pushMapa(mapa, pt) {
    if (!mapa.has(pt.especie)) mapa.set(pt.especie, []);
    const l = mapa.get(pt.especie);
    l.push(pt); l._sujo = true;
  }

  static pontoDeVenda(v) {
    if (!v || v.especie == null || !(v.unitario > 0)) return null;
    const e = infoEspecie(v.especie);
    return {
      especie: v.especie, moeda: v.moeda === 'orb' ? 'orb' : 'gold', shiny: v.shiny ? 1 : 0,
      lp: LN(v.unitario), preco: v.unitario, nota: v.nota, ln: v.nivel ? LN(v.nivel) : null, p: v.p,
      tm: v.tm ? 1 : 0, aoe: v.aoe ? 1 : 0, refino: v.refino || 0, iv: v.ivPrin ?? null, em: v.em,
      tempoH: v.listadoEm && v.em > v.listadoEm ? (v.em - v.listadoEm) / 3600e3 : null,
      hunt: e.hunt, bst: e.bst, rar: e.rar, captura: e.captura,
    };
  }

  // Recarrega tudo do banco (na abertura e de hora em hora)
  carregar(banco, dias = 21) {
    const desde = Date.now() - dias * 864e5;
    this.pontos = new Map(); this.idsVenda = new Set(); this.total = 0;
    for (const v of banco.vendasParaModelo(desde)) this.adicionarVenda(v);
    this.falhas = new Map();
    for (const a of banco.naoVendidosParaModelo(desde)) {
      if (a.especie == null || !(a.preco > 0)) continue;
      const e = infoEspecie(a.especie);
      Modelo.pushMapa(this.falhas, {
        especie: a.especie, moeda: a.moeda === 'orb' ? 'orb' : 'gold', shiny: a.shiny ? 1 : 0, lp: LN(a.preco), preco: a.preco,
        nota: a.nota, ln: a.nivel ? LN(a.nivel) : null, p: a.p, tm: a.tm ? 1 : 0, aoe: a.aoe ? 1 : 0, refino: a.refino || 0,
        iv: a.ivPrin ?? null, em: a.ultimoVisto, idadeH: (a.fim - a.criadoEm) / 3600e3,
        hunt: e.hunt, bst: e.bst, rar: e.rar, captura: e.captura,
      });
    }
    this.carregadoEm = Date.now();
  }

  adicionarVenda(v) {
    if (v.idJogo != null) { if (this.idsVenda.has(v.idJogo)) return; this.idsVenda.add(v.idJogo); }
    const pt = Modelo.pontoDeVenda(v);
    if (!pt) return;
    Modelo.pushMapa(this.pontos, pt);
    this.total++;
    if (this.total > MAX_PONTOS) { // tira as mais antigas da espécie maior
      let maior = null; for (const [k, l] of this.pontos) if (!maior || l.length > this.pontos.get(maior).length) maior = k;
      const l = this.pontos.get(maior); l.splice(0, Math.ceil(l.length / 10)); this.total = [...this.pontos.values()].reduce((t, x) => t + x.length, 0);
    }
  }

  // Distância ao quadrado entre o alvo e um ponto (quanto menor, mais parecido)
  distancia(a, b, agora) {
    let d = 0;
    if (a.nota != null && b.nota != null) d += ((a.nota - b.nota) / 0.25) ** 2; else d += 1;
    if (a.ln != null && b.ln != null) d += ((a.ln - b.ln) / 0.35) ** 2; else d += 1;
    if (a.p != null && b.p != null) d += ((a.p - b.p) * 0.9) ** 2;
    d += (a.tm !== b.tm ? 4 : 0) + (a.aoe !== b.aoe ? 4 : 0);
    d += ((a.refino - b.refino) / 2) ** 2;
    if (a.iv != null && b.iv != null) d += ((a.iv - b.iv) / 9) ** 2;
    d += ((agora - b.em) / 864e5 / 10) ** 2; // venda antiga vale menos
    if (a.especie !== b.especie) {
      d += 5;
      d += ((a.hunt - b.hunt) / 0.25) ** 2 + ((a.bst - b.bst) / 60) ** 2 + ((a.rar - b.rar) / 0.3) ** 2;
      if (a.captura !== b.captura) d += 4;
    }
    return d;
  }

  // Pontos da espécie com nota perto da do alvo (lista ordenada por nota + busca binária: rápido mesmo com milhares de vendas)
  static candidatos(lista, nota) {
    if (!lista || !lista.length) return [];
    if (lista._sujo !== false) { lista.sort((a, b) => (a.nota ?? -99) - (b.nota ?? -99)); lista._sujo = false; }
    if (nota == null) return lista;
    const lo = nota - 0.9, hi = nota + 0.9; // além disso a distância já passa do limite
    let a = 0, b = lista.length;
    while (a < b) { const m = (a + b) >> 1; if ((lista[m].nota ?? -99) < lo) a = m + 1; else b = m; }
    const out = [];
    for (let i = 0; i < lista.length && (lista[i].nota == null); i++) out.push(lista[i]); // sem nota (CSV antigo)
    for (let i = a; i < lista.length && (lista[i].nota ?? -99) <= hi; i++) out.push(lista[i]);
    return out;
  }

  vizinhos(alvo, mapa, agora, comOutras = true) {
    const mesma = [], outras = [];
    const listas = [Modelo.candidatos(mapa.get(alvo.especie), alvo.nota)];
    if (comOutras) for (const id of similares(alvo.especie)) if (mapa.has(id)) listas.push(Modelo.candidatos(mapa.get(id), alvo.nota));
    for (const lista of listas) for (const b of lista) {
      if (b.moeda !== alvo.moeda || b.shiny !== alvo.shiny) continue;
      const d = this.distancia(alvo, b, agora);
      if (d > 14) continue;
      const w = Math.exp(-d / 2);
      if (w < 1e-4) continue;
      (b.especie === alvo.especie ? mesma : outras).push({ b, w });
    }
    // Só os K mais parecidos de cada grupo (deixa o cálculo leve mesmo com muitas vendas)
    const K = 300;
    const topo = (l) => {
      if (l.length <= K) return l;
      // Acha um corte de peso por amostra (sem ordenar tudo) e fica com os acima dele
      const passo = Math.max(1, Math.floor(l.length / 2000));
      const amostra = []; for (let i = 0; i < l.length; i += passo) amostra.push(l[i].w);
      amostra.sort((a, b) => b - a);
      const corte = amostra[Math.min(amostra.length - 1, Math.floor(amostra.length * K / l.length))];
      const r = l.filter(x => x.w >= corte);
      return r.length > K * 1.5 ? r.sort((x, y) => y.w - x.w).slice(0, K) : r;
    };
    return { mesma: topo(mesma), outras: topo(outras) };
  }

  // Estima preço, faixa que vende, prazo e chance de vender. alvo: {especie, moeda, shiny, nota, nivel, p, tm, aoe, refino, ivs}
  estimar(alvoBruto, { dias = 2, cache = null } = {}) {
    if (cache) {
      // Pokemon quase iguais dão a mesma estimativa: reaproveita dentro de uma mesma rodada
      const iv = alvoBruto.ivPrin ?? ivPrincipal(alvoBruto.especie, alvoBruto.ivs);
      const k = [alvoBruto.especie, alvoBruto.moeda, alvoBruto.shiny ? 1 : 0, alvoBruto.nota != null ? Math.round(alvoBruto.nota * 20) : '',
        alvoBruto.nivel ? Math.round(LN(alvoBruto.nivel) * 10) : '', alvoBruto.p ?? '', alvoBruto.tm ? 1 : 0, alvoBruto.aoe ? 1 : 0,
        alvoBruto.refino || 0, iv != null ? Math.round(iv / 4) : '', dias].join('|');
      if (cache.has(k)) return cache.get(k);
      const r = this.estimar(alvoBruto, { dias });
      cache.set(k, r);
      return r;
    }
    const agora = Date.now();
    const e = infoEspecie(alvoBruto.especie);
    const alvo = {
      especie: alvoBruto.especie, moeda: alvoBruto.moeda === 'orb' ? 'orb' : 'gold', shiny: alvoBruto.shiny ? 1 : 0,
      nota: alvoBruto.nota ?? null, ln: alvoBruto.nivel ? LN(alvoBruto.nivel) : null, p: alvoBruto.p ?? null,
      tm: alvoBruto.tm ? 1 : 0, aoe: alvoBruto.aoe ? 1 : 0, refino: alvoBruto.refino || 0,
      iv: alvoBruto.ivPrin ?? ivPrincipal(alvoBruto.especie, alvoBruto.ivs),
      hunt: e.hunt, bst: e.bst, rar: e.rar, captura: e.captura,
    };
    const soMesma = this.vizinhos(alvo, this.pontos, agora, false);
    const neffRapido = (() => { const l = soMesma.mesma; const s = l.reduce((t, x) => t + x.w, 0), s2 = l.reduce((t, x) => t + x.w * x.w, 0); return s2 ? s * s / s2 : 0; })();
    const vs = neffRapido >= 5 ? soMesma : this.vizinhos(alvo, this.pontos, agora, true);
    const neffDe = (l) => { const s = l.reduce((t, x) => t + x.w, 0), s2 = l.reduce((t, x) => t + x.w * x.w, 0); return s2 ? s * s / s2 : 0; };
    const neffMesma = neffDe(vs.mesma);
    // Com base boa da espécie, usa só ela. Senão, completa com espécies parecidas.
    const usados = neffMesma >= 5 ? vs.mesma : vs.mesma.concat(vs.outras);
    const neff = neffDe(usados);
    if (!usados.length || neff < 1.5) return null;

    const lps = usados.map(x => ({ v: x.b.lp, w: x.w }));
    const centro = Math.exp(quantil(lps, 0.5));
    const faixaMin = Math.exp(quantil(lps, 0.25));
    const faixaMax = Math.exp(quantil(lps, 0.75));
    const tempos = usados.filter(x => x.b.tempoH != null).map(x => ({ v: x.b.tempoH, w: x.w }));
    const tempoMedianoH = tempos.length ? quantil(tempos, 0.5) : null;

    // Anúncios que não venderam, perto do alvo
    const vf = this.vizinhos(alvo, this.falhas, agora, neffMesma < 5);
    const falhas = neffMesma >= 5 ? vf.mesma : vf.mesma.concat(vf.outras);
    const horizonteH = dias * 24;

    // Chance de vender no preço x em até N dias
    const chance = (x) => {
      const lx = LN(x);
      let sim = 0, nao = 0;
      for (const { b, w } of usados) {
        const k = w * Math.exp(-(((b.lp - lx) / 0.18) ** 2) / 2);
        if (b.tempoH == null || b.tempoH <= horizonteH) sim += k; else nao += k;
        // Quem vendeu bem mais caro que x também teria vendido em x
        if (b.lp > lx + 0.18) sim += w * 0.3;
      }
      for (const { b, w } of falhas) {
        if (b.idadeH < horizonteH) continue;
        // Não vendeu nesse preço ou acima: conta contra x se x estiver perto ou acima
        if (b.lp <= lx + 0.18) nao += w * Math.exp(-(((Math.max(0, b.lp - lx)) / 0.18) ** 2) / 2);
      }
      // Prior: abaixo do centro vende fácil, acima vende menos (força 2)
      const prior = 1 / (1 + Math.exp((lx - LN(centro)) / 0.12));
      return (sim + 2 * prior) / (sim + nao + 2);
    };

    const mesmaEspecie = neffMesma / Math.max(1e-9, neff);
    let confianca = 'baixa';
    if (neffMesma >= 8) confianca = 'alta';
    else if (neffMesma >= 3) confianca = 'média';

    // Preço a partir do qual demora: onde a chance cai abaixo de 35%
    let demoraAcima = null;
    for (let f = 0.8; f <= 2.5; f += 0.05) { if (chance(centro * f) < 0.35) { demoraAcima = centro * f; break; } }

    return {
      centro, faixaMin, faixaMax, tempoMedianoH, chance, demoraAcima, dias,
      neff, neffMesma, mesmaEspecie, confianca, nVendas: usados.length, nFalhas: falhas.length,
    };
  }
}

// Nota de oportunidade (0 a 10): junta lucro esperado sobre o preço, chance de vender e confiança do modelo.
// Margem esperada de 25% ~ 4, 50% ~ 6,3, 100% ~ 8,6 (com chance 100% e confiança alta).
function notaOportunidade({ margemEsperada, chance, confianca }) {
  if (!(margemEsperada > 0)) return 0;
  const base = 1 - Math.exp(-margemEsperada / 0.5);
  const fConf = confianca === 'alta' ? 1 : confianca === 'média' ? 0.85 : 0.6;
  return Math.round(Math.min(10, 10 * base * Math.sqrt(Math.max(0, chance)) * fConf) * 10) / 10;
}

// Nota de oportunidade para item comprado em ouro e vendido em gema: quanto menos ouro por gema
// (comparado à referência) e quanto mais vende por hora, melhor.
function notaItem({ ouroPorGema, referencia, porHora }) {
  if (!ouroPorGema || !referencia) return null;
  const custo = Math.max(0, Math.min(1, (referencia * 1.5 - ouroPorGema) / (referencia * 0.8))); // 0,7×ref ou menos = 1; 1,5×ref = 0
  const liquidez = Math.min(1, Math.log10(1 + (porHora || 0)) / 2); // 100 por hora = 1
  return Math.round(10 * custo * (0.4 + 0.6 * liquidez) * 10) / 10;
}

module.exports = { Modelo, notaOportunidade, notaItem, infoEspecie, ivPrincipal, ESPECIES };
