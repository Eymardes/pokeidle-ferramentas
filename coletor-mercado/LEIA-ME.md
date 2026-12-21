# Coletor do Mercado (PokeIdle)

Programa que fica aberto no seu PC, lê os anúncios de pokemon em Gemas do Mercado da Comunidade,
guarda o histórico num banco local (SQLite) e avisa quando aparece um **flip**: um pokemon anunciado
bem abaixo do preço de outros parecidos.

**Ele só lê.** Nunca compra, vende ou anuncia. A compra é sempre você, pelo jogo.

## Instalar e abrir
1. Precisa do Node.js LTS (o mesmo do launcher).
2. Descompacte o zip, abra um terminal na pasta `coletor-mercado` e rode `npm install` (uma vez só).
3. `npm start`.

## Primeira vez
1. Clique em **Ver o jogo / fazer login** e entre na conta que vai coletar. O login fica guardado pelo
   próprio Chromium deste app (no cofre do sistema), não num arquivo de texto. Depois clique em **Voltar ao painel**.
2. **Use de preferência uma conta secundária.** O jogo aceita uma conexão por conta: se o coletor usar a sua
   conta principal e você abrir o jogo em outro lugar, o coletor é derrubado. Nesse caso ele **para sozinho,
   fecha a página e não reconecta** (para não derrubar você de volta). Quando terminar de jogar, clique em **Reconectar**.
3. Ao abrir pela primeira vez ele faz uma **leitura completa** do Mercado (umas 600 páginas, 1 a cada 4 s,
   perto de 40 a 50 minutos). Os avisos começam depois disso.
4. Para receber no celular, cole o mesmo **tópico ntfy** do launcher em Avisos e clique **Salvar** e **Testar**.
5. Para ele coletar "com o jogo desligado", basta deixar o coletor aberto (pode minimizar). Fechar a janela encerra o coletor.

## Tela dividida
- **◧ Dividir tela** põe o jogo à esquerda e o painel à direita. ◀ e ▶ mudam quanto da janela fica para o jogo.
- **⬜ Só o jogo** deixa o jogo na janela toda; **✕ Fechar o jogo** volta só para o painel (o jogo continua coletando escondido).
- O coletor lembra se você deixou a tela dividida e reabre assim.
- Se você mexer no Mercado pelo jogo, a coleta espera 30 segundos depois do último uso para não atrapalhar.

## Ritmo (para não pesar no servidor)
- 1 pedido a cada 4 s no mínimo (o mesmo de você trocando de página no Mercado). Não dá para baixar de 2 s.
- Olha a página 1 dos recentes a cada 60 s (e logo depois de um anúncio no alto-falante).
- Leitura completa a cada 12 h. Antes de avisar um flip, relê só os anúncios daquela espécie para conferir.
- Se você mexer no Mercado pela tela do jogo dentro do coletor, ele espera 30 segundos depois do último uso.

## Como calcula
- **Parecidos**: mesma espécie, shiny, TM e AoE; mesma P; nota ±0,1; nível até 25% de diferença; refino ±1.
  Se tiver menos que o mínimo, afrouxa (nota ±0,2/±0,35, nível até 1,6x/2,5x, P ±1).
- **Revenda** (conservadora): o menor entre o anúncio parecido mais barato menos 1, a mediana dos anúncios
  e a mediana das prováveis vendas.
- **Lucro** = revenda − taxa − diária − preço de compra. Taxa de pokemon em Gemas por faixa: 13% até 500,
  10% de 501 a 5.000, 7,5% acima (desmarque "Taxa por faixa" se o jogo cobrar a faixa sobre o valor inteiro).
  Diária: 100 mil de ouro por dia, convertida em gemas pelo "Ouro por gema".
- Avisa se margem ≥ 20%, lucro ≥ 20 gemas, 3 parecidos ou mais e preço até 5.000 (tudo ajustável).
- **Prováveis vendas**: anúncio que sumiu antes do prazo. Pode ser cancelamento, então é uma aproximação.
- A retenção de 2 minutos do Mercado continua valendo: o aviso diz a hora em que ele fica comprável.

