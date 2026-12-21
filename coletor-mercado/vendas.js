// Lê o CSV "tabela de preços" exportado pelo jogo (separador ;, vírgula decimal).
// Colunas: Data;Tipo;Item;Quantidade;Moeda;Valor total;Valor unitário;Vendedor;Comprador;Nível;Shiny;Nota;IV total;Potência;Qualidade

// Pessoa vendendo para a própria conta secundária (ex.: Fulano -> Fulano2, FulanoAlt):
// não é preço de mercado, é só passagem de gemas. Fica fora das contas.
function pareceMesmaPessoa(a, b) {
  const n = (s) => String(s || '').toLowerCase().replace(/alt/g, '').replace(/[^a-z]/g, '');
  const x = n(a), y = n(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [curto, longo] = x.length <= y.length ? [x, y] : [y, x];
  return curto.length >= 4 && longo.startsWith(curto);
}

const num = (s) => { if (s == null || s === '') return null; const v = Number(String(s).replace(/\./g, '').replace(',', '.')); return Number.isFinite(v) ? v : null; };
const numDec = (s) => { if (s == null || s === '') return null; const v = Number(String(s).replace(',', '.')); return Number.isFinite(v) ? v : null; };

function lerCsvVendas(texto) {
  const linhas = texto.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  if (!linhas.length) return [];
  const cab = linhas[0].split(';').map(c => c.trim().toLowerCase());
  const col = (nome) => cab.findIndex(c => c.startsWith(nome));
  const ix = { data: col('data'), tipo: col('tipo'), item: col('item'), qtd: col('quantidade'), moeda: col('moeda'), total: col('valor total'),
    unit: col('valor unit'), vend: col('vendedor'), comp: col('comprador'), nivel: col('nível') >= 0 ? col('nível') : col('nivel'),
    shiny: col('shiny'), nota: col('nota'), iv: col('iv total'), p: col('potência') >= 0 ? col('potência') : col('potencia'), q: col('qualidade') };
  if (ix.data < 0 || ix.item < 0 || ix.moeda < 0 || ix.unit < 0) throw new Error('Não parece o CSV de vendas do jogo (faltam colunas Data/Item/Moeda/Valor unitário).');
  const out = [];
  const vistas = new Map(); // a mesma venda repetida no mesmo minuto conta como outra venda (ocorrência 0, 1, 2…)
  for (const l of linhas.slice(1)) {
    const c = l.split(';');
    const em = new Date(String(c[ix.data]).trim().replace(' ', 'T')).getTime(); // hora local do PC, igual ao jogo mostra
    if (!Number.isFinite(em)) continue;
    const tipo = /poke/i.test(c[ix.tipo]) ? 'Pokemon' : 'Item';
    const item = String(c[ix.item] || '').trim();
    const moedaTxt = String(c[ix.moeda] || '').toLowerCase();
    const moeda = moedaTxt.startsWith('gem') || moedaTxt === 'orb' ? 'orb' : 'gold';
    const shinyTxt = String(c[ix.shiny] ?? '').trim().toLowerCase();
    out.push({
      em, tipo, item, nome: tipo === 'Pokemon' ? item.replace(/\s+Nv\s*\d+$/i, '') : item,
      qtd: num(c[ix.qtd]) || 1, moeda, total: num(c[ix.total]), unitario: num(c[ix.unit]),
      vendedor: c[ix.vend] ?? '', comprador: c[ix.comp] ?? '',
      nivel: num(c[ix.nivel]), shiny: ['sim', 'yes', 'true', '1', 'shiny', '✨'].includes(shinyTxt) ? 1 : 0,
      nota: numDec(c[ix.nota]), ivTotal: num(c[ix.iv]), p: num(c[ix.p]), quality: numDec(c[ix.q]),
      mesmaPessoa: pareceMesmaPessoa(c[ix.vend], c[ix.comp]) ? 1 : 0,
    });
    const v = out[out.length - 1];
    const chave = [v.em, v.item, v.qtd, v.moeda, v.total, v.vendedor, v.comprador].join('|');
    v.ocorrencia = vistas.get(chave) || 0;
    vistas.set(chave, v.ocorrencia + 1);
  }
  return out;
}

module.exports = { lerCsvVendas, pareceMesmaPessoa };
