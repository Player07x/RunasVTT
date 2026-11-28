# ADR 0022: Ignorar Escuridão e andar com o teclado na câmera travada

- **Status:** aceita (2026-11-28)
- **Complementa:** ADR 0012 (visão, luz e névoa), ADR 0017 e ADR 0019 (o jogador move o token do próprio assento)

## Contexto
O usuário pediu duas coisas pequenas:
1. Uma opção no token, "Ignorar Escuridão", para o jogador enxergar dentro da escuridão, **sem** passar a enxergar através da névoa de guerra.
2. Com a câmera travada, o jogador anda com o token pelo WASD. A Vista dos Jogadores ainda não tinha uma opção de travar a câmera.

## Decisão
- **`TokenVision.ignoreDarkness`** (padrão `false`; tokens antigos são normalizados com `false`, sem migração):
  - o observador trata toda a **linha de visão** como iluminada, em qualquer distância, como a luz do dia, mas só para ele;
  - a linha de visão continua recortada por paredes e portas fechadas, então o outro lado de uma parede segue sob a névoa, e só o que está na linha de visão entra nas áreas exploradas;
  - na tela, a escuridão some por inteiro nessa área (a visão no escuro comum a remove só pela metade);
  - continua sendo calculado no processo principal (`computeVision`, `isPointVisible`, `visibleCells`), e a projeção dos jogadores só envia o que os aliados enxergam (ADR 0012). A visão de um token não sai do VTT; só a flag vai junto dos polígonos já enviados.
- **Câmera travada na Vista dos Jogadores** (botão na barra, só para quem entrou num assento; preferência guardada no navegador):
  - a câmera centraliza no token "Jogador" do assento sempre que ele muda de lugar;
  - as teclas de direção (WASD e setas) andam uma célula por toque, e uma a cada 180 ms com a tecla segurada; destravada, elas voltam a mover a câmera;
  - cada passo é o **mesmo pedido** `{ type: "move", tokenId, x, y }` de arrastar. O VTT valida tudo como antes (assento, categoria, travado, mapa, paredes); não há pedido novo de espectador;
  - o passo aparece na hora e volta ao lugar se o VTT recusar. Toques rápidos são limitados no cliente para não bater no limite de 8 pedidos por segundo do servidor.

## Consequências
- A visão é compartilhada como antes: um aliado com Ignorar Escuridão clareia a área dele na tela de todos os espectadores, do mesmo jeito que a visão no escuro já fazia.
- Sem o movimento liberado pelo mestre, a câmera travada só segue o token, e as teclas não fazem nada.
