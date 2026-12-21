// Coletor do Mercado do PokeIdle: janela do painel + o jogo aberto escondido (só para ler o Mercado).
const { app, BaseWindow, WebContentsView, ipcMain, Notification, Menu, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { Banco } = require('./banco');
const { Coletor } = require('./coletor');
const { avaliar } = require('./analise');
const { lerCsvVendas } = require('./vendas');
const { Modelo, notaItem, ESPECIES } = require('./modelo');

const GAME_URL = process.env.COLETOR_URL || 'https://pokeidle.io/';
const BARRA = 44;

const PADRAO = {
  ligado: true,
  esperaPaginaS: 4,          // segundos entre um pedido e outro
  intervaloRecentesS: 60,    // de quanto em quanto tempo olha os anúncios mais novos
  varreduraHoras: 12,        // leitura completa do Mercado (base de preços e vendas)
  margemMin: 0.20,           // lucro / preço de compra
  lucroMin: 20,              // gemas
  amostraMin: 3,             // anúncios/vendas parecidos no mínimo
  precoMax: 5000,            // não avisa de pokemon mais caro que isso (gemas)
  coletarOuro: false,        // também procurar flips de pokemon anunciado em ouro
  moedaOuro: 'gold',         // código da moeda ouro no pedido do jogo (confira no DevTools)
  lucroMinOuro: 5000000,     // lucro mínimo nos flips em ouro
  precoMaxOuro: 500000000,   // preço máximo nos flips em ouro
  ouroPorGema: 6000000,
  diariaOuro: 100000,
  diasRevenda: 1,
  taxaPorFaixa: true,
  modeloPedido: '',
  avisarPC: true,
  ntfy: { topico: '' },
  importadosCsv: {},
  diasLiquidez: 2,           // prazo para revender (dias) usado na chance de vender
  chanceMin: 0.5,            // só avisa se a chance de vender nesse prazo for pelo menos isso
  notaMin: 0,                // nota de oportunidade mínima para avisar (0 a 10)
  intervaloRankingMin: 5,    // de quantos em quantos minutos recalcula a tabela Melhores notas
  lerHistorico: true,        // lê o histórico global de vendas do jogo
  intervaloHistoricoS: 30,   // de quanto em quanto tempo
  modoTela: 'painel',         // 'painel' ou 'dividida'
  divisao: 0.55,              // parte da largura para o jogo na tela dividida          // arquivo -> data de modificação já importada
};

app.setName('Coletor Mercado PokeIdle');
if (!app.requestSingleInstanceLock()) app.quit(); // um coletor só por vez

const configFile = () => path.join(app.getPath('userData'), 'config.json');
function lerConfig() {
  try { const l = JSON.parse(fs.readFileSync(configFile(), 'utf8')); return { ...PADRAO, ...l, ntfy: { ...PADRAO.ntfy, ...(l.ntfy || {}) } }; }
  catch { return { ...PADRAO }; }
}
function salvarConfig() { fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2)); }

let win, painel, jogo, cfg, banco, coletor, modelo;
let modo = 'painel'; // 'painel', 'jogo' ou 'dividida' (jogo à esquerda, painel à direita)
const logs = [];
function log(texto) {
  console.log(new Date().toISOString(), texto);
  logs.unshift({ em: Date.now(), texto });
  logs.length = Math.min(logs.length, 100);
  painel?.webContents.send('evento', { tipo: 'log' });
}

function layout() {
  const { width, height } = win.getContentBounds();
  if (modo === 'jogo') {
    painel.setBounds({ x: 0, y: 0, width, height: BARRA });
    jogo.setBounds({ x: 0, y: BARRA, width, height: Math.max(0, height - BARRA) });
    jogo.setVisible(true);
  } else if (modo === 'dividida') {
    const proporcao = Math.min(0.75, Math.max(0.25, Number(cfg.divisao) || 0.55));
    const larguraJogo = Math.round(width * proporcao);
    jogo.setBounds({ x: 0, y: 0, width: larguraJogo, height });
    painel.setBounds({ x: larguraJogo, y: 0, width: width - larguraJogo, height });
    jogo.setVisible(true);
  } else {
    painel.setBounds({ x: 0, y: 0, width, height });
    jogo.setBounds({ x: 0, y: 0, width: 1280, height: 800 }); // continua rodando, só escondido
    jogo.setVisible(false);
  }
  painel.webContents.send('evento', { tipo: 'modo', modo, divisao: cfg.divisao });
}

