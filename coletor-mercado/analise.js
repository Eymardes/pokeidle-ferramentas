// Cálculos puros: taxa do Mercado, comparáveis, preço justo e flip.
// Sem Electron aqui, para dar para testar com o Node puro.

// Taxa de venda de pokemon em Gemas, por faixa (como o imposto de renda):
// 13% sobre a parte até 500, 10% sobre a parte de 501 a 5.000, 7,5% sobre o que passar de 5.000.
// Se o jogo cobrar a taxa da faixa sobre o valor inteiro, troque cfg.taxaPorFaixa para false.
function taxaVenda(preco, porFaixa = true) {
  if (!porFaixa) return preco * (preco <= 500 ? 0.13 : preco <= 5000 ? 0.10 : 0.075);
  let t = Math.min(preco, 500) * 0.13;
  if (preco > 500) t += (Math.min(preco, 5000) - 500) * 0.10;
  if (preco > 5000) t += (preco - 5000) * 0.075;
  return t;
}

function mediana(v) {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Transforma uma linha do Mercado num registro simples
function normalizar(linha, agora = Date.now()) {
  const f = linha.ficha || {};
  return {
    id: linha.id,
    pokemonId: linha.pokemonId ?? f.id ?? null,
    especie: f.speciesId ?? null,
    nome: f.nome ?? '?',
    shiny: f.shiny ? 1 : 0,
    p: f.potencia ?? null,
    nota: f.nota ?? null,
    nivel: f.level ?? null,
    quality: f.quality ?? null,
    ivTotal: f.ivTotal ?? null,
    tm: f.tmElemental || '',
    aoe: f.tmAoe ? 1 : 0,
    refino: f.refinoTotal ?? 0,
    poder: f.poder ?? null,
    preco: linha.preco,
    moeda: linha.moeda,
    tipo: linha.tipo,
    qtd: linha.qtd ?? 1,
    vendedor: linha.vendedor ?? '',
    vendedorId: linha.vendedorId ?? null,
    dias: linha.dias ?? null,
    criadoEm: linha.criadoEm ?? null,
    compravelEm: linha.compravelEm ?? null,
    expiraEm: linha.expiraEm ?? null,
    estado: linha.estado || 'aberto',
    ivs: f.ivs || null,
    vistoEm: agora,
  };
}

// Degraus de busca: começa apertado e afrouxa se a amostra for pequena.
const DEGRAUS = [
  { nota: 0.10, nivel: 1.25, p: 0, refino: 1 },
  { nota: 0.20, nivel: 1.6, p: 0, refino: 2 },
  { nota: 0.35, nivel: 2.5, p: 1, refino: 3 },
];

function parecido(a, b, d) {
  if (a.especie !== b.especie || a.shiny !== b.shiny || a.tm !== b.tm || a.aoe !== b.aoe) return false;
  if (a.p != null && b.p != null && Math.abs(a.p - b.p) > d.p) return false;
  if (a.nota != null && b.nota != null && Math.abs(a.nota - b.nota) > d.nota) return false;
  if (a.nivel && b.nivel && Math.max(a.nivel, b.nivel) / Math.min(a.nivel, b.nivel) > d.nivel) return false;
  if (Math.abs((a.refino || 0) - (b.refino || 0)) > d.refino) return false;
  return true;
}

// Avalia um anúncio contra a lista de registros do banco (mesma espécie).
// Cada registro tem estado: 'aberto' (ainda à venda), 'sumiu' (provável venda) ou 'expirou'.
function avaliar(alvo, registros, cfg) {
  const agora = cfg.agora ?? Date.now();
  const janelaVendas = (cfg.diasVendas ?? 14) * 864e5;
  let abertos = [], vendidos = [], degrau = null;
  for (const d of DEGRAUS) {
    const comps = registros.filter(o => o.id !== alvo.id && o.moeda === alvo.moeda && o.preco > 0 && parecido(alvo, o, d));
    abertos = comps.filter(o => o.estado === 'aberto' && o.vendedorId !== alvo.vendedorId);
    vendidos = comps.filter(o => o.estado === 'sumiu' && agora - (o.sumiuEm || 0) < janelaVendas);
    degrau = d;
    if (abertos.length + vendidos.length >= cfg.amostraMin) break;
  }
  const precosAbertos = abertos.map(o => o.preco);
  const menorAberto = precosAbertos.length ? Math.min(...precosAbertos) : null;
  const medAbertos = mediana(precosAbertos);
  const medVendidos = vendidos.length >= 2 ? mediana(vendidos.map(o => o.preco)) : null;

  // Preço de revenda conservador: para vender rápido você precisa ficar abaixo do
  // anúncio parecido mais barato. Nunca acima da mediana dos anúncios, nem das vendas.
  const candidatos = [];
  if (menorAberto != null) candidatos.push(menorAberto - 1);
  if (medAbertos != null) candidatos.push(medAbertos);
  if (medVendidos != null) candidatos.push(medVendidos);
  const revenda = candidatos.length ? Math.max(0, Math.floor(Math.min(...candidatos))) : null;

  // Em gema: taxa do pokemon por faixa e diária convertida em gemas. Em ouro: 15% de taxa e diária em ouro.
  const emGema = alvo.moeda === 'orb';
  const diaria = (cfg.diariaOuro ?? 100000) * (cfg.diasRevenda ?? 1) / (emGema ? (cfg.ouroPorGema || 6e6) : 1);
  const taxa = revenda != null ? (emGema ? taxaVenda(revenda, cfg.taxaPorFaixa !== false) : revenda * 0.15) : null;
  const lucro = revenda != null ? revenda - taxa - diaria - alvo.preco : null;
  const margem = lucro != null && alvo.preco > 0 ? lucro / alvo.preco : null;
  const amostra = abertos.length + vendidos.length;
  const lucroMin = emGema ? cfg.lucroMin : (cfg.lucroMinOuro ?? 5e6);
  const precoMax = emGema ? cfg.precoMax : (cfg.precoMaxOuro ?? 0);

  const motivos = [];
  if (amostra < cfg.amostraMin) motivos.push(`amostra ${amostra} < ${cfg.amostraMin}`);
  if (margem == null || margem < cfg.margemMin) motivos.push('margem baixa');
  if (lucro == null || lucro < lucroMin) motivos.push('lucro baixo');
  if (precoMax && alvo.preco > precoMax) motivos.push('acima do preço máximo');
  if (alvo.tipo !== 'pokemon') motivos.push('não é pokemon');

  return {
    amostra, abertos: abertos.length, vendidos: vendidos.length,
    menorAberto, medAbertos, medVendidos, revenda,
    taxa: taxa != null ? Math.round(taxa) : null,
    lucro: lucro != null ? Math.round(lucro) : null,
    margem, degrau, flip: motivos.length === 0, motivos,
  };
}

module.exports = { taxaVenda, mediana, normalizar, avaliar, parecido, DEGRAUS };
