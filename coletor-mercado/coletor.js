// Coletor do Mercado: usa a conexão do próprio jogo (aberto escondido) para LER anúncios.
// Não compra, não vende, não anuncia. Só manda o mesmo pedido "market.listar" que a tela do
// Mercado manda quando você troca de página, com intervalo de alguns segundos entre pedidos.
const { EventEmitter } = require('events');
const { normalizar, avaliar, taxaVenda } = require('./analise');
const { notaOportunidade } = require('./modelo');

// Pedido igual ao que o jogo manda (visto no DevTools). Pode ser trocado no painel.
const MODELO_PEDIDO = {
  t: 'market.listar', tipo: 'pokemon', moeda: 'orb', busca: '', ordem: 'recentes', criterios: [], elementos: [],
  tiposUnidos: true, categoria: '', soShiny: false, soP5: false, soMega: false, soLendario: false,
  soTmElemental: false, soTmAoe: false, semOutland: false, nivelMin: '', nivelMax: '', potenciaMin: '', potenciaMax: '',
  qualidadeMin: '', qualidadeMax: '', notaMin: '', notaMax: '', bstMin: '', bstMax: '', precoMin: '', precoMax: '',
  ivHpMin: '', ivHpMax: '', ivAtkMin: '', ivAtkMax: '', ivDefMin: '', ivDefMax: '', ivSpAtkMin: '', ivSpAtkMax: '',
  ivSpDefMin: '', ivSpDefMax: '', ivSpdMin: '', ivSpdMax: '', pagina: 1, especieId: 0,
};

const dormir = (ms) => new Promise(r => setTimeout(r, ms));

class Coletor extends EventEmitter {
  constructor(banco, cfg) {
    super();
    this.banco = banco;
    this.cfg = cfg;               // objeto vivo: o main.js altera e o coletor lê
    this.wc = null;
    this.socketId = null;          // referência ao WebSocket da página (via DevTools Protocol)
    this.enviados = new Map();     // pedidos que nós mandamos (para não confundir com os seus)
    this.aguardando = null;
    this.ultimoPedido = 0;
    this.ultimoRecentes = 0;
    this.recentesUrgente = false;
    this.pausaUsuarioAte = 0;
    this.derrubado = false;
    this.varredura = null;         // { id, inicio, pagina, totalPaginas }
    this.filaEspecies = [];
    this.especieLidaEm = new Map();
    this.pendentes = new Map();    // especie -> Set(ids de anúncios esperando confirmação)
    this.filtroEspecieOk = true;
    this.historicoPedidos = [];
    this.ultimaLeitura = null;
    this.ultimoErro = '';
    this.rodando = false;
    this.modelo = null;            // modelo de preço e liquidez (main.js coloca)
    this.melhores = [];            // anúncios abertos com as maiores notas de oportunidade
    this.ultimoRanking = 0;
  }

  // ---------- ligação com a página do jogo ----------
  anexar(wc) {
    this.wc = wc;
    const dbg = wc.debugger;
    try { dbg.attach('1.3'); } catch (e) { this.ultimoErro = 'DevTools: ' + e.message; return; }
    dbg.on('message', (_e, metodo, params) => {
      if (metodo === 'Network.webSocketFrameReceived') this.recebido(params.response?.payloadData);
      else if (metodo === 'Network.webSocketFrameSent') this.enviadoPelaPagina(params.response?.payloadData);
      else if (metodo === 'Network.webSocketCreated' || metodo === 'Network.webSocketClosed') this.socketId = null;
    });
    dbg.on('detach', (_e, motivo) => { this.socketId = null; this.ultimoErro = 'desanexado: ' + motivo; });
    wc.on('did-start-navigation', (_e, _url, _inPlace, principal) => { if (principal !== false) this.socketId = null; });
    dbg.sendCommand('Network.enable').catch(e => { this.ultimoErro = e.message; });
    dbg.sendCommand('Runtime.enable').catch(() => {});
  }