// ---- avisos ----
const topicoValido = (t) => /^[A-Za-z0-9_-]{1,64}$/.test(t || '');
async function enviarNtfy({ titulo, mensagem, prioridade = 3, tags = [] }) {
  if (!topicoValido(cfg.ntfy.topico)) return false;
  try {
    const r = await fetch('https://ntfy.sh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: cfg.ntfy.topico, title: titulo, message: mensagem, priority: prioridade, tags }),
    });
    return r.ok;
  } catch { return false; }
}
function avisar(titulo, mensagem, prioridade, tags) {
  if (cfg.avisarPC && Notification.isSupported()) {
    const n = new Notification({ title: titulo, body: mensagem });
    n.on('click', () => { if (modo === 'jogo') modo = 'painel'; layout(); win.show(); win.focus(); });
    n.show();
  }
  enviarNtfy({ titulo, mensagem, prioridade, tags });
}

const hora = (t) => t ? new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '?';
const fmt = (n) => Number(n).toLocaleString('pt-BR');

// Valor com a moeda certa: "123 gemas" ou "48,5M de ouro"
const emGema = (a) => (a.moeda || 'orb') === 'orb';
function valor(v, a) {
  if (v == null) return '?';
  if (emGema(a)) return `${fmt(v)} gemas`;
  return Math.abs(v) >= 1e6 ? `${(v / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}M de ouro` : `${fmt(v)} de ouro`;
}
const seloMoeda = (a) => emGema(a) ? '💎 EM GEMA' : '🪙 EM OURO';

const confTexto = { alta: 'confiança alta', 'média': 'confiança média', baixa: '⚠️ confiança baixa (pouca base, confira)' };
function prazo(h) { if (h == null) return '?'; return h < 24 ? `${Math.max(1, Math.round(h))} h` : `${(h / 24).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} dia(s)`; }

function descreverFlip(a) {
  const extras = [a.shiny ? 'shiny' : '', a.tm ? `TM ${a.tm}` : ''].filter(Boolean).join(' ');
  let t = `${seloMoeda(a)}${a.notaOport != null ? ` · nota de oportunidade ${String(a.notaOport).replace('.', ',')}` : ''} · ` +
    `${a.nome}${extras ? ' ' + extras : ''} nv${a.nivel} P${a.p} nota ${a.nota} por ${valor(a.preco, a)}. `;
  if (a.faixaMin != null) {
    t += `Parecidos vendem por ${valor(Math.round(a.faixaMin), a)} a ${valor(Math.round(a.faixaMax), a)}` + (a.tempoH != null ? ` em ~${prazo(a.tempoH)}` : '') + '. ' +
      `Revenda sugerida ${valor(a.revenda, a)}: lucro ${valor(a.lucro, a)} se vender, chance ${Math.round(a.chance * 100)}% em ${a.dias} dia(s) ` +
      `(lucro esperado ${valor(a.lucroEsperado, a)}), ${confTexto[a.confianca] || ''}. `;
  } else {
    t += `Revenda ~${valor(a.revenda, a)}, lucro ~${valor(a.lucro, a)} (${Math.round(a.margem * 100)}%), ${a.amostra} parecidos. `;
  }
  return t + `Vendedor ${a.vendedor}. Comprável a partir de ${hora(a.compravelEm)}.` + (a.confirmado ? '' : ' (preços não reconferidos)');
}

