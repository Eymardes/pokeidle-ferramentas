// Banco local (SQLite embutido no Node/Electron, sem instalar nada).
const { DatabaseSync } = require('node:sqlite');
const { pareceMesmaPessoa } = require('./vendas');
const { ivPrincipal, ESPECIES } = require('./modelo');

// Nome -> id da espécie (para as vendas do CSV, que não trazem o id)
const ESPECIE_POR_NOME = new Map([...ESPECIES].map(([id, e]) => [e.nome.toLowerCase(), id]));

// Se o CSV e a leitura do jogo cobrem o mesmo período, vale só a do jogo (não conta a mesma venda duas vezes)
const SEM_DUPLICAR = `AND NOT (COALESCE(origem, '') != 'jogo' AND em >= COALESCE((SELECT MIN(em) FROM vendas WHERE origem = 'jogo'), 9e15))`;

function med(v) { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); const k = Math.floor(s.length / 2); return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; }

const COLUNAS = ['id', 'pokemonId', 'especie', 'nome', 'shiny', 'p', 'nota', 'nivel', 'quality', 'ivTotal', 'tm', 'aoe',
  'refino', 'poder', 'preco', 'moeda', 'tipo', 'qtd', 'vendedor', 'vendedorId', 'dias', 'criadoEm', 'compravelEm', 'expiraEm'];