  async acharSocket() {
    const dbg = this.wc?.debugger;
    if (!dbg?.isAttached()) return null;
    await dbg.sendCommand('Runtime.releaseObjectGroup', { objectGroup: 'coletor' }).catch(() => {});
    const { result: proto } = await dbg.sendCommand('Runtime.evaluate', { expression: 'WebSocket.prototype', objectGroup: 'coletor' });
    const { objects } = await dbg.sendCommand('Runtime.queryObjects', { prototypeObjectId: proto.objectId, objectGroup: 'coletor' });
    const { result } = await dbg.sendCommand('Runtime.callFunctionOn', {
      objectId: objects.objectId, objectGroup: 'coletor',
      functionDeclaration: 'function(){ return this.find(s => s.readyState === 1 && new URL(s.url).hostname.endsWith(location.hostname.replace(/^www\\./, ""))) || null; }',
    });
    this.socketId = result.objectId || null;
    return this.socketId;
  }

  async enviarTexto(texto) {
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      if (!this.socketId && !(await this.acharSocket())) throw new Error('jogo sem conexão (ainda carregando ou sem login)');
      try {
        const { result, exceptionDetails } = await this.wc.debugger.sendCommand('Runtime.callFunctionOn', {
          objectId: this.socketId,
          functionDeclaration: 'function(m){ if (this.readyState !== 1) return false; this.send(m); return true; }',
          arguments: [{ value: texto }], returnByValue: true,
        });
        if (!exceptionDetails && result.value === true) return;
      } catch { /* referência velha: procura de novo */ }
      this.socketId = null;
    }
    throw new Error('não consegui mandar pelo WebSocket do jogo');
  }

  // ---------- mensagens ----------
  recebido(texto) {
    if (typeof texto !== 'string') return;
    if (texto.startsWith('{"t":"market"')) {
      let msg; try { msg = JSON.parse(texto); } catch { return; }
      const aba = msg.aba || 'vitrine';      if (aba === 'vitrine') msg._novos = this.processarPagina(msg).length;
      else if (aba === 'historicoGlobal') {
        const novas = this.banco.gravarVendasJogo(msg.linhas || []);
        if (this.modelo) for (const v of novas) if (v) this.modelo.adicionarVenda(v);
        // Pokemon que estava na loja e acabou de ser vendido: sai na hora da tabela Melhores notas
        if (novas.vendidos?.length) {
          const vendidos = new Set(novas.vendidos);
          this.melhores = this.melhores.filter(m => !vendidos.has(m.anuncioId));
          this.emit('vendidos', novas.vendidos);
        }
        msg._novos = novas.length;
      }
      else return;
      if (this.aguardando && this.aguardando.aba === aba && Number(msg.pagina) === this.aguardando.pagina) { const a = this.aguardando; this.aguardando = null; a.resolver(msg); }
    } else if (texto.startsWith('{"t":"chat"') && texto.includes('"anuncioChat"')) {
      // Alguém anunciou no alto-falante: vale olhar os recentes logo
      try {
        const a = JSON.parse(texto).anuncioChat;
        if (a?.tipo === 'pokemon' && a?.moeda === 'orb') this.recentesUrgente = true;
      } catch { /* ignora */ }
    }
  }

  enviadoPelaPagina(texto) {
    if (typeof texto !== 'string' || !texto.startsWith('{"t":"market')) return;
    if (this.enviados.has(texto)) return;
    // Foi você mexendo no Mercado pela tela do jogo: o coletor sai do caminho por 30 segundos
    this.pausaUsuarioAte = Date.now() + 30_000;
  }

  processarPagina(msg) {
    const agora = Date.now();
    const novos = [];
    for (const linha of msg.linhas || []) {
      if (!linha || linha.id == null) continue;
      const reg = normalizar(linha, agora);
      if (reg.estado !== 'aberto') continue;
      const r = this.banco.gravar(reg, JSON.stringify(linha.ficha ?? null));
      if (r === 'novo' || r === 'preco') novos.push(reg);
    }
    this.ultimaLeitura = agora;
    for (const reg of novos) this.analisar(reg);
    return novos;
  }

  // Moedas vigiadas: gema sempre; ouro só se ligado no painel (código da moeda como o jogo manda)
  moedas() {
    const m = ['orb'];
    if (this.cfg.coletarOuro) m.push(this.cfg.moedaOuro || 'gold');
    return m;
  }

  // ---------- análise e alerta ----------
  // Avalia um anúncio com o modelo: melhor preço de revenda, chance de vender em N dias e nota de oportunidade.
  // comparaveis (opcional): anúncios abertos da mesma espécie, para não revender acima do mais barato parecido.
  oportunidade(reg, comparaveis = null, cache = null) {
    if (!this.modelo) return null;
    const c = this.cfg;
    const dias = Math.max(1, Number(c.diasLiquidez) || 2);
    const est = this.modelo.estimar(reg, { dias, cache });
    if (!est) return null;
    const gema = reg.moeda === 'orb';
    const regs = comparaveis ?? this.banco.registrosDaEspecie(reg.especie, reg.shiny, reg.moeda);
    const concorrencia = avaliar(reg, regs.filter(o => o.estado === 'aberto'), { ...c, amostraMin: 1 });
    const teto = concorrencia.menorAberto != null && concorrencia.abertos >= 1 ? concorrencia.menorAberto - 1 : Infinity;
    const diaria = (c.diariaOuro ?? 100000) * dias / (gema ? (c.ouroPorGema || 6e6) : 1);
    const liquido = (x) => x - (gema ? taxaVenda(x, c.taxaPorFaixa !== false) : x * 0.15) - diaria;
    let melhor = null;
    for (let f = 0.6; f <= 1.6001; f += 0.04) {
      const x = gema ? Math.round(est.centro * f) : Math.round(est.centro * f / 1e5) * 1e5;
      if (x <= reg.preco || x > teto) continue;
      const ch = est.chance(x);
      const esperado = ch * (liquido(x) - reg.preco);
      if (!melhor || esperado > melhor.esperado) melhor = { x, ch, esperado, liq: liquido(x) };
    }
    const base = { est, confianca: est.confianca, faixaMin: est.faixaMin, faixaMax: est.faixaMax, tempoH: est.tempoMedianoH,
      demoraAcima: est.demoraAcima, dias, amostra: Math.round(est.neff), centro: est.centro };
    if (!melhor || melhor.esperado <= 0) return { ...base, nota: 0, revenda: null, lucro: null, lucroEsperado: 0, chance: 0, margem: 0, margemEsperada: 0 };
    const margemEsperada = melhor.esperado / reg.preco;
    return {
      ...base, revenda: melhor.x, lucro: Math.round(melhor.liq - reg.preco), lucroEsperado: Math.round(melhor.esperado),
      chance: melhor.ch, margem: (melhor.liq - reg.preco) / reg.preco, margemEsperada,
      nota: notaOportunidade({ margemEsperada, chance: melhor.ch, confianca: est.confianca }),
    };
  }

  analisar(reg, confirmado = false) {
    const c = this.cfg;
    if (reg.tipo !== 'pokemon' || !this.moedas().includes(reg.moeda) || reg.qtd !== 1 || reg.especie == null) return;
    const precoMax = reg.moeda === 'orb' ? c.precoMax : c.precoMaxOuro;
    if (precoMax && reg.preco > precoMax) return;
    if (this.banco.jaAlertado(reg.id)) return;
    const regs = this.banco.registrosDaEspecie(reg.especie, reg.shiny, reg.moeda);
    const op = this.oportunidade(reg, regs);
    let flip, r = null;
    if (op) {
      const lucroMin = reg.moeda === 'orb' ? c.lucroMin : (c.lucroMinOuro ?? 5e6);
      flip = op.lucroEsperado >= lucroMin && op.margemEsperada >= c.margemMin && op.chance >= (c.chanceMin ?? 0.5)
        && op.nota >= (c.notaMin ?? 0) && (op.confianca !== 'baixa' || op.margemEsperada >= 3 * c.margemMin);
    } else {
      // Sem vendas suficientes no modelo ainda: usa a comparação simples com anúncios parecidos
      r = avaliar(reg, regs, c);
      flip = r.flip;
    }
    if (!flip) return;
    const chave = `${reg.especie}|${reg.moeda}`;
    const lidaHaPouco = Date.now() - (this.especieLidaEm.get(chave) || 0) < 20 * 60_000;
    if (!confirmado && !lidaHaPouco && this.filtroEspecieOk) {
      // Antes de avisar, relê os anúncios dessa espécie para conferir se os preços ainda valem
      if (!this.pendentes.has(chave)) this.pendentes.set(chave, new Map());
      this.pendentes.get(chave).set(reg.id, reg);
      if (!this.filaEspecies.some(f => f.especie === reg.especie && f.moeda === reg.moeda)) this.filaEspecies.unshift({ especie: reg.especie, moeda: reg.moeda });
      this.filaEspecies = this.filaEspecies.slice(0, 8);
      return;
    }
    const alerta = {
      anuncioId: reg.id, em: Date.now(), nome: reg.nome, nivel: reg.nivel, p: reg.p, nota: reg.nota, shiny: reg.shiny, tm: reg.tm,
      preco: reg.preco, vendedor: reg.vendedor, compravelEm: reg.compravelEm, moeda: reg.moeda, confirmado: confirmado || lidaHaPouco,
      ...(op ? {
        revenda: op.revenda, lucro: op.lucro, margem: op.margem, amostra: op.amostra, faixaMin: op.faixaMin, faixaMax: op.faixaMax,
        tempoH: op.tempoH, chance: op.chance, confianca: op.confianca, lucroEsperado: op.lucroEsperado, demoraAcima: op.demoraAcima,
        dias: op.dias, notaOport: op.nota,
      } : { revenda: r.revenda, lucro: r.lucro, margem: r.margem, amostra: r.amostra, menorAberto: r.menorAberto, medVendidos: r.medVendidos }),
    };
    this.banco.gravarAlerta(alerta);
    this.emit('flip', alerta);
  }

  // Calcula a nota de oportunidade de todos os anúncios abertos, aos poucos, e guarda as melhores
  async ranquear() {
    if (!this.modelo || this.ranqueando) return;
    this.ranqueando = true;
    try {
      const c = this.cfg;
      const lista = this.banco.abertosParaRanking(this.moedas());
      const grupos = new Map();
      for (const a of lista) { const k = `${a.especie}|${a.shiny}|${a.moeda}`; if (!grupos.has(k)) grupos.set(k, []); grupos.get(k).push(a); }
      const res = [];
      const cache = new Map();
      let i = 0;
      for (const a of lista) {
        if (++i % 100 === 0) await dormir(10); // não trava o app
        const precoMax = a.moeda === 'orb' ? c.precoMax : c.precoMaxOuro;
        if (precoMax && a.preco > precoMax) continue;
        const op = this.oportunidade(a, grupos.get(`${a.especie}|${a.shiny}|${a.moeda}`), cache);
        if (!op || !(op.nota > 0)) continue;
        res.push({ anuncioId: a.id, especie: a.especie, nome: a.nome, nivel: a.nivel, p: a.p, nota: a.nota, shiny: a.shiny, tm: a.tm, preco: a.preco,
          moeda: a.moeda, vendedor: a.vendedor, compravelEm: a.compravelEm, notaOport: op.nota, revenda: op.revenda, lucro: op.lucro,
          lucroEsperado: op.lucroEsperado, chance: op.chance, confianca: op.confianca, faixaMin: op.faixaMin, faixaMax: op.faixaMax,
          tempoH: op.tempoH, dias: op.dias, margem: op.margem });
      }
      res.sort((x, y) => y.notaOport - x.notaOport || y.lucroEsperado - x.lucroEsperado);
      this.melhores = res.slice(0, 60);
      this.ultimoRanking = Date.now();
    } finally { this.ranqueando = false; }
  }

  // Espécie de um dos 20 primeiros da tabela Melhores notas que não é lida há mais de 20 minutos (ou null).
  // Ler a espécie fecha os anúncios dela que não apareceram mais (retirados ou vendidos).
  proximaConferencia(agora) {
    if (!this.filtroEspecieOk) return null;
    const abertos = this.banco.estadosDe(this.melhores.slice(0, 20).map(m => m.anuncioId));
    for (const m of this.melhores.slice(0, 20)) {
      if (abertos.get(m.anuncioId) !== 'aberto' || m.especie == null) continue;
      if (agora - (this.especieLidaEm.get(`${m.especie}|${m.moeda}`) || 0) > 20 * 60_000) return { especie: m.especie, moeda: m.moeda };
    }
    return null;
  }

  // ---------- pedidos ----------
  podeTrabalhar() {
    return this.cfg.ligado && !this.derrubado && Date.now() >= this.pausaUsuarioAte && this.wc && !this.wc.isDestroyed();
  }

  // Manda um pedido e espera a resposta da mesma aba e página (um pedido por vez, com intervalo)
  async enviarPedido(obj, aba) {
    const espera = Math.max(2, Number(this.cfg.esperaPaginaS) || 4) * 1000;
    const falta = this.ultimoPedido + espera - Date.now();
    if (falta > 0) await dormir(falta);
    if (!this.podeTrabalhar()) return null;
    const texto = JSON.stringify(obj);
    this.enviados.set(texto, Date.now());
    for (const [k, t] of this.enviados) if (Date.now() - t > 60_000) this.enviados.delete(k);
    this.ultimoPedido = Date.now();
    this.historicoPedidos.push(this.ultimoPedido);
    const resposta = new Promise(resolver => {
      this.aguardando = { aba, pagina: obj.pagina, resolver };
      setTimeout(() => { if (this.aguardando?.resolver === resolver) { this.aguardando = null; resolver(null); } }, 15_000);
    });
    try { await this.enviarTexto(texto); }
    catch (e) { this.aguardando = null; this.ultimoErro = e.message; return null; }
    const msg = await resposta;
    if (!msg) this.ultimoErro = `o jogo não respondeu ao pedido (${aba === 'vitrine' ? 'Mercado' : 'histórico'}, página ${obj.pagina})`;
    else this.ultimoErro = '';
    return msg;
  }

  async pedir(extra) {
    let modelo = MODELO_PEDIDO;
    if (this.cfg.modeloPedido) { try { modelo = { ...JSON.parse(this.cfg.modeloPedido) }; } catch { /* usa o padrão */ } }
    return this.enviarPedido({ ...modelo, t: 'market.listar', tipo: 'pokemon', ordem: 'recentes', moeda: 'orb', ...extra }, 'vitrine');
  }

  // Histórico GLOBAL de vendas concluídas (o mesmo da tela do jogo): 30 por página, mais novas primeiro.
  // Lê da página 0 até encontrar vendas que já estão no banco.
  async lerHistorico() {
    this.ultimoHistorico = Date.now();
    const ultimoId = this.banco.maiorIdVendaJogo();
    const maxPaginas = ultimoId ? 8 : 10; // na primeira vez, pega umas 300 vendas para trás
    for (let pagina = 0; pagina < maxPaginas; pagina++) {
      this.seq = (this.seq || 900000) + 1;
      const msg = await this.enviarPedido({ t: 'market.historicoGlobal', pagina, seq: this.seq }, 'historicoGlobal');
      if (!msg) return;
      const linhas = msg.linhas || [];
      if (!msg.temMais || !linhas.length || !ultimoId || linhas.some(l => l.id <= ultimoId)) {
        if (!ultimoId && pagina < maxPaginas - 1 && msg.temMais) continue;
        return;
      }
    }
  }

  async lerRecentes() {
    this.ultimoRecentes = Date.now();
    this.recentesUrgente = false;
    const primeiraVez = !this.banco.ultimaVarreduraCompleta();
    for (const moeda of this.moedas()) {
      for (let pagina = 1; pagina <= 3; pagina++) {
        const msg = await this.pedir({ pagina, especieId: 0, moeda });
        if (!msg) break;
        // Se a página inteira era novidade, pode ter mais novidade na próxima
        if (primeiraVez || msg._novos < (msg.linhas || []).length) break;
      }
    }
  }

  async lerEspecie({ especie, moeda }) {
    const inicio = Date.now();
    const chave = `${especie}|${moeda}`;
    let completa = false;
    // Até 25 páginas (600 anúncios): espécies populares passam de 10 páginas e aí nunca fechavam os ausentes
    for (let pagina = 1; pagina <= 25; pagina++) {
      const msg = await this.pedir({ pagina, especieId: especie, moeda });
      if (!msg) break;
      const linhas = msg.linhas || [];
      if (linhas.some(l => l.ficha?.speciesId !== especie)) {
        // O filtro por espécie não funcionou como esperado: para de usar e avisa direto
        this.filtroEspecieOk = false;
        break;
      }
      if (linhas.length < (msg.porPagina || 24) || pagina * (msg.porPagina || 24) >= (msg.total || 0)) { completa = true; break; }
    }
    if (completa) this.banco.fecharAusentes({ desde: inicio, agora: Date.now(), especie, moeda });
    this.especieLidaEm.set(chave, Date.now());
    const pend = this.pendentes.get(chave);
    this.pendentes.delete(chave);
    if (pend) for (const reg of pend.values()) {
      const atual = this.banco.db.prepare(`SELECT estado, preco FROM anuncios WHERE id = ?`).get(reg.id);
      if (atual?.estado === 'aberto') this.analisar({ ...reg, preco: atual.preco }, true);
    }
  }

  async passoVarredura() {
    const v = this.varredura;
    const moeda = v.moedas[v.indiceMoeda];
    const msg = await this.pedir({ pagina: v.pagina, especieId: 0, moeda });
    if (!msg) { v.falhas = (v.falhas || 0) + 1; if (v.falhas >= 5) this.terminarVarredura(false); return; }
    const porPagina = msg.porPagina || 24;
    v.totalPaginas = Math.ceil((msg.total || 0) / porPagina);
    v.pagina++;
    v.paginasLidas = (v.paginasLidas || 0) + 1;
    // Anúncios novos empurram a lista para baixo durante a varredura; por isso vai 2 páginas além do total
    if (!(msg.linhas || []).length || v.pagina > v.totalPaginas + 2 || v.pagina > 2000) {
      // Terminou esta moeda: o que não apareceu nela sumiu
      const r = this.banco.fecharAusentes({ desde: v.inicioMoeda, agora: Date.now(), moeda });
      this.emit('log', `Leitura completa em ${moeda === 'orb' ? 'gema' : 'ouro'}: ${v.pagina - 1} páginas, ${r.sumidos} sumiram (prováveis vendas), ${r.expirados} expiraram.`);
      if (v.indiceMoeda + 1 < v.moedas.length) { v.indiceMoeda++; v.pagina = 1; v.totalPaginas = null; v.inicioMoeda = Date.now(); }
      else this.terminarVarredura(true);
    }
  }

  terminarVarredura(completa) {
    const v = this.varredura;
    this.varredura = null;
    const agora = Date.now();
    this.banco.terminarVarredura(v.id, agora, v.paginasLidas || 0, completa);
  }

  varrerAgora() {
    if (this.varredura) return;
    const inicio = Date.now();
    this.ultimaTentativaVarredura = inicio;
    this.varredura = { id: this.banco.iniciarVarredura('completa', inicio), inicio, inicioMoeda: inicio, pagina: 1, totalPaginas: null,
      moedas: this.moedas(), indiceMoeda: 0 };
  }

  async iniciar() {
    if (this.rodando) return;
    this.rodando = true;
    let ultimaLimpeza = 0;
    while (this.rodando) {
      await dormir(500);
      try {
        const agora = Date.now();
        if (agora - ultimaLimpeza > 60_000) { this.banco.expirarVencidos(agora); ultimaLimpeza = agora; }
        const intRank = Math.max(1, Number(this.cfg.intervaloRankingMin) || 5) * 60_000;
        if (this.modelo && agora - this.ultimoRanking >= intRank) this.ranquear().catch(e => { this.ultimoErro = 'nota: ' + e.message; });
        if (!this.podeTrabalhar()) continue;
        const intervalo = Math.max(20, Number(this.cfg.intervaloRecentesS) || 60) * 1000;
        if (agora - this.ultimoRecentes >= intervalo || (this.recentesUrgente && agora - this.ultimoRecentes > 15_000)) { await this.lerRecentes(); continue; }
        const intHist = Math.max(15, Number(this.cfg.intervaloHistoricoS) || 30) * 1000;
        if (this.cfg.lerHistorico !== false && agora - (this.ultimoHistorico || 0) >= intHist) { await this.lerHistorico(); continue; }
        if (this.filaEspecies.length) { await this.lerEspecie(this.filaEspecies.shift()); continue; }
        // Confere se o topo da tabela Melhores notas ainda está na loja (anúncio retirado só sumiria na varredura de 12 h)
        const conferir = this.proximaConferencia(agora);
        if (conferir) { await this.lerEspecie(conferir); continue; }
        if (this.varredura) { await this.passoVarredura(); continue; }
        const horas = Number(this.cfg.varreduraHoras) || 0;
        const ultima = this.banco.ultimaVarreduraCompleta();
        // Se a última tentativa falhou (ex.: jogo sem login), espera 10 min antes de tentar de novo, em vez de repetir sem parar
        if (horas > 0 && (!ultima || agora - ultima > horas * 3600e3) && agora - (this.ultimaTentativaVarredura || 0) > 10 * 60_000) this.varrerAgora();
      } catch (e) { this.ultimoErro = e.message; await dormir(5000); }
    }
  }

  parar() { this.rodando = false; }

  status() {
    const agora = Date.now();
    this.historicoPedidos = this.historicoPedidos.filter(t => agora - t < 3600e3);
    let estado = 'coletando';
    if (!this.cfg.ligado) estado = 'desligado';
    else if (this.derrubado) estado = 'derrubado';
    else if (agora < this.pausaUsuarioAte) estado = 'pausa-usuario';
    else if (this.ultimoErro) estado = 'erro';
    return {
      estado, ultimoErro: this.ultimoErro, ultimaLeitura: this.ultimaLeitura, pedidosHora: this.historicoPedidos.length,
      varredura: this.varredura ? { pagina: this.varredura.pagina, totalPaginas: this.varredura.totalPaginas,
        moeda: this.varredura.moedas[this.varredura.indiceMoeda] === 'orb' ? 'gema' : 'ouro' } : null,
      ultimaVarredura: this.banco.ultimaVarreduraCompleta(), ultimoHistorico: this.ultimoHistorico || null, fila: this.filaEspecies.length, filtroEspecieOk: this.filtroEspecieOk,
      pausaAte: this.pausaUsuarioAte, ...this.banco.resumo(agora),
    };
  }
}

module.exports = { Coletor, MODELO_PEDIDO };