// ---- janela ----
function criarJanela() {
  win = new BaseWindow({ width: 1280, height: 860, title: 'Coletor do Mercado' });
  painel = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'painel-preload.js'), contextIsolation: true, sandbox: true } });
  painel.webContents.loadFile(path.join(__dirname, 'painel.html'));
  jogo = new WebContentsView({
    webPreferences: {
      partition: 'persist:coletor',  // login guardado só para este app, pelo próprio Chromium
      preload: path.join(__dirname, 'jogo-preload.js'),
      contextIsolation: true, sandbox: true, backgroundThrottling: false,
    },
  });
  jogo.webContents.setAudioMuted(true);
  jogo.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.contentView.addChildView(jogo);
  win.contentView.addChildView(painel);
  jogo.webContents.loadURL(GAME_URL);
  coletor.anexar(jogo.webContents);
  modo = cfg.modoTela === 'dividida' ? 'dividida' : 'painel';
  layout();
  win.on('resize', layout);
  win.on('close', () => { coletor.parar(); });
}

function reconectar() {
  coletor.derrubado = false;
  coletor.socketId = null;
  jogo.webContents.loadURL(GAME_URL);
  log('Reconectando ao jogo.');
}

// O jogo avisou que a conta foi aberta em outro lugar: o coletor larga a conta
// (fecha a página) e só volta quando você clicar em Reconectar.
ipcMain.on('jogo-texto', (event, tipo) => {
  if (event.sender !== jogo.webContents || tipo !== 'derrubado' || coletor.derrubado) return;
  coletor.derrubado = true;
  jogo.webContents.loadURL('about:blank');
  log('A conta foi aberta em outro lugar. Coletor parado até você clicar em Reconectar.');
  avisar('Coletor parado', 'A conta foi aberta em outro lugar. Abra o coletor e clique em Reconectar quando quiser voltar a coletar.', 4, ['warning']);
});

// ---- vendas concluídas (CSV exportado pelo jogo) ----
function importarCsv(arquivo) {
  try {
    const vendas = lerCsvVendas(fs.readFileSync(arquivo, 'utf8'));
    const novas = banco.gravarVendas(vendas, path.basename(arquivo));
    if (novas && modelo) modelo.carregar(banco);
    const trocas = vendas.filter(v => v.mesmaPessoa).length;
    log(`Importei ${path.basename(arquivo)}: ${novas} vendas novas de ${vendas.length} (${trocas} parecem troca com conta secundária e ficam fora das contas).`);
    return novas;
  } catch (e) { log(`Não consegui importar ${path.basename(arquivo)}: ${e.message}`); return 0; }
}

// Quando você exporta a tabela de preços no jogo, o arquivo cai em Downloads: o coletor importa sozinho.
function procurarCsvNovos() {
  const pastas = new Set([path.join(app.getPath('home'), 'Downloads')]);
  try { pastas.add(app.getPath('downloads')); } catch { /* sem pasta de downloads */ }
  const arquivos = [];
  for (const pasta of pastas) {
    try { fs.readdirSync(pasta).filter(n => /^pokeidle-tabela-de-precos.*\.csv$/i.test(n)).forEach(n => arquivos.push(path.join(pasta, n))); } catch { /* pasta não existe */ }
  }
  for (const arq of arquivos) {
    const mtime = fs.statSync(arq).mtimeMs;
    if (cfg.importadosCsv[arq] === mtime) continue;
    importarCsv(arq);
    cfg.importadosCsv[arq] = mtime;
    salvarConfig();
  }
}

