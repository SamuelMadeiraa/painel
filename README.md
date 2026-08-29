# Painel multi-WhatsApp

Painel web que conecta **vários números de WhatsApp ao mesmo tempo**, mostra as conversas
de todos numa tela só e permite responder. Cada número entra lendo um QR code na própria
página (ou por código de 8 dígitos, sem QR).

## Como abrir

O servidor precisa estar rodando. Num terminal:

```bash
npm --prefix wa-panel start
```

Depois abra no navegador:

```
http://localhost:3333
```

Na primeira vez ele pede o **token do painel** — é o valor de `PANEL_TOKEN` no
`wa-panel/.env`. Ele fica salvo no navegador; só pede de novo se você trocar o token
ou limpar os dados do site.

> Digite o endereço completo com `http://`. Só `localhost:3333` faz o Chrome pesquisar
> no Google em vez de abrir. E abrir o `index.html` clicando no arquivo **não funciona**:
> o painel precisa do servidor para conversar com o WhatsApp.

## Cadastrar os números

1. Botão **Conexões** no topo da coluna da esquerda.
2. No card **+ Novo número**, dê um apelido à linha (`comercial`, `suporte`, `financeiro`…)
   e clique em **Gerar QR code**.
3. O QR aparece no próprio card. No celular daquele número:
   **WhatsApp › Aparelhos conectados › Conectar aparelho** e leia o código.
4. Repita para os outros números. Os cards ficam lado a lado, então dá para deixar
   vários QRs abertos ao mesmo tempo e ir escaneando um celular de cada vez.

O QR expira em ~20 segundos e é renovado sozinho na tela. Se um número travar em
"erro", use **Reconectar** no card.

**Alternativa sem QR:** botão **Usar código** no card. Você informa o número com DDI e DDD
(ex: `5511999998888`) e o painel devolve um código de 8 dígitos para digitar em
**Aparelhos conectados › Conectar com número de telefone**.

## Como funciona por dentro

```
public/index.html   painel (uma página, sem build)
src/index.js        HTTP + WebSocket: rotas da API e ponte de eventos em tempo real
src/sessions.js     gerenciador multi-sessão (Baileys) — uma conexão por número
src/store.js        SQLite: chats e mensagens de todos os números
data/auth/<id>/     credenciais de cada número (é o que mantém a sessão viva)
data/panel.db       histórico
```

O motor é o **Baileys**, que fala o protocolo multi-device do WhatsApp por WebSocket —
sem abrir um Chrome por número. É isso que torna 7, 15 ou 30 linhas viáveis: cada sessão
custa dezenas de MB, não os ~400 MB de um navegador headless. Um VPS de 2 GB segura
folgado as 7 linhas que você pediu.

As credenciais em `data/auth/` são o equivalente ao "aparelho conectado". Apagou a pasta,
o número cai e precisa ler o QR de novo. No boot, `restoreAll()` religa sozinho tudo que
tem credencial salva — reiniciar o servidor não derruba os números.

### API

Todas as rotas exigem o header `x-panel-token`.

| Método | Rota | O quê |
| --- | --- | --- |
| `GET` | `/api/sessions` | Lista os números e o estado de cada um |
| `POST` | `/api/sessions` | `{id}` — cria e começa a gerar QR |
| `POST` | `/api/sessions/:id/start` | Reconecta |
| `POST` | `/api/sessions/:id/stop` | Desliga sem apagar credencial |
| `POST` | `/api/sessions/:id/pair` | `{phone}` — código de 8 dígitos |
| `DELETE` | `/api/sessions/:id` | Desconecta o aparelho e apaga o histórico |
| `GET` | `/api/sessions/:id/chats` | Conversas |
| `GET` | `/api/sessions/:id/chats/:jid/messages` | Últimas 80 mensagens |
| `POST` | `/api/sessions/:id/send` | `{jid, text}` |

Eventos de WebSocket: `session` (status/QR mudou) e `message` (mensagem nova).

## O que ainda não tem

Foi construído o núcleo — conectar N números, ver e responder texto. Falta, em ordem de
utilidade:

- **Mídia**: imagens, áudios e documentos aparecem como `[image]`, `[audio]`. Receber o
  arquivo exige `downloadMediaMessage` do Baileys e um diretório servido estaticamente.
- **Usuários**: hoje há um token único. Para vários atendentes, cada um com suas linhas,
  troque por login e uma tabela de permissões por sessão.
- **Histórico antigo**: o painel guarda o que chega **a partir da conexão**. As conversas
  anteriores não vêm (`syncFullHistory: false`, de propósito — ligar isso deixa a entrada
  pesada). Dá para ligar depois.
- **Atribuição e status** (aberto/pendente/resolvido), notas internas, etiquetas.

## Antes de colocar num servidor

1. **Tire de dentro do OneDrive.** A pasta `data/` é escrita a todo momento e o
   OneDrive sincronizando por cima corrompe credencial de sessão. Em produção use
   `DATA_DIR=/var/lib/wa-panel`.
2. **Troque o `PANEL_TOKEN`** e ponha o painel atrás de HTTPS. Ele lê conversas de
   clientes: exposto na porta 3333 sem TLS, tudo trafega em texto puro.
3. **Backup do `data/`** — é o que evita reescanear 7 QRs depois de um incidente.
4. **LGPD**: você passa a armazenar conversa de cliente num banco seu. Isso pede base
   legal, política de retenção e um caminho de exclusão.

### Risco que você precisa conhecer

Baileys é uma implementação **não oficial** do protocolo. Funciona bem e é o que roda por
baixo da maioria dos painéis do mercado brasileiro, mas contraria os Termos de Serviço do
WhatsApp, e a Meta pode banir o número — sem aviso e sem recurso. O risco sobe com
disparo em massa, número novo sem histórico e volume alto de mensagens não solicitadas.

A alternativa oficial é a **WhatsApp Cloud API** da Meta: não bane, mas exige verificação
da empresa, cobra por conversa, obriga template aprovado para iniciar contato fora da
janela de 24h, e o número deixa de funcionar no app comum do celular. Dá para trocar o
motor mantendo este painel: `sessions.js` é a única peça que conhece o Baileys.

## Docker

```bash
docker compose up -d
```

O volume `wa-data` guarda credenciais e histórico fora do container.