class Banco {
  constructor(arquivo) {
    this.db = new DatabaseSync(arquivo);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS anuncios (
        id INTEGER PRIMARY KEY, pokemonId INTEGER, especie INTEGER, nome TEXT, shiny INTEGER, p INTEGER,
        nota REAL, nivel INTEGER, quality REAL, ivTotal INTEGER, tm TEXT, aoe INTEGER, refino INTEGER, poder INTEGER,
        preco INTEGER, moeda TEXT, tipo TEXT, qtd INTEGER, vendedor TEXT, vendedorId INTEGER, dias INTEGER,
        criadoEm INTEGER, compravelEm INTEGER, expiraEm INTEGER,
        primeiroVisto INTEGER, ultimoVisto INTEGER,
        estado TEXT DEFAULT 'aberto',   -- aberto | sumiu (provável venda) | expirou
        sumiuEm INTEGER, ficha TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_especie ON anuncios(especie, shiny, moeda);
      CREATE INDEX IF NOT EXISTS ix_estado ON anuncios(estado, ultimoVisto);
      CREATE TABLE IF NOT EXISTS precos (anuncioId INTEGER, preco INTEGER, vistoEm INTEGER);
      CREATE INDEX IF NOT EXISTS ix_precos ON precos(anuncioId);
      CREATE TABLE IF NOT EXISTS alertas (
        anuncioId INTEGER PRIMARY KEY, em INTEGER, nome TEXT, nivel INTEGER, p INTEGER, nota REAL, shiny INTEGER, tm TEXT,
        preco INTEGER, revenda INTEGER, lucro INTEGER, margem REAL, amostra INTEGER, vendedor TEXT, compravelEm INTEGER, moeda TEXT DEFAULT 'orb'
      );
      CREATE TABLE IF NOT EXISTS vendas (
        em INTEGER, tipo TEXT, item TEXT, nome TEXT, qtd INTEGER, moeda TEXT, total REAL, unitario REAL,
        vendedor TEXT, comprador TEXT, nivel INTEGER, shiny INTEGER, nota REAL, ivTotal INTEGER, p INTEGER, quality REAL,
        mesmaPessoa INTEGER, origem TEXT, ocorrencia INTEGER,
        UNIQUE (em, item, qtd, moeda, total, vendedor, comprador, ocorrencia)
      );
      CREATE INDEX IF NOT EXISTS ix_vendas ON vendas(nome, moeda, em);
      CREATE TABLE IF NOT EXISTS varreduras (id INTEGER PRIMARY KEY AUTOINCREMENT, tipo TEXT, inicio INTEGER, fim INTEGER, paginas INTEGER, completa INTEGER);
    `);
    // Versões antigas do banco: alerta sem moeda (eram todos em gema)
    const colsAlerta = this.db.prepare(`PRAGMA table_info(alertas)`).all().map(c => c.name);
    if (!colsAlerta.includes('moeda')) this.db.exec(`ALTER TABLE alertas ADD COLUMN moeda TEXT DEFAULT 'orb'`);
    for (const [c, t] of [['faixaMin', 'REAL'], ['faixaMax', 'REAL'], ['tempoH', 'REAL'], ['chance', 'REAL'], ['confianca', 'TEXT'],
      ['lucroEsperado', 'REAL'], ['demoraAcima', 'REAL'], ['dias', 'INTEGER'], ['notaOport', 'REAL']]) {
      if (!colsAlerta.includes(c)) this.db.exec(`ALTER TABLE alertas ADD COLUMN ${c} ${t}`);
    }
    // Vendas lidas do jogo: id da venda e dados da ficha (colunas novas em bancos antigos)
    const colsVenda = this.db.prepare(`PRAGMA table_info(vendas)`).all().map(c => c.name);
    for (const [c, t] of [['idJogo', 'INTEGER'], ['especie', 'INTEGER'], ['tm', 'TEXT'], ['aoe', 'INTEGER'], ['refino', 'INTEGER'],
      ['listadoEm', 'INTEGER'], ['ivPrin', 'INTEGER']]) {
      if (!colsVenda.includes(c)) this.db.exec(`ALTER TABLE vendas ADD COLUMN ${c} ${t}`);
    }
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_vendas_jogo ON vendas(idJogo) WHERE idJogo IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ix_vendas_especie ON vendas(especie, moeda, em);
      CREATE INDEX IF NOT EXISTS ix_vendas_em ON vendas(em);
      CREATE INDEX IF NOT EXISTS ix_anuncio_vendedor ON anuncios(especie, nivel, vendedor COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS ix_anuncio_pokemon ON anuncios(pokemonId);`);
    this.stBusca = this.db.prepare('SELECT id, preco, moeda, estado FROM anuncios WHERE id = ?');
    this.stMoeda = this.db.prepare('UPDATE anuncios SET moeda = ? WHERE id = ?');
    // O mesmo pokemon anunciado de novo (o vendedor tirou e pôs outra vez, com outro id): o anúncio antigo não existe mais
    this.stRetira = this.db.prepare(`UPDATE anuncios SET estado = 'retirado', sumiuEm = ? WHERE pokemonId = ? AND id != ? AND estado IN ('aberto', 'sumiu')`);
    this.consertarMoedasEditadas();
    this.retirarReanunciados();
    // Venda do histórico que bate com um anúncio: mesmo vendedor e mesma ficha (espécie, shiny, nível, P, nota).
    // A moeda não precisa bater: se o pokemon foi vendido, o anúncio dele saiu da loja em qualquer moeda.
    this.stCasaVenda = this.db.prepare(`SELECT id FROM anuncios INDEXED BY ix_anuncio_vendedor WHERE estado IN ('aberto', 'sumiu') AND especie = ? AND shiny = ?
      AND nivel = ? AND p IS ? AND ((nota IS NULL AND ? IS NULL) OR ABS(nota - ?) < 0.0005) AND vendedor = ? COLLATE NOCASE
      ORDER BY (estado = 'aberto') DESC, (moeda = ?) DESC, ABS(preco - ?) LIMIT 1`);
    this.stMarcaVendido = this.db.prepare(`UPDATE anuncios SET estado = 'vendido', sumiuEm = ? WHERE id = ?`);
    this.stInsere = this.db.prepare(`INSERT INTO anuncios (${COLUNAS.join(',')}, primeiroVisto, ultimoVisto, estado, ficha)
      VALUES (${COLUNAS.map(() => '?').join(',')}, ?, ?, 'aberto', ?)`);
    this.stAtualiza = this.db.prepare(`UPDATE anuncios SET preco = ?, dias = ?, expiraEm = ?, compravelEm = ?, ultimoVisto = ?,
      estado = 'aberto', sumiuEm = NULL WHERE id = ?`);
    this.stPreco = this.db.prepare('INSERT INTO precos (anuncioId, preco, vistoEm) VALUES (?, ?, ?)');
  }