// ---- comandos do painel ----
const CAMPOS_NUM = ['esperaPaginaS', 'intervaloRecentesS', 'varreduraHoras', 'margemMin', 'lucroMin', 'amostraMin', 'precoMax', 'ouroPorGema', 'diariaOuro', 'diasRevenda', 'lucroMinOuro', 'precoMaxOuro', 'intervaloHistoricoS', 'diasLiquidez', 'chanceMin', 'notaMin', 'intervaloRankingMin'];
ipcMain.on('painel', (_e, cmd) => {
  switch (cmd.tipo) {
    case 'config': {
      const v = cmd.valores || {};
      for (const k of CAMPOS_NUM) if (v[k] !== undefined && Number.isFinite(Number(v[k]))) cfg[k] = Number(v[k]);
      cfg.esperaPaginaS = Math.max(2, cfg.esperaPaginaS);
      cfg.intervaloRecentesS = Math.max(20, cfg.intervaloRecentesS);
      cfg.intervaloHistoricoS = Math.max(15, cfg.intervaloHistoricoS);
      if (typeof v.moedaOuro === 'string' && /^[A-Za-z_]{2,12}$/.test(v.moedaOuro.trim())) cfg.moedaOuro = v.moedaOuro.trim();
      for (const k of ['ligado', 'taxaPorFaixa', 'avisarPC', 'coletarOuro', 'lerHistorico']) if (typeof v[k] === 'boolean') cfg[k] = v[k];
      if (typeof v.modeloPedido === 'string') cfg.modeloPedido = v.modeloPedido.trim();
      if (typeof v.topico === 'string' && (v.topico === '' || topicoValido(v.topico.trim()))) cfg.ntfy.topico = v.topico.trim();
      salvarConfig();
      break;
    }
    case 'modo': {
      modo = ['jogo', 'dividida'].includes(cmd.valor) ? cmd.valor : 'painel';
      cfg.modoTela = modo === 'dividida' ? 'dividida' : 'painel'; // reabre dividido se você deixou assim
      salvarConfig(); layout(); break;
    }
    case 'divisao': cfg.divisao = Math.min(0.75, Math.max(0.25, Number(cmd.valor) || 0.55)); salvarConfig(); layout(); break;
    case 'varrer': coletor.varrerAgora(); log('Varredura completa iniciada.'); break;
    case 'reconectar': reconectar(); break;
    case 'pasta': shell.openPath(app.getPath('userData')); break;
    case 'importar': {
      dialog.showOpenDialog({ title: 'Importar vendas (CSV do jogo)', properties: ['openFile', 'multiSelections'], filters: [{ name: 'CSV', extensions: ['csv'] }] })
        .then(r => { if (!r.canceled) r.filePaths.forEach(importarCsv); painel.webContents.send('evento', { tipo: 'config' }); });
      break;
    }
    case 'testar-ntfy': enviarNtfy({ titulo: 'Coletor do Mercado', mensagem: 'Teste: avisos funcionando!', tags: ['white_check_mark'] })
      .then(ok => painel.webContents.send('evento', { tipo: 'teste-ntfy', ok })); break;
  }
  painel.webContents.send('evento', { tipo: 'config' });
});

// Melhores notas só com o que ainda está na loja (vendido, sumido ou vencido sai sem esperar o próximo cálculo)
function melhoresAbertos() {
  const estados = banco.estadosDe(coletor.melhores.map(m => m.anuncioId));
  return coletor.melhores.filter(m => estados.get(m.anuncioId) === 'aberto');
}

ipcMain.handle('dados', () => ({
  cfg, status: coletor.status(), alertas: banco.ultimosAlertas(50), logs: logs.slice(0, 30),
  itens: banco.itensOuroGema(Date.now() - 864e5).map(it => ({ ...it,
    notaOport: notaItem({ ouroPorGema: it.ouroPorGema, referencia: cfg.ouroPorGema, porHora: Math.min(it.ouroPorHora ?? 0, it.gemaPorHora ?? 0) }) })),
  vendas: banco.resumoVendas(), melhores: melhoresAbertos(), ultimoRanking: coletor.ultimoRanking,
  modeloInfo: { vendas: modelo.total, carregadoEm: modelo.carregadoEm },
  maisVendidos: banco.pokemonMaisVendidos(Date.now() - 864e5),
  pasta: app.getPath('userData'), jogoUrl: jogo.webContents.getURL(),
}));

