// Processo principal: janela, barra do topo e uma "view" isolada por conta.
const { app, BaseWindow, WebContentsView, ipcMain, Notification, Menu, session } = require('electron');
const path = require('path');
const fs = require('fs');

const GAME_URL = 'https://pokeidle.io/';
const DISCORD_WEBHOOK = ''; // opcional: cole aqui a URL de um webhook do Discord
const MAX_CONTAS = 4;
const BARRA_ALTURA = 44;

// Configuração salva em userData/config.json
const configFile = () => path.join(app.getPath('userData'), 'config.json');
function lerConfig() {
  const padrao = {
    contas: [{ id: 'conta1', nome: 'Conta 1' }, { id: 'conta2', nome: 'Conta 2' }],
    modo: 'abas',      // 'abas' ou 'dividida'
    ativa: 'conta1',   // conta mostrada no modo abas
    telas: 2,          // 1 a 4, no modo dividida
    paineis: ['conta1', 'conta2', null, null], // conta de cada tela no modo dividida
    ntfy: { topico: '', capturas: false }, // notificação no celular (ntfy.sh)
  };
  try {
    const lido = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    return { ...padrao, ...lido, ntfy: { ...padrao.ntfy, ...(lido.ntfy || {}) } };
  }
  catch { return padrao; }
}
function salvarConfig() { fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2)); }

let win, barra, cfg;
const views = new Map(); // id da conta -> WebContentsView

function criarView(conta) {
  const view = new WebContentsView({
    webPreferences: {
      // O segredo do multi-conta: cada conta tem a sua partição,
      // com cookies, localStorage e IndexedDB próprios. "persist:" grava em disco.
      partition: `persist:${conta.id}`,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false, // continua rodando mesmo escondida
    },
  });
  view.webContents.loadURL(GAME_URL);
  view.webContents.setAudioMuted(true);
  view.webContents.setWindowOpenHandler(({ url }) => { view.webContents.loadURL(url); return { action: 'deny' }; });
  view.setVisible(false);
  win.contentView.addChildView(view);
  views.set(conta.id, view);
}

// Corrige a config se faltar conta ou sobrar referência
function normalizar() {
  const ids = cfg.contas.map(c => c.id);
  if (!ids.includes(cfg.ativa)) cfg.ativa = ids[0] ?? null;
  cfg.telas = Math.min(Math.max(1, Number(cfg.telas) || 1), MAX_CONTAS, Math.max(1, ids.length));
  cfg.paineis = Array.from({ length: MAX_CONTAS }, (_, i) => (ids.includes(cfg.paineis[i]) ? cfg.paineis[i] : null));
  // Preenche telas vazias com contas que ainda não aparecem
  for (let i = 0; i < cfg.telas; i++) {
    if (!cfg.paineis[i]) cfg.paineis[i] = ids.find(id => !cfg.paineis.slice(0, cfg.telas).includes(id)) ?? null;
  }
}

// Retângulos de cada tela no modo dividida
function grade(n, x, y, w, h) {
  if (n === 1) return [{ x, y, width: w, height: h }];
  if (n === 2) return [0, 1].map(i => ({ x: x + i * Math.floor(w / 2), y, width: Math.floor(w / 2), height: h }));
  if (n === 3) return [0, 1, 2].map(i => ({ x: x + i * Math.floor(w / 3), y, width: Math.floor(w / 3), height: h }));
  const cw = Math.floor(w / 2), ch = Math.floor(h / 2);
  return [0, 1, 2, 3].map(i => ({ x: x + (i % 2) * cw, y: y + Math.floor(i / 2) * ch, width: cw, height: ch }));
}

function layout() {
  if (!win) return;
  normalizar();
  const { width, height } = win.getContentBounds();
  barra.setBounds({ x: 0, y: 0, width, height: BARRA_ALTURA });
  const area = { x: 0, y: BARRA_ALTURA, w: width, h: Math.max(0, height - BARRA_ALTURA) };

  views.forEach(v => v.setVisible(false));
  if (cfg.modo === 'abas') {
    const v = views.get(cfg.ativa);
    if (v) { v.setBounds({ x: area.x, y: area.y, width: area.w, height: area.h }); v.setVisible(true); }
  } else {
    const rects = grade(cfg.telas, area.x, area.y, area.w, area.h);
    const usados = new Set();
    rects.forEach((r, i) => {
      const id = cfg.paineis[i];
      const v = views.get(id);
      if (v && !usados.has(id)) { usados.add(id); v.setBounds(r); v.setVisible(true); }
    });
  }
  barra.webContents.send('estado', { ...cfg, max: MAX_CONTAS });
}

function adicionarConta() {
  if (cfg.contas.length >= MAX_CONTAS) return;
  let n = 1;
  while (cfg.contas.some(c => c.id === `conta${n}`)) n++;
  const conta = { id: `conta${n}`, nome: `Conta ${n}` };
  cfg.contas.push(conta);
  criarView(conta);
  cfg.ativa = conta.id;
  salvarConfig();
  layout();
}

async function removerConta(id) {
  const v = views.get(id);
  if (!v) return;
  win.contentView.removeChildView(v);
  v.webContents.close();
  views.delete(id);
  cfg.contas = cfg.contas.filter(c => c.id !== id);
  await session.fromPartition(`persist:${id}`).clearStorageData(); // apaga o login dessa conta
  salvarConfig();
  layout();
}