## Vendas reais, direto do jogo
- A cada 30 s o coletor lê o **histórico global de vendas** do Mercado (o mesmo da tela do jogo), da página 0 até
  chegar nas vendas que já tem. Na primeira vez pega umas 300 vendas para trás. Dá para desligar ou mudar o intervalo em Configurações.
- Essas vendas entram no preço justo dos flips (preço de venda de verdade, com espécie, nível, P, nota, TM e refino).
- Aba **📈 Vendas e Ouro → Gema**: preço mediano, ouro por gema e **quanto vende por hora** (🪙/h e 💎/h) de cada item,
  e os **pokemon mais vendidos** nas últimas 24 h. O tempo com o coletor desligado não entra na conta por hora.
- Se o CSV e a leitura do jogo cobrem o mesmo horário, vale só a leitura do jogo (não conta duas vezes).

## Vendas concluídas e Ouro → Gema (CSV)
- No jogo, exporte a **tabela de preços** (o CSV `pokeidle-tabela-de-precos-....csv`). Se ele cair na pasta Downloads,
  o coletor importa sozinho (ao abrir e a cada 5 minutos). Se estiver em outro lugar, use **Importar vendas (CSV)**.
  Importar o mesmo arquivo de novo não duplica nada.
- As vendas de pokemon em gema entram no cálculo do flip como vendas de verdade (melhor que só "anúncio que sumiu").
- A tabela **Ouro → Gema** mostra, para cada item vendido nas duas moedas, quanto ouro custa cada gema líquida
  (mediana em ouro ÷ mediana em gema × 0,85, porque item em gema paga 15%). Quanto menor, melhor.
- Ficam fora: vendas para a própria conta secundária (ex.: Fulano → Fulano2), pedras de evolução (pedra comprada
  fica presa à conta, não dá para revender) e itens com menos de 3 vendas em gema.

## Modelo de preço, liquidez e Nota de oportunidade
Tudo roda no seu PC, sem serviço externo (arquivo `modelo.js`).
- **Preço justo**: k vizinhos mais próximos com peso sobre as **vendas reais** do histórico (últimos 21 dias). Cada venda
  pesa mais quanto mais parecida: espécie, shiny, moeda, Nota da Calculadora, nível, P, TM, AoE, refino, IV do stat principal
  (ATK ou SP.ATK) e quão recente é.
- **Pokemon raro** (poucas vendas da espécie): o modelo completa com espécies parecidas (mesma forma de captura, hunt,
  BST e dificuldade de captura, da Pokedex em `especies.json`). A confiança cai para "baixa" e o aviso só sai se a margem
  esperada for 3× a mínima, com "⚠️ confira".
- **Liquidez**: o jogo informa quando o preço foi colocado (`precoEm`), então dá para medir quanto tempo cada venda levou.
  Anúncios que venceram sem vender contam como "nesse preço não saiu". Com isso o modelo calcula a **chance de vender em N dias**
  para cada preço e o **prazo típico**, e mostra "parecidos vendem por A a B em ~D".
- **Revenda sugerida**: o preço que dá o maior **lucro esperado** = chance de vender × (o que você recebe − o que pagou),
  sem passar do anúncio parecido mais barato que já está à venda.
- **Nota de oportunidade (0 a 10)**: lucro esperado sobre o preço × chance de vender × confiança. Não é a Nota da Calculadora.
  Para itens (comprar em ouro e vender em gema), a nota usa ouro por gema comparado à sua referência e quanto vende por hora.
- **Aba 🏆 Melhores notas**: todos os pokemon à venda agora, com as maiores notas no topo (refeita a cada 5 min), e os itens.
- **Quanto vale?** mostra a faixa que vende, o prazo, o preço a partir do qual demora e uma tabelinha "se anunciar por X,
  chance de vender em N dias". Bom para precificar os seus.
- Configurações: prazo para revender (padrão 2 dias), chance mínima (50%), nota mínima, margem e lucro esperados mínimos.
- O modelo melhora com o tempo: quanto mais horas o coletor fica ligado lendo o histórico, mais vendas ele tem.