// ---- espécies e formas Mega (Mega é outra espécie no jogo: "Mega Metagross", "Mega Charizard X"...) ----
const ESP_LISTA = [...ESPECIES].map(([id, e]) => ({ id, nome: e.nome }));
function acharEspecie(nomeQ) {
  const n = nomeQ.toLowerCase();
  if (!n) return null;
  const exato = ESP_LISTA.find(e => e.nome.toLowerCase() === n);
  if (exato) return exato;
  const doBanco = banco.buscarEspeciePorNome(nomeQ);
  if (doBanco?.especie != null) return { id: doBanco.especie, nome: ESPECIES.get(doBanco.especie)?.nome || doBanco.nome };
  return ESP_LISTA.find(e => e.nome.toLowerCase().startsWith(n)) || ESP_LISTA.find(e => e.nome.toLowerCase().includes(n)) || null;
}
// Forma normal + as Megas que a espécie tem (vazio se não tem Mega)
function formasDe(esp) {
  const nomeBase = esp.nome.replace(/^Mega\s+/i, '').replace(/\s+[XYZ]$/, '');
  const re = new RegExp('^Mega ' + nomeBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '( [XYZ])?$', 'i');
  const base = ESP_LISTA.find(e => e.nome.toLowerCase() === nomeBase.toLowerCase()) || esp;
  return { base, megas: ESP_LISTA.filter(e => re.test(e.nome)).sort((a, b) => a.nome.localeCompare(b.nome)) };
}