// Comandos vindos da barra do topo
ipcMain.on('barra', (_e, cmd) => {
  switch (cmd.tipo) {
    case 'modo': cfg.modo = cmd.valor === 'dividida' ? 'dividida' : 'abas'; break;
    case 'ativa': cfg.ativa = cmd.valor; break;
    case 'telas': cfg.telas = Number(cmd.valor); break;
    case 'painel': {
      // Se a conta já está noutra tela, as duas trocam de lugar
      const outra = cfg.paineis.findIndex((id, i) => id === cmd.valor && i !== cmd.indice && i < cfg.telas);
      if (outra >= 0) cfg.paineis[outra] = cfg.paineis[cmd.indice];
      cfg.paineis[cmd.indice] = cmd.valor;
      break;
    }
    case 'renomear': {
      const c = cfg.contas.find(c => c.id === cmd.id);
      if (c && cmd.valor.trim()) c.nome = cmd.valor.trim().slice(0, 30);
      break;
    }
    case 'adicionar': return adicionarConta();
    case 'remover': return removerConta(cmd.id);
    case 'ntfy': {
      if (typeof cmd.topico === 'string') cfg.ntfy.topico = cmd.topico.trim();
      if (typeof cmd.capturas === 'boolean') cfg.ntfy.capturas = cmd.capturas;
      break;
    }
    case 'testar-ntfy': {
      enviarNtfy({ titulo: 'Meu Launcher', mensagem: 'Teste: as notificações estão funcionando!', tags: ['white_check_mark'] })
        .then(ok => barra.webContents.send('teste-ntfy', ok));
      return;
    }
    case 'recarregar': views.get(cmd.id)?.webContents.reload(); return;
    case 'pronta': break; // a barra carregou e quer o estado
  }
  salvarConfig();
  layout();
});

// ---- Notificação no celular pelo ntfy.sh ----
const NTFY_SERVIDOR = 'https://ntfy.sh';
const topicoValido = (t) => /^[A-Za-z0-9_-]{1,64}$/.test(t || '');

async function enviarNtfy({ titulo, mensagem, prioridade = 3, tags = [] }) {
  if (!topicoValido(cfg.ntfy.topico)) return false;
  try {
    // Publicação em JSON: aceita acentos no título e na mensagem
    const r = await fetch(NTFY_SERVIDOR, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: cfg.ntfy.topico, title: titulo, message: mensagem, priority: prioridade, tags }),
    });
    return r.ok;
  } catch (e) { console.error('ntfy falhou', e); return false; }
}

async function enviarDiscord(msg) {
  if (!DISCORD_WEBHOOK) return;
  try {
    await fetch(DISCORD_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: msg }) });
  } catch (e) { console.error('Discord falhou', e); }
}

// Alertas vindos do preload das contas: { tipo: 'shiny' | 'captura' | 'aviso', texto }
ipcMain.on('alerta', async (event, alerta) => {
  if (alerta.tipo === 'captura' && !cfg.ntfy.capturas) return; // capturas comuns só se ligadas
  const conta = cfg.contas.find(c => views.get(c.id)?.webContents === event.sender);
  const nome = conta?.nome ?? '?';
  const titulos = { shiny: '✨ Shiny!', captura: 'Captura', aviso: 'Aviso' };
  const titulo = `${titulos[alerta.tipo] ?? 'Alerta'} · ${nome}`;
  new Notification({ title: titulo, body: alerta.texto }).show();
  enviarDiscord(`[${nome}] ${alerta.texto}`);
  enviarNtfy({
    titulo,
    mensagem: alerta.texto,
    prioridade: alerta.tipo === 'shiny' ? 5 : alerta.tipo === 'aviso' ? 4 : 3,
    tags: alerta.tipo === 'shiny' ? ['sparkles'] : alerta.tipo === 'aviso' ? ['warning'] : ['tada'],
  });
});

function montarMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Contas', submenu: [
      { label: 'Adicionar conta', accelerator: 'CmdOrCtrl+N', click: adicionarConta },
      { label: 'Recarregar todas', accelerator: 'CmdOrCtrl+R', click: () => views.forEach(v => v.webContents.reload()) },
      { type: 'separator' },
      { role: 'quit', label: 'Sair' },
    ]},
    { label: 'Ver', submenu: [
      { label: 'Modo abas', accelerator: 'CmdOrCtrl+1', click: () => { cfg.modo = 'abas'; salvarConfig(); layout(); } },
      { label: 'Modo tela dividida', accelerator: 'CmdOrCtrl+2', click: () => { cfg.modo = 'dividida'; salvarConfig(); layout(); } },
      { type: 'separator' },
      { label: 'DevTools da conta visível', click: () => views.get(cfg.modo === 'abas' ? cfg.ativa : cfg.paineis[0])?.webContents.openDevTools({ mode: 'detach' }) },
      { label: 'DevTools da barra', click: () => barra.webContents.openDevTools({ mode: 'detach' }) },
    ]},
  ]));
}

app.whenReady().then(() => {
  win = new BaseWindow({ width: 1400, height: 900, title: 'Meu Launcher' });
  cfg = lerConfig();
  cfg.contas = cfg.contas.slice(0, MAX_CONTAS);

  barra = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'barra-preload.js'), contextIsolation: true, sandbox: true },
  });
  barra.webContents.loadFile(path.join(__dirname, 'barra.html'));
  win.contentView.addChildView(barra);

  cfg.contas.forEach(criarView);
  layout();
  win.on('resize', layout);
  montarMenu();
});

app.on('window-all-closed', () => app.quit());
