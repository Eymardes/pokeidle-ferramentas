# Meu Launcher (protótipo)

Até 4 contas de um jogo web numa janela só, cada uma com sessão isolada.

## Rodar
1. Instale o Node.js LTS (https://nodejs.org).
2. Nesta pasta: `npm install --save-dev electron electron-builder`
3. `npm start`

## Barra do topo
- **Abas**: uma conta por vez, ocupando a tela toda. Clique na aba para trocar, duplo clique para renomear, × duas vezes para remover (apaga o login dela).
- **Tela dividida**: escolha 1, 2, 3 ou 4 telas e qual conta vai em cada uma. 2 e 3 ficam lado a lado; 4 fica em grade 2×2. Escolher uma conta que já está noutra tela troca as duas de lugar.
- **+ Conta**: adiciona conta (máximo 4).
- Atalhos: Ctrl+1 abas, Ctrl+2 tela dividida, Ctrl+N nova conta, Ctrl+R recarrega todas.
- A configuração fica salva e volta igual ao reabrir. As contas escondidas continuam rodando.

## Notificação no celular (ntfy)
1. Instale o app **ntfy** no celular (Play Store ou App Store, gratuito, sem cadastro).
2. No launcher, clique em **🔔 Celular** na barra, depois em **Gerar** (cria um tópico difícil de adivinhar) e em **Salvar**.
3. No app ntfy, toque em **+** e assine o **mesmo tópico**, com o servidor padrão (ntfy.sh).
4. Clique em **Testar** no launcher: a notificação deve chegar no celular.
- Shiny chega com prioridade máxima (som/vibração mesmo no modo silencioso, se o app permitir). Avisos (conta aberta em outro lugar, venda) com prioridade alta.
- Capturas comuns vêm desligadas, porque podem ser muitas; ligue em "Avisar capturas comuns".
- O tópico do ntfy.sh é público: quem souber o nome lê as mensagens. Por isso use um nome aleatório e não coloque dados pessoais.
- As palavras que disparam cada alerta ficam no topo do `preload.js` (REGRAS). Ajuste para o texto exato que o jogo mostra.

## Gerar instalador
`npm run dist` (gera .exe no Windows, .dmg no Mac, .AppImage no Linux; cada um precisa ser gerado no próprio sistema ou numa CI).

## Arquivos
- main.js: janela, uma WebContentsView por conta (partição `persist:<id>`), layout de abas/grade, configuração, alertas.
- barra.html + barra-preload.js: a barra do topo (modos e configuração do celular).
- preload.js: observa o texto da página de cada conta e manda alerta quando aparece uma palavra da lista.