// Consulta de preço justo: nome, forma (normal ou Mega), shiny e, opcionalmente, P, nota, nível, TM, IV
ipcMain.handle('consultar', (_e, q) => {
  if (q.listaNomes) return { nomes: ESP_LISTA.filter(e => !/^Mega /i.test(e.nome)).map(e => e.nome).sort() };
  const achada = acharEspecie(String(q.nome || '').trim());
  if (!achada) return { erro: 'Não achei esse pokemon.' };
  const formas = formasDe(achada);
  if (q.soFormas) return { base: formas.base.nome, megas: formas.megas.map(m => ({ id: m.id, nome: m.nome })), escolhida: achada.id };
  // Forma escolhida no formulário (id de uma Mega da espécie); sem escolha, a espécie digitada
  const forma = [formas.base, ...formas.megas].find(f => f.id === Number(q.forma)) || achada;
  const esp = { especie: forma.id, nome: forma.nome };
  const num = (v) => v === '' || v == null ? null : Number(v);
  const alvo = {
    id: -1, especie: esp.especie, shiny: q.shiny ? 1 : 0, tm: q.tm ? String(q.tm).toUpperCase() : '', aoe: q.aoe ? 1 : 0,
    p: num(q.p), nota: num(q.nota), nivel: num(q.nivel), refino: Number(q.refino) || 0, ivPrin: num(q.iv),
    preco: 1, moeda: q.moeda === 'ouro' ? (cfg.moedaOuro || 'gold') : 'orb', tipo: 'pokemon', vendedorId: -1,
  };
  const r = avaliar(alvo, banco.registrosDaEspecie(esp.especie, alvo.shiny, alvo.moeda), { ...cfg, precoMax: 0, precoMaxOuro: 0 });
  const dias = Math.max(1, Number(cfg.diasLiquidez) || 2);
  const est = modelo.estimar(alvo, { dias });
  let modeloRes = null;
  if (est) {
    const precos = [0.7, 0.85, 1, 1.15, 1.3, 1.5].map(f => Math.round(est.centro * f));
    modeloRes = {
      centro: est.centro, faixaMin: est.faixaMin, faixaMax: est.faixaMax, tempoH: est.tempoMedianoH, demoraAcima: est.demoraAcima,
      confianca: est.confianca, vendas: est.nVendas, mesmaEspecie: est.mesmaEspecie, dias,
      tabela: precos.map(x => ({ preco: x, chance: est.chance(x) })),
    };
  }
  // Vendas e anúncios abertos dessa forma; se você preencheu detalhes, só os parecidos
  const parecido = (x) => (alvo.p == null || x.p === alvo.p)
    && (alvo.nota == null || (x.nota != null && Math.abs(x.nota - alvo.nota) <= 0.15))
    && (alvo.nivel == null || (x.nivel != null && x.nivel >= alvo.nivel * 0.7 && x.nivel <= alvo.nivel * 1.3))
    && (!alvo.tm || String(x.tm || '').toUpperCase() === alvo.tm)
    && (alvo.ivPrin == null || x.ivPrin == null || Math.abs(x.ivPrin - alvo.ivPrin) <= 3);
  const vendas = banco.vendasDaEspecie(esp.especie, esp.nome, alvo.shiny).filter(parecido);
  const abertos = banco.abertosDaEspecie(esp.especie, alvo.shiny).filter(parecido);
  const filtrado = [alvo.p, alvo.nota, alvo.nivel, alvo.ivPrin].some(x => x != null) || !!alvo.tm;
  return { nome: esp.nome, moeda: alvo.moeda === 'orb' ? 'orb' : 'gold', ...r, modelo: modeloRes, listaVendas: vendas, listaLoja: abertos, filtrado, shiny: alvo.shiny };
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Coletor', submenu: [
      { label: 'Recarregar painel', click: () => painel.webContents.reload() },
      { label: 'DevTools do jogo', click: () => jogo.webContents.openDevTools({ mode: 'detach' }) },
      { label: 'DevTools do painel', click: () => painel.webContents.openDevTools({ mode: 'detach' }) },
      { type: 'separator' }, { role: 'quit', label: 'Sair' },
    ] },
    { label: 'Editar', submenu: [{ role: 'copy', label: 'Copiar' }, { role: 'paste', label: 'Colar' }, { role: 'selectAll', label: 'Selecionar tudo' }] },
  ]));
  cfg = lerConfig();
  banco = new Banco(path.join(app.getPath('userData'), 'mercado.sqlite'));
  coletor = new Coletor(banco, cfg);
  modelo = new Modelo();
  modelo.carregar(banco);
  coletor.modelo = modelo;
  setInterval(() => modelo.carregar(banco), 3600e3); // recarrega (inclui anúncios que venceram sem vender)
  coletor.on('flip', (a) => {
    log(descreverFlip(a));
    avisar(`${emGema(a) ? '💎 Flip em GEMA' : '🪙 Flip em OURO'}${a.notaOport != null ? ` (nota ${String(a.notaOport).replace('.', ',')})` : ''}: ${a.nome} por ${valor(a.preco, a)} (lucro ~${valor(a.lucro, a)})`,
      descreverFlip(a), 5, [emGema(a) ? 'gem' : 'coin']);
    painel?.webContents.send('evento', { tipo: 'flip' });
  });
  coletor.on('log', log);
  if (banco.moedasConsertadas) log(`${banco.moedasConsertadas} anúncio(s) tinham a moeda errada (o vendedor editou e trocou ouro/gema): corrigidos, e os flips calculados errado saíram da lista.`);
  if (banco.reanunciadosRetirados) log(`${banco.reanunciadosRetirados} anúncio(s) antigo(s) de pokemon que foram anunciados de novo: marcados como retirados (não aparecem mais em dobro).`);
  coletor.on('vendidos', () => painel?.webContents.send('evento', { tipo: 'vendidos' }));
  // Uma vez só: vendas que já estavam no banco antes desta versão. Depois disso, cada venda nova do histórico é cruzada na hora.
  if (!cfg.vendasCasadasV2) setTimeout(() => {
    try {
      const n = banco.casarVendasRecentes(Date.now() - 3 * 864e5);
      cfg.vendasCasadasV2 = Date.now(); salvarConfig();
      log(`${n} anúncio(s) que ainda constavam na loja aparecem no histórico de vendas: marcados como vendidos.`);
    } catch (e) { log('Não consegui cruzar vendas com anúncios: ' + e.message); }
  }, 3000);
  criarJanela();
  coletor.iniciar();
  procurarCsvNovos();
  setInterval(procurarCsvNovos, 5 * 60_000);
  log('Coletor aberto.');
});

app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('window-all-closed', () => app.quit());