  // Versões antigas não trocavam a moeda quando o vendedor editava o anúncio. Conserta os casos claros: o preço pulou
  // de milhões (ouro) para menos de 100 mil (gema), ou o contrário. Os demais se corrigem quando o anúncio é lido de novo.
  // Os flips avisados desses anúncios foram calculados na moeda errada e saem da lista.
  consertarMoedasEditadas() {
    const r1 = this.db.prepare(`SELECT id FROM anuncios a WHERE moeda != 'orb' AND preco < 100000
      AND EXISTS (SELECT 1 FROM precos p WHERE p.anuncioId = a.id AND p.preco >= 1000000)`).all().map(r => r.id);
    const r2 = this.db.prepare(`SELECT id FROM anuncios a WHERE moeda = 'orb' AND preco >= 1000000 AND preco < 1e13
      AND EXISTS (SELECT 1 FROM precos p WHERE p.anuncioId = a.id AND p.preco < 100000)`).all().map(r => r.id);
    if (!r1.length && !r2.length) return 0;
    this.db.exec('BEGIN');
    try {
      for (const id of r1) { this.db.prepare(`UPDATE anuncios SET moeda = 'orb' WHERE id = ?`).run(id); this.db.prepare('DELETE FROM alertas WHERE anuncioId = ?').run(id); }
      for (const id of r2) { this.db.prepare(`UPDATE anuncios SET moeda = 'gold' WHERE id = ?`).run(id); this.db.prepare('DELETE FROM alertas WHERE anuncioId = ?').run(id); }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.moedasConsertadas = r1.length + r2.length;
    return this.moedasConsertadas;
  }

  // Pokemon com mais de um anúncio aberto: fica só o mais novo (os outros foram retirados e anunciados de novo)
  retirarReanunciados() {
    const r = this.db.prepare(`UPDATE anuncios SET estado = 'retirado', sumiuEm = COALESCE(
        (SELECT MIN(b.criadoEm) FROM anuncios b WHERE b.pokemonId = anuncios.pokemonId AND b.criadoEm > anuncios.criadoEm), ?)
      WHERE estado IN ('aberto', 'sumiu') AND pokemonId IS NOT NULL AND EXISTS (SELECT 1 FROM anuncios b
        WHERE b.pokemonId = anuncios.pokemonId AND b.id != anuncios.id AND b.estado = 'aberto' AND COALESCE(b.criadoEm, 0) > COALESCE(anuncios.criadoEm, 0))`).run(Date.now());
    this.reanunciadosRetirados = Number(r.changes);
    return this.reanunciadosRetirados;
  }

  // Grava um anúncio. Devolve 'novo', 'preco' (mudou de preço) ou 'igual'.
  gravar(reg, fichaJson) {
    const ant = this.stBusca.get(reg.id);
    if (!ant) {
      this.stInsere.run(...COLUNAS.map(c => reg[c] ?? null), reg.vistoEm, reg.vistoEm, fichaJson ?? null);
      this.stPreco.run(reg.id, reg.preco, reg.vistoEm);
      if (reg.pokemonId != null) this.stRetira.run(reg.vistoEm, reg.pokemonId, reg.id);
      return 'novo';
    }
    // Já casado com uma venda do histórico (ou trocado por um anúncio novo do mesmo pokemon):
    // uma página lida antes disso não reabre o anúncio
    if (ant.estado === 'vendido' || ant.estado === 'retirado') return 'igual';
    this.stAtualiza.run(reg.preco, reg.dias ?? null, reg.expiraEm ?? null, reg.compravelEm ?? null, reg.vistoEm, reg.id);
    // O vendedor pode editar o anúncio e trocar a moeda (ex.: 1 bilhão de ouro -> 600 gemas): vale a moeda de agora
    const trocouMoeda = reg.moeda != null && ant.moeda !== reg.moeda;
    if (trocouMoeda) this.stMoeda.run(reg.moeda, reg.id);
    if (ant.preco !== reg.preco || trocouMoeda) { this.stPreco.run(reg.id, reg.preco, reg.vistoEm); return 'preco'; }
    return 'igual';
  }

  // Depois de uma leitura completa: o que estava aberto e não apareceu some do mercado.
  // Antes do prazo = provável venda (ou cancelamento); depois do prazo = expirou.
  fecharAusentes({ desde, agora, especie = null, moeda = null }) {
    let filtro = '';
    const args = [];
    if (especie != null) { filtro += ' AND especie = ?'; args.push(especie); }
    if (moeda != null) { filtro += ' AND moeda = ?'; args.push(moeda); }
    const r1 = this.db.prepare(`UPDATE anuncios SET estado = 'expirou', sumiuEm = ? WHERE estado = 'aberto' AND ultimoVisto < ? AND expiraEm <= ?${filtro}`)
      .run(agora, desde, agora, ...args);
    const r2 = this.db.prepare(`UPDATE anuncios SET estado = 'sumiu', sumiuEm = ? WHERE estado = 'aberto' AND ultimoVisto < ?${filtro}`)
      .run(agora, desde, ...args);
    return { expirados: Number(r1.changes), sumidos: Number(r2.changes) };
  }

  // Marca como expirado o que passou do prazo (não precisa de leitura)
  expirarVencidos(agora) {
    this.db.prepare(`UPDATE anuncios SET estado = 'expirou', sumiuEm = expiraEm WHERE estado = 'aberto' AND expiraEm <= ?`).run(agora);
  }

  registrosDaEspecie(especie, shiny, moeda = 'orb') {
    const lista = this.db.prepare(`SELECT id, especie, shiny, p, nota, nivel, tm, aoe, refino, preco, moeda, vendedorId, estado, sumiuEm
      FROM anuncios WHERE especie = ? AND shiny = ? AND estado NOT IN ('expirou', 'vendido', 'retirado')`).all(especie, shiny);
    // ('vendido' fica de fora porque a venda de verdade já entra logo abaixo; não conta duas vezes)
    // Vendas de verdade (histórico do jogo) da mesma espécie, pelo nome; troca entre contas da mesma pessoa fica de fora
    const nomes = this.db.prepare(`SELECT DISTINCT nome FROM anuncios WHERE especie = ?`).all(especie).map(r => r.nome);
    if (nomes.length) {
      const vendas = this.db.prepare(`SELECT rowid, nome, p, nota, nivel, shiny, unitario, em, tm, aoe, refino FROM vendas
        WHERE tipo = 'Pokemon' AND moeda = ? AND mesmaPessoa = 0 AND shiny = ? ${SEM_DUPLICAR}
          AND (especie = ? OR (especie IS NULL AND nome IN (${nomes.map(() => '?').join(',')})))`)
        .all(moeda === 'orb' ? 'orb' : 'gold', shiny, especie, ...nomes);
      for (const v of vendas) lista.push({ id: -v.rowid, especie, shiny: v.shiny, p: v.p, nota: v.nota, nivel: v.nivel, tm: v.tm || '', aoe: v.aoe || 0, refino: v.refino || 0,
        preco: v.unitario, moeda, vendedorId: null, estado: 'sumiu', sumiuEm: v.em, venda: true });
    }
    return lista;
  }

  // Grava vendas concluídas (do CSV exportado pelo jogo ou, no futuro, lidas direto do jogo)
  gravarVendas(vendas, origem) {
    const st = this.db.prepare(`INSERT OR IGNORE INTO vendas (em, tipo, item, nome, qtd, moeda, total, unitario, vendedor, comprador,
      nivel, shiny, nota, ivTotal, p, quality, mesmaPessoa, origem, ocorrencia, especie) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    let novas = 0;
    this.db.exec('BEGIN');
    try {
      for (const v of vendas) {
        const r = st.run(v.em, v.tipo, v.item, v.nome, v.qtd, v.moeda, v.total, v.unitario, v.vendedor, v.comprador,
          v.nivel, v.shiny, v.nota, v.ivTotal, v.p, v.quality, v.mesmaPessoa, origem, v.ocorrencia ?? 0,
          v.tipo === 'Pokemon' ? (ESPECIE_POR_NOME.get(String(v.nome).toLowerCase()) ?? null) : null);
        novas += Number(r.changes);
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return novas;
  }

  // Vendas lidas do histórico global do jogo (market.historicoGlobal). Devolve quantas eram novas.
  gravarVendasJogo(linhas) {
    const st = this.db.prepare(`INSERT OR IGNORE INTO vendas (em, tipo, item, nome, qtd, moeda, total, unitario, vendedor, comprador,
      nivel, shiny, nota, ivTotal, p, quality, mesmaPessoa, origem, ocorrencia, idJogo, especie, tm, aoe, refino, listadoEm, ivPrin)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'jogo',?,?,?,?,?,?,?,?)`);
    const novas = [];
    novas.vendidos = []; // ids de anúncios que esta leitura mostrou que foram vendidos
    this.db.exec('BEGIN');
    try {
      for (const l of linhas) {
        if (!l || l.id == null || l.bruto == null) continue;
        const f = l.ficha || null;
        const pokemon = l.tipo === 'pokemon';
        const m = /^(\d+)\s*[×x]\s*(.+)$/.exec(String(l.descricao || '').trim());
        const qtd = pokemon ? 1 : (m ? Number(m[1]) : 1);
        const nome = pokemon ? (f?.nome || String(l.descricao || '').replace(/\s+Nv\s*\d+$/i, '')) : (m ? m[2] : String(l.descricao || ''));
        const r = st.run(l.em, pokemon ? 'Pokemon' : 'Item', l.descricao ?? nome, nome, qtd, l.moeda === 'orb' ? 'orb' : 'gold',
          l.bruto, l.bruto / qtd, l.vendedor ?? '', l.comprador ?? '',
          f?.level ?? null, f?.shiny ? 1 : 0, f?.nota ?? null, f?.ivTotal ?? null, f?.potencia ?? null, f?.quality ?? null,
          pareceMesmaPessoa(l.vendedor, l.comprador) ? 1 : 0,
          l.id, l.id, f?.speciesId ?? null, f?.tmElemental || '', f?.tmAoe ? 1 : 0, f?.refinoTotal ?? 0,
          f?.precoEm ?? null, f ? ivPrincipal(f.speciesId, f.ivs) : null);
        if (Number(r.changes) && pokemon && f) {
          const id = this.casarVenda({ especie: f.speciesId, moeda: l.moeda === 'orb' ? 'orb' : 'gold', shiny: f.shiny ? 1 : 0, nivel: f.level,
            p: f.potencia ?? null, nota: f.nota ?? null, vendedor: l.vendedor ?? '', unitario: l.bruto, em: l.em });
          if (id != null) novas.vendidos.push(id);
        }
        if (Number(r.changes) && pokemon && !pareceMesmaPessoa(l.vendedor, l.comprador)) {
          novas.push({ idJogo: l.id, especie: f?.speciesId ?? null, moeda: l.moeda === 'orb' ? 'orb' : 'gold', shiny: f?.shiny ? 1 : 0,
            unitario: l.bruto, nota: f?.nota ?? null, nivel: f?.level ?? null, p: f?.potencia ?? null, tm: f?.tmElemental || '',
            aoe: f?.tmAoe ? 1 : 0, refino: f?.refinoTotal ?? 0, ivPrin: f ? ivPrincipal(f.speciesId, f.ivs) : null,
            em: l.em, listadoEm: f?.precoEm ?? null });
        } else if (Number(r.changes)) novas.push(null);
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return novas;
  }

  // Uma venda do histórico bate com um anúncio que estava na loja? Marca o anúncio como vendido. Devolve o id ou null.
  casarVenda(v) {
    if (v.especie == null || v.nivel == null || !v.vendedor) return null;
    const a = this.stCasaVenda.get(v.especie, v.shiny, v.nivel, v.p ?? null, v.nota ?? null, v.nota ?? null, v.vendedor, v.moeda, v.unitario ?? 0);
    if (!a) return null;
    this.stMarcaVendido.run(v.em, a.id);
    return a.id;
  }

  // Ao abrir: casa as vendas recentes do histórico com anúncios que ainda constam como abertos (ou sumidos)
  casarVendasRecentes(desde) {
    const vendas = this.db.prepare(`SELECT especie, moeda, shiny, nivel, p, nota, vendedor, unitario, em FROM vendas
      WHERE origem = 'jogo' AND tipo = 'Pokemon' AND especie IS NOT NULL AND em >= ? ORDER BY em`).all(desde);
    let n = 0;
    this.db.exec('BEGIN');
    try { for (const v of vendas) if (this.casarVenda(v) != null) n++; this.db.exec('COMMIT'); }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return n;
  }

  estadosDe(ids) {
    if (!ids.length) return new Map();
    return new Map(this.db.prepare(`SELECT id, estado FROM anuncios WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids).map(r => [r.id, r.estado]));
  }

  // Para a aba "Quanto vale?": vendas concluídas e anúncios abertos de uma espécie (ou forma Mega), com ou sem shiny
  vendasDaEspecie(especie, nome, shiny, limite = 300) {
    return this.db.prepare(`SELECT em, moeda, unitario, nivel, p, nota, tm, refino, ivPrin, vendedor, comprador, mesmaPessoa FROM vendas
      WHERE tipo = 'Pokemon' AND shiny = ? AND (especie = ? OR (especie IS NULL AND nome = ? COLLATE NOCASE)) ${SEM_DUPLICAR}
      ORDER BY em DESC LIMIT ?`).all(shiny, especie, nome, limite);
  }
  abertosDaEspecie(especie, shiny, limite = 300) {
    const linhas = this.db.prepare(`SELECT id, moeda, preco, nivel, p, nota, tm, refino, vendedor, criadoEm, compravelEm, ficha FROM anuncios
      WHERE estado = 'aberto' AND tipo = 'pokemon' AND qtd = 1 AND especie = ? AND shiny = ? ORDER BY moeda, preco LIMIT ?`).all(especie, shiny, limite);
    for (const l of linhas) { let ivs = null; try { ivs = JSON.parse(l.ficha || 'null')?.ivs ?? null; } catch { /* ficha velha */ } l.ivPrin = ivPrincipal(especie, ivs); delete l.ficha; }
    return linhas;
  }

  // Anúncios de pokemon abertos, para calcular a nota de oportunidade de todos
  abertosParaRanking(moedas) {
    const linhas = this.db.prepare(`SELECT id, especie, nome, shiny, p, nota, nivel, tm, aoe, refino, preco, moeda, tipo, qtd, vendedor, vendedorId,
      compravelEm, estado, sumiuEm, ficha FROM anuncios WHERE estado = 'aberto' AND tipo = 'pokemon' AND qtd = 1 AND especie IS NOT NULL
      AND moeda IN (${moedas.map(() => '?').join(',')})`).all(...moedas);
    for (const l of linhas) { try { l.ivs = JSON.parse(l.ficha || 'null')?.ivs ?? null; } catch { l.ivs = null; } delete l.ficha; }
    return linhas;
  }

  // Vendas de pokemon para o modelo de preço
  vendasParaModelo(desde) {
    const linhas = this.db.prepare(`SELECT idJogo, especie, nome, moeda, shiny, unitario, nota, nivel, p, tm, aoe, refino, ivPrin, em, listadoEm
      FROM vendas WHERE tipo = 'Pokemon' AND mesmaPessoa = 0 AND em >= ? ${SEM_DUPLICAR}`).all(desde);
    for (const l of linhas) if (l.especie == null) l.especie = ESPECIE_POR_NOME.get(String(l.nome).toLowerCase()) ?? null;
    return linhas;
  }

  // Anúncios que não venderam (venceram) ou estão abertos: dizem "nesse preço não saiu em tanto tempo"
  naoVendidosParaModelo(desde) {
    const agora = Date.now();
    const linhas = this.db.prepare(`SELECT especie, moeda, shiny, preco, nota, nivel, p, tm, aoe, refino, criadoEm, expiraEm, sumiuEm,
      ultimoVisto, estado, ficha FROM anuncios WHERE tipo = 'pokemon' AND qtd = 1 AND criadoEm IS NOT NULL AND ultimoVisto >= ?
      AND (estado = 'expirou' OR estado = 'aberto')`).all(desde);
    return linhas.map(l => {
      let ivs = null; try { ivs = JSON.parse(l.ficha || 'null')?.ivs ?? null; } catch { /* ficha velha */ }
      return { ...l, ficha: undefined, ivPrin: ivPrincipal(l.especie, ivs), fim: l.estado === 'expirou' ? (l.expiraEm || l.sumiuEm) : agora };
    });
  }

  maiorIdVendaJogo() {
    return this.db.prepare(`SELECT MAX(idJogo) m FROM vendas`).get()?.m ?? null;
  }

  // Liquidez: quanto vende por hora. A janela é o período que o banco realmente cobre nas últimas 24 h.
  janelaHoras(desde) {
    // Soma só o tempo em que o coletor estava de olho: buracos de mais de 10 min (PC desligado) não contam
    const ems = this.db.prepare(`SELECT em FROM vendas WHERE em >= ? ${SEM_DUPLICAR} ORDER BY em`).all(desde).map(r => r.em);
    if (ems.length < 2) return null;
    let ms = 0;
    for (let i = 1; i < ems.length; i++) ms += Math.min(ems[i] - ems[i - 1], 10 * 60_000);
    return Math.max(0.25, ms / 3600e3);
  }

  pokemonMaisVendidos(desde, limite = 40) {
    const horas = this.janelaHoras(desde);
    const linhas = this.db.prepare(`SELECT nome, moeda, shiny, unitario FROM vendas
      WHERE tipo = 'Pokemon' AND mesmaPessoa = 0 AND em >= ? ${SEM_DUPLICAR}`).all(desde);
    const m = new Map();
    for (const l of linhas) {
      const k = l.nome + (l.shiny ? ' ✨' : '');
      if (!m.has(k)) m.set(k, { nome: k, ouro: [], gema: [] });
      (l.moeda === 'orb' ? m.get(k).gema : m.get(k).ouro).push(l.unitario);
    }
    return { horas, lista: [...m.values()].map(x => ({
      nome: x.nome, vendasGema: x.gema.length, medGema: med(x.gema), vendasOuro: x.ouro.length, medOuro: med(x.ouro),
      porHora: horas ? (x.gema.length + x.ouro.length) / horas : null,
    })).sort((a, b) => (b.vendasGema + b.vendasOuro) - (a.vendasGema + a.vendasOuro)).slice(0, limite) };
  }

  // Itens vendidos nas duas moedas: mediana em ouro, em gema e quanto ouro custa cada gema líquida
  itensOuroGema(desde) {
    const linhas = this.db.prepare(`SELECT nome, moeda, unitario, qtd FROM vendas
      WHERE tipo = 'Item' AND mesmaPessoa = 0 AND em >= ? ${SEM_DUPLICAR}`).all(desde);
    const m = new Map();
    for (const l of linhas) {
      // Pedra comprada fica presa à conta (não dá para revender): fora da tabela. Fragmentos podem.
      if (/stone$|pedra/i.test(l.nome) && !/fragment/i.test(l.nome)) continue;
      l.nome = l.nome.replace(/\s*#\d+$/, ''); // "Common House #008011" -> "Common House"
      if (!m.has(l.nome)) m.set(l.nome, { nome: l.nome, ouro: [], gema: [] });
      const alvo = l.moeda === 'orb' ? m.get(l.nome).gema : m.get(l.nome).ouro;
      for (let i = 0; i < Math.min(l.qtd, 500); i++) alvo.push(l.unitario);
    }
    const horas = this.janelaHoras(desde);
    const quartil = (v) => v.length ? v.sort((a, b) => a - b)[Math.floor(v.length / 4)] : null;
    return [...m.values()].filter(x => x.gema.length >= 3).map(x => {
      const medOuro = med(x.ouro), medGema = med(x.gema);
      const liquida = medGema * 0.85; // item em Gema paga 15%
      return { nome: x.nome, qtdOuro: x.ouro.length, medOuro, p25Ouro: quartil(x.ouro), qtdGema: x.gema.length, medGema,
        gemaLiquida: liquida, ouroPorGema: medOuro && liquida ? medOuro / liquida : null,
        ouroPorHora: horas ? x.ouro.length / horas : null, gemaPorHora: horas ? x.gema.length / horas : null };
    }).sort((a, b) => (a.ouroPorGema ?? 1e18) - (b.ouroPorGema ?? 1e18));
  }

  resumoVendas() {
    return this.db.prepare(`SELECT COUNT(*) n, MIN(em) de, MAX(em) ate, SUM(origem = 'jogo') doJogo FROM vendas`).get();
  }

  buscarEspeciePorNome(nome) {
    return this.db.prepare(`SELECT especie, nome, COUNT(*) n FROM anuncios WHERE nome LIKE ? GROUP BY especie ORDER BY n DESC LIMIT 1`)
      .get(`%${nome}%`);
  }

  gravarAlerta(a) {
    this.db.prepare(`INSERT OR REPLACE INTO alertas (anuncioId, em, nome, nivel, p, nota, shiny, tm, preco, revenda, lucro, margem, amostra, vendedor, compravelEm, moeda,
      faixaMin, faixaMax, tempoH, chance, confianca, lucroEsperado, demoraAcima, dias, notaOport)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      a.anuncioId, a.em, a.nome, a.nivel, a.p, a.nota, a.shiny, a.tm, a.preco, a.revenda, a.lucro, a.margem, a.amostra, a.vendedor, a.compravelEm, a.moeda || 'orb',
      a.faixaMin ?? null, a.faixaMax ?? null, a.tempoH ?? null, a.chance ?? null, a.confianca ?? null, a.lucroEsperado ?? null, a.demoraAcima ?? null, a.dias ?? null, a.notaOport ?? null);
  }
  jaAlertado(id) { return !!this.db.prepare('SELECT 1 FROM alertas WHERE anuncioId = ?').get(id); }
  ultimosAlertas(n = 50) {
    return this.db.prepare(`SELECT al.*, an.estado FROM alertas al LEFT JOIN anuncios an ON an.id = al.anuncioId ORDER BY em DESC LIMIT ?`).all(n);
  }

  iniciarVarredura(tipo, inicio) {
    return Number(this.db.prepare('INSERT INTO varreduras (tipo, inicio) VALUES (?, ?)').run(tipo, inicio).lastInsertRowid);
  }
  terminarVarredura(id, fim, paginas, completa) {
    this.db.prepare('UPDATE varreduras SET fim = ?, paginas = ?, completa = ? WHERE id = ?').run(fim, paginas, completa ? 1 : 0, id);
  }
  ultimaVarreduraCompleta() {
    return this.db.prepare(`SELECT MAX(fim) fim FROM varreduras WHERE tipo = 'completa' AND completa = 1`).get()?.fim ?? null;
  }

  resumo(agora) {
    const q = (sql, ...a) => Number(Object.values(this.db.prepare(sql).get(...a))[0] ?? 0);
    return {
      abertos: q(`SELECT COUNT(*) FROM anuncios WHERE estado = 'aberto'`),
      total: q(`SELECT COUNT(*) FROM anuncios`),
      vendidos7d: q(`SELECT COUNT(*) FROM anuncios WHERE estado IN ('sumiu', 'vendido') AND sumiuEm > ?`, agora - 7 * 864e5),
      especies: q(`SELECT COUNT(DISTINCT especie) FROM anuncios`),
      vendas: q(`SELECT COUNT(*) FROM vendas`),
    };
  }
}

module.exports = { Banco };
