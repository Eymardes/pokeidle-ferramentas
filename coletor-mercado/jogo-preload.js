// Roda dentro da página do jogo. Só observa o texto da tela para saber se a conta
// foi aberta em outro lugar (aí o coletor larga a conta e não reconecta sozinho).
const { ipcRenderer } = require('electron');
const FRASES = ['conta aberta em outro lugar', 'opened elsewhere', 'abierta en otro lugar'];
function checar(texto) {
  if (!texto || texto.length > 400) return;
  const t = texto.toLowerCase();
  if (FRASES.some(f => t.includes(f))) ipcRenderer.send('jogo-texto', 'derrubado');
}
window.addEventListener('DOMContentLoaded', () => {
  new MutationObserver((mudancas) => {
    for (const m of mudancas) {
      if (m.type === 'characterData') { checar(m.target.textContent); continue; }
      for (const n of m.addedNodes) checar(n.nodeType === 3 ? n.textContent : n.innerText);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
});
