// Roda dentro de cada conta, antes da página do jogo.
// Olha só o texto NOVO que aparece na tela e avisa o processo principal.
const { ipcRenderer } = require('electron');

// Ajuste as palavras ao texto exato que o jogo mostra. A ordem importa: a primeira que bater vale.
const REGRAS = [
  { tipo: 'shiny',   palavras: ['shiny', '✨'] },
  { tipo: 'aviso',   palavras: ['Conta aberta em outro lugar', 'foi vendido'] },
  { tipo: 'captura', palavras: ['capturou', 'capturado', 'Capturado'] },
];
const ESPERA_MS = { shiny: 10_000, aviso: 60_000, captura: 60_000 }; // no máximo 1 aviso por tipo nesse tempo
const ultimo = {};

function checar(texto) {
  if (!texto || texto.length > 300) return; // ignora blocos grandes (menus, listas inteiras)
  const baixo = texto.toLowerCase();
  for (const regra of REGRAS) {
    if (regra.palavras.some(p => baixo.includes(p.toLowerCase()))) {
      const agora = Date.now();
      if (agora - (ultimo[regra.tipo] || 0) < ESPERA_MS[regra.tipo]) return;
      ultimo[regra.tipo] = agora;
      ipcRenderer.send('alerta', { tipo: regra.tipo, texto: texto.trim().slice(0, 200) });
      return;
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const obs = new MutationObserver((mudancas) => {
    for (const m of mudancas) {
      if (m.type === 'characterData') { checar(m.target.textContent); continue; }
      for (const n of m.addedNodes) checar(n.nodeType === 3 ? n.textContent : n.innerText);
    }
  });
  obs.observe(document.body, { childList: true, subtree: true, characterData: true });
});