## Gema ou ouro
- Cada flip vem com um selo: **💎 Gema** (azul) ou **🪙 Ouro** (dourado). Os valores aparecem com a moeda
  (`120 💎`, `48,5M 🪙`) e o aviso do PC/celular começa com "💎 Flip em GEMA" ou "🪙 Flip em OURO".
- Na aba Flips dá para filtrar: Todos, Só gema, Só ouro. Em Melhores notas: Todos, Ouro, Gemas.
- Se o vendedor edita o anúncio e troca a moeda (ex.: 1 bilhão de ouro para 600 gemas), o coletor passa a usar a moeda nova.
- Flips em ouro vêm **desligados**. Ligue em Configurações > "Flips em ouro". Eles têm lucro mínimo e preço máximo
  próprios (em ouro) e usam a taxa de 15% do anúncio em ouro. A leitura completa passa a ler gema e depois ouro.
- O "Código da moeda ouro" é o valor de `moeda` que o jogo manda quando você escolhe Ouro no Mercado
  (o de gema é `orb`). Vem como `gold`; se no DevTools aparecer outro, troque ali.

## Quanto vale?
No painel, a caixa **Quanto vale?** usa o mesmo cálculo para você precificar os seus pokemon.
- Digite o pokemon (tem autocompletar). Se a espécie tem Mega, aparece o campo **Mega** (Não / Sim, ou Mega X / Mega Y);
  se não tem, ele não aparece. **Shiny**: Não / Sim.
- **Mais detalhes** (recolhível): nível, P, nota, TM e IV do stat principal. São opcionais.
- Embaixo aparecem duas listas daquela forma (normal ou Mega, shiny ou não): **À venda na loja agora** (anúncios abertos,
  do mais barato) e **Vendidos** (vendas concluídas com data, preço, vendedor e comprador, as mais novas primeiro).
  Sem detalhes, mostra todos; com detalhes, só os parecidos (mesma P, nota ±0,15, nível ±30%, mesmo TM, IV ±3).

## Vendidos saem das listas na hora
- Cada venda nova do histórico é comparada com os anúncios abertos: mesmo vendedor, espécie, shiny, moeda, nível, P e nota.
  Se bater, o anúncio vira **vendido** e sai na hora da aba **Melhores notas** e da aba **Flips**.
- A tabela Melhores notas também esconde o que sumiu ou venceu desde o último cálculo.
- Na aba Flips, os que já saíram da loja ficam escondidos; marque "mostrar os que já saíram" para vê-los (aparecem como "vendido ✓").
- Na primeira vez que esta versão abre, ela cruza as vendas dos últimos 3 dias que já estavam no banco.
- **Reanunciado**: se o mesmo pokemon aparece num anúncio novo (o vendedor tirou e pôs de novo, com outro preço),
  o anúncio antigo vira "retirado" e não aparece mais em dobro.
- **Retirado sem reanunciar**: o coletor relê a espécie dos 20 primeiros de Melhores notas a cada 20 minutos;
  o que não está mais na loja sai da lista. Os demais saem na leitura completa (a cada 12 h).

## Os dados
Botão **Abrir pasta dos dados**: `mercado.sqlite` (abre no DB Browser for SQLite) e `config.json`.
Tabelas: `anuncios` (um por anúncio, com estado aberto/vendido/sumiu/expirou), `precos` (mudanças de preço),
`alertas` e `varreduras`.

## Se não coletar
- "jogo sem conexão": faça login em **Ver o jogo**.
- "o jogo não respondeu": o formato do pedido pode ter mudado. No jogo, abra o Mercado, aperte F12, aba
  Rede (Network), filtro WS, clique na conexão, aba Mensagens, copie uma mensagem `market.listar` que o jogo mandou
  e cole em **Avançado: pedido do Mercado**. Salve.
- O menu **Coletor > DevTools do jogo** abre o DevTools da página escondida.

## Arquivos
- main.js: janela, jogo escondido, avisos (PC e ntfy), configuração.
- coletor.js: lê o WebSocket do jogo pelo protocolo do DevTools e faz os pedidos espaçados.
- analise.js: taxa, parecidos, revenda e lucro.
- banco.js: SQLite (embutido no Electron, não precisa instalar nada).
- painel.html: a tela. jogo-preload.js: percebe "Conta aberta em outro lugar".
