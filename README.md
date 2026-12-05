# IMVU Radar — Web

Versão web do **IMVU Radar**: qualquer pessoa digita um nick e vê, em tempo real, em qual sala a conta está, a privacidade da sala, o link direto `imvu://room/...` e os ocupantes com avatar 2D.

## Online agora

- **Site:** https://ronilsondesouza045-beep.github.io/imvu-site/
- **Backend:** a URL fica em `frontend/config.js` (`window.RADAR_BACKEND`); é a fonte da verdade.

### Onde o backend roda hoje

O backend roda **nesta máquina Windows** e é exposto por um **Cloudflare Quick Tunnel** (HTTPS/WSS).
Motivo: o IMVU bloqueia a saída do Fly.io (TCP 443 dá timeout) e os serviços do Render estão suspensos
por billing. A internet da máquina alcança o IMVU normalmente.

O supervisor `scripts/run-local.ps1` roda pela tarefa agendada **IMVURadarLocal** no logon e:

1. mantém `node server.js` vivo na porta `8080` (uma única instância);
2. sobe o `cloudflared tunnel --url http://localhost:8080`;
3. quando o túnel muda de URL, grava em `frontend/config.js`, faz commit e push;
4. o GitHub Pages republica sozinho pelo workflow `.github/workflows/pages.yml`.

O `keepalive` do GitHub Actions lê a URL de `frontend/config.js` e pinga `/health`.

Regras operacionais:

- a máquina precisa ficar ligada e com o usuário logado (a tarefa é por logon);
- se reiniciar, o túnel muda de URL e o supervisor atualiza o `config.js` sozinho;
- para parar tudo: `Stop-ScheduledTask -TaskName IMVURadarLocal`.

### Guardião (IA)

- Cérebro: NVIDIA NIM (`NVIDIA_MODEL`) + busca na internet (Tavily).
- `.env` é a fonte da verdade para `NVIDIA_API_KEY`, `NVIDIA_MODEL` e `TAVILY_API_KEY`; variáveis globais antigas do Windows não sobrescrevem.
- Quem fala com o bot é gravado em `guardiao_falantes` e consultável em `GET /api/bot/speakers?roomId=123456-1`.
- O bot fica fixo na sala: `POST /api/bot/leave` responde **403**. Para liberar, defina `BOT_ADMIN_TOKEN` no `.env` e envie o header `x-admin-token`.

### IP / proxy (anti-ban)

- `IMVU_PROXY` no `backend/.env` roteia **só o IMVU** (REST + WebSocket/IMQ); NVIDIA, Tavily e o resto da internet continuam saindo direto.
- Use **proxy residencial com sessão fixa (sticky)**, um IP por conta. IP de datacenter ou rotação a cada request aumenta muito o risco de ban.
- `GET /health` mostra o campo `proxy` para confirmar que está ativo.
- O proxy muda o IP, não o comportamento: mantenha o mesmo user-agent, não logue a mesma conta de casa e do proxy ao mesmo tempo e não aumente o ritmo de mensagens.

O backend foi escrito em Node.js replicando o que o app Android (Kotlin) já faz:

- login na API do IMVU → `sauce` + `cid` + `session_id`
- resolução de nick → `cid`
- leitura de salas, roster e `avatar_portrait_image`
- conexão no WebSocket do IMVU (IMQ), assinatura das filas `chat-<cid>-*`
- eventos de entrada/saída em tempo real

```
frontend (HTML/JS/Tailwind)
        │  WebSocket (JSON)
        ▼
backend Node.js (Express + ws)
        │  REST + WebSocket
        ▼
api.imvu.com  +  wss://wss-imq.imvu.com/streaming/imvu_pre
```

---

## Estrutura

```
imvu-site/
├─ backend/
│  ├─ server.js          # Express + WebSocketServer + /health + /api/avatar
│  ├─ src/
│  │  ├─ imvu.js         # REST do IMVU (login, resolve, sala, roster, avatar)
│  │  ├─ imq.js          # IMQ (connect, subscribe, unsubscribe, presença)
│  │  ├─ tracker.js      # rastreador de presença
│  │  ├─ aiEngine.js     # IA do Guardião via NVIDIA NIM + Tavily
│  │  ├─ subscriptions.js# assinatura do Guardião no SQLite
│  │  ├─ detective.js    # Modo Detetive (multi-tenant)
│  │  └─ guardianBot.js  # bot de companhia (@imvu/client)
│  ├─ package.json
│  ├─ .env               # credenciais + portas (NÃO commitar)
│  └─ .env.example
├─ frontend/
│  ├─ index.html
│  ├─ style.css
│  ├─ app.js             # rastreador
│  ├─ guardian.js        # aba Ferramentas para Sala (Guardião)
│  ├─ sw.js / manifest.json / icons/
│  ├─ config.js          # URL do backend no deploy
│  └─ vercel.json
├─ render.yaml
└─ README.md
```

---

## Rodar localmente

Requisitos: **Node.js 20+** (testado no Node 24) e npm.

### 1. Backend

```powershell
cd C:\Users\ronis\Desktop\imvu-site\backend
npm install
node server.js
```

O backend sobe em **http://localhost:8080**. Ele já serve o frontend em `/`, então basta abrir:

```
http://localhost:8080
```

Teste rápido:

```powershell
curl.exe http://localhost:8080/health
curl.exe "http://localhost:8080/api/resolve?nick=tropinha1"
```

### 2. Frontend separado (opcional)

Se quiser rodar o frontend fora do backend:

```powershell
cd C:\Users\ronis\Desktop\imvu-site\frontend
npx serve -l 5500
```

Abra com a URL do backend explícita:

```
http://localhost:5500/?backend=http://localhost:8080
```

Ou edite `frontend/config.js`:

```js
window.RADAR_BACKEND = "http://localhost:8080";
```

### 3. Variáveis do backend

`backend/.env`:

```env
PORT=8080
IMVU_USER=sua_conta
IMVU_PASS=sua_senha
CORS_ORIGIN=*
# URL publica do frontend usada nos links de notificacao
PUBLIC_SITE_URL=https://ronilsondesouza045-beep.github.io/imvu-site
MAX_WATCHERS=20
TARGET_ROOM_SCAN=800
OWN_ROOM_SCAN=120
CATVU_RETRY_MS=20000

# Guardião de Sala (conta separada; para usar a conta do rastreador, BOT_ALLOW_SAME_ACCOUNT=1)
BOT_EMAIL=seu_email_do_bot@gmail.com
BOT_PASSWORD=sua_senha_do_bot
BOT_USERNAME=nome_do_bot
BOT_ALLOW_SAME_ACCOUNT=0
BOT_SEND_INTERVAL_MS=1500
GUARDIAN_COOLDOWN_MS=5000
GUARDIAN_TRIAL_HOURS=720
# IA do Guardião (NVIDIA NIM)
NVIDIA_API_KEY=nvapi-sua_chave_nova_aqui
NVIDIA_MODEL=nvidia/nemotron-3.5-lightning-30b-a3b
TAVILY_API_KEY=sua_chave_tavily
```

| Variável | Para que serve |
|---|---|
| `IMVU_USER` / `IMVU_PASS` | conta usada pelo rastreador para login e IMQ |
| `BOT_EMAIL` / `BOT_USERNAME` / `BOT_PASSWORD` | conta do Guardião (recomendado: separada do rastreador) |
| `BOT_ALLOW_SAME_ACCOUNT` | `1` permite reutilizar a conta do rastreador no bot; padrão `0` (bloqueia) |
| `BOT_SEND_INTERVAL_MS` | intervalo mínimo entre mensagens do bot (padrão 1500 ms) |
| `GUARDIAN_COOLDOWN_MS` | intervalo mínimo entre respostas para a mesma pessoa (padrão 5000 ms) |
| `GUARDIAN_TRIAL_HOURS` | duração da ativação/renovação da assinatura da sala (padrão 720 h) |
| `LOCATE_INTERVAL_MS` | intervalo de consulta ao índice de salas no `!localizar` (padrão 20000 ms) |
| `LOCATE_API_INTERVAL_MS` | intervalo da checagem completa (tracker/API/Catvu) do `!localizar` (padrão 600000 ms = 10 min) |
| `LOCATE_MAX_MS` | tempo máximo da busca em segundo plano do `!localizar` (padrão 86400000 ms = 24 h) |
| `LOCATE_REWATCH_MS` | intervalo para reexecutar o watch do `!localizar` (equivalente a apertar Vigiar de novo; padrão 60000 ms) |
| `NVIDIA_API_KEY` | chave da NVIDIA NIM (https://build.nvidia.com) usada pelo cérebro do Guardião |
| `NVIDIA_MODEL` | modelo NVIDIA NIM (padrão `nvidia/nemotron-3.5-lightning-30b-a3b`); a resposta usa streaming e separa `reasoning_content` (log interno) de `content` (chat) |
| `NVIDIA_TIMEOUT_MS` | tempo máximo da resposta da IA em ms (padrão 90000) |
| `NVIDIA_MIN_INTERVAL_MS` | intervalo global mínimo entre chamadas à IA em ms (padrão 4500) |
| `TAVILY_API_KEY` | chave gratuita da Tavily (https://tavily.com) usada nas buscas de contexto |
| `CORS_ORIGIN` | `*` ou lista de origens separadas por vírgula |
| `MAX_WATCHERS` | limite de navegadores vigiando ao mesmo tempo |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | chaves Web Push (gere com `npx web-push generate-vapid-keys --json`) |
| `VAPID_SUBJECT` | contato do VAPID, ex. `mailto:seu@email` |
| `PUBLIC_SITE_URL` | URL pública do frontend usada no clique da notificação (padrão: `https://ronilsondesouza045-beep.github.io/imvu-site`). O antigo `SITE_URL` ainda é lido como fallback. |
| `ALERT_TTL_MS` | quanto tempo um alerta push fica ativo (padrão 24h) |
| `MAX_ALERTS` | limite de assinaturas push simultâneas (padrão 30) |
| `ENABLE_CRAWLER` | liga o crawler de salas públicas que alimenta o cache Tier 0 (padrão `false`) |
| `CRAWLER_INTERVAL_MS` | intervalo entre ciclos do crawler (padrão 5000 ms; em 429 triplica até `CRAWLER_MAX_INTERVAL_MS`) |
| `CRAWLER_BATCH_SIZE` | salas varridas por ciclo do crawler (padrão 10) |
| `ROOM_CACHE_TTL_MS` | validade do cache Tier 0 na busca por nick (padrão 300000 ms = 5 min) |
| `TARGET_ROOM_SCAN` | quantas filas `chat-<cid>-1..N` assinar (1–800) |
| `OWN_ROOM_SCAN` | quantas salas próprias do alvo varrer no sync inicial (padrão 120) |
| `CATVU_RETRY_MS` | intervalo de rechecagem do catvu quando o alvo ainda não foi localizado (padrão 20000) |
| `PROBE_INTERVAL_MS` | intervalo do probe de filas (padrão 15000) |
| `PROBE_TIMEOUT_MS` | timeout do probe (padrão 12000) |
| `ROOM_REFRESH_MS` | leitura de `relations.current_room` para detectar troca de sala (padrão 5000) |
| `ROSTER_REFRESH_MS` | atualização periódica de metadados/roster da sala atual (padrão 15000) |
| `FRIENDS_HINT_MS` | consulta da lista de salas dos amigos, fonte para sala de terceiro (padrão 5000) |
| `SOCIAL_GRAPH_TIMEOUT_MS` | hard timeout do Plano C (grafo social) antes da armadilha IMQ (padrão 15000) |
| `PRESENCE_TRUST_MS` | janela em que um evento de sala do IMQ vence uma relation presa na My Room (padrão 600000) |

A conta em `IMVU_USER` precisa existir e conseguir logar na API. Use uma conta dedicada; nunca coloque as credenciais no frontend. A conta do bot (`BOT_*`) deve ser, de preferência, **outra** conta, com permissão para entrar na sala onde o Guardião vai atuar. Para reutilizar a conta do rastreador, veja `BOT_ALLOW_SAME_ACCOUNT` na seção do Guardião de Sala.

---

## O que foi extraído do Kotlin

Arquivos de referência: `app/src/main/java/br/com/imvuradar/app/core/ImvuApi.kt`, `ImqClient.kt`, `Tracker.kt` e `Config.kt`.

| Operação | Endpoint / mensagem |
|---|---|
| API base | `https://api.imvu.com` |
| IMQ WS | `wss://wss-imq.imvu.com/streaming/imvu_pre` |
| Login | `POST /login` com `{gdpr_cookie_acceptance, username, password, remember_device}` |
| Sauce | `login.denormalized[*].data.sauce` |
| Sessão | `GET /login/me` → `relations.quick_chat_profile` (cid) e `data.session_id` |
| Resolver nick | `GET /user?username=<nick>` |
| Usuário por cid | `GET /user/user-<cid>` → `relations.current_room` = sala atual |
| Lista de salas | `GET /room_list/room_list-<botCid>-<friends|recent|explore|feature>/rooms` |
| Metadados da sala | `GET /room/room-<roomId>` → `name`, `privacy`, `occupancy`, `capacity`, `owner_avatarname` |
| Roster | `GET /chat/chat-<roomId>/participants` |
| Presença | `GET /presence/presence-<cid>` |
| Sala atual (primário) | `GET /user/user-<cid>` → `relations.current_room` |
| Sala atual / roster (fallback) | `https://catvu.live/api/private-room/find?username=<nick>` + `/api/private-room/watch/<roomId>` |

### Protocolo IMQ (idêntico ao `ImqClient.kt`)

1. Abrir `wss://wss-imq.imvu.com/streaming/imvu_pre`.
2. Enviar `msg_c2g_connect`:

```json
{
  "record": "msg_c2g_connect",
  "user_id": "<cid do bot>",
  "cookie": "<session_id em base64>",
  "metadata": [
    { "record": "metadata", "key": "app", "value": "<imvu_next em base64>" },
    { "record": "metadata", "key": "platform_type", "value": "<big em base64>" }
  ],
  "op_id": 1001
}
```

3. Ao receber `msg_g2c_result` com `status: 0` e o `op_id` do connect, enviar `{"record":"msg_c2g_open_floodgates"}`.
4. Assinar as filas com `msg_c2g_subscribe`:

```json
{
  "record": "msg_c2g_subscribe",
  "queues_with_results": [
    { "record": "subscription", "name": "inv:/chat/chat-<cid>-1", "op_id": 1002 },
    { "record": "subscription", "name": "inv:/presence/presence-<cid>", "op_id": 1003 },
    { "record": "subscription", "name": "inv:/user/user-<cid>", "op_id": 1004 }
  ]
}
```

Filas usadas por alvo: `inv:/chat/chat-<cid>-1..800`, `inv:/user/user-<cid>` e `inv:/presence/presence-<cid>`. A sala atual é assinada como `inv:/chat/chat-<roomId>` (eventos `edge:participants`) **e** `inv:/presence/presence-<roomId>` (estado dos ocupantes), o que funciona também em sala privada de terceiro.

5. Eventos:
   - `msg_g2c_send_message` com `mount: "edge:participants"` → `message` em base64 com `{action, objects}`; os cids saem de `objects` por `/user-(\d+)`.
   - `msg_g2c_state_change` na fila `presence-<cid>` → propriedades em base64; se vier `room`, `room_id`, `location`, `current_room` ou `chat_room`, é a sala atual.
6. Ao parar de vigiar, o backend envia `msg_c2g_unsubscribe` com a mesma estrutura de `queues_with_results` e para de reassinar no keepalive.
7. Keepalive: `{"record":"msg_c2g_ping"}` a cada 15s; watchdog de 60s sem mensagem; reconexão com backoff de 5/15/30/60/120/300s.

> O campo `avatar_portrait_image` às vezes vem como um PNG vazio no crop `dressup_front_heads`. O proxy `/api/avatar` detecta isso e cai automaticamente para o `avatar_image` completo (mesma URL sem query string).

### Alvo parado e sala privada

O IMQ só manda evento de presença quando o alvo **entra, sai ou troca de sala**. Se ele já estiver parado dentro de uma sala quando o vigia começa, não existe evento para esperar. A ordem de leitura é:

1. `GET /user/user-<cid>` pode devolver `relations.current_room` (`https://api.imvu.com/room/room-66280412-137`), mas isso **não é garantido para terceiros**: no teste com o cid `140495487` a relação simplesmente não existe no node, nem autenticado. Quando vem, o backend usa na hora.
2. A fonte principal para sala de terceiro é `GET /room_list/room_list-<botCid>-friends/rooms`, rechecada a cada **5s** (`FRIENDS_HINT_MS`). Se o roster da sala for público, o alvo é confirmado pelo cid. Se for sala privada (roster 403) e o bot tiver **um único amigo**, e esse amigo for o alvo, a única sala da lista é a sala dele — mesmo fallback do `Tracker.kt`.
3. O IMQ continua sendo a fonte em tempo real de entrada/saída. Tratamos `msg_g2c_create_mount` e `msg_g2c_state_change` nas filas `presence-<cid>`, `presence-<roomId>`, `chat-<roomId>` e `inv:/user/user-<cid>`. Um evento do IMQ apontando outra sala vence a relation quando ela fica presa na My Room do alvo.
4. O catvu (`find` + snapshot) é fallback para descobrir sala privada ocupada. Se a busca direta for bloqueada no host, o código usa o **Jina Reader** automaticamente quando `RENDER=true`; no Render o Jina entra automaticamente.
5. Se o room node do IMVU vier 403 (sala privada de terceiro), o nome cai para `Sala privada (ID: <roomId>)` e o link direto vira `imvu://room/<roomId>`; os ocupantes vêm do roster autenticado quando liberado, dos eventos `edge:participants` do IMQ e da fila `presence-<roomId>`.

O catvu é rechecado a cada `CATVU_RETRY_MS` apenas enquanto o alvo ainda não foi localizado pela relation, pela lista de amigos, pelas listas oficiais, pelas salas próprias ou pelo probe.

#### Localização oculta (Show Current Room = None)

Se o alvo desativar **Show Current Room**, o IMVU não entrega `current_room` para terceiros e a lista `friends`/catvu também fica vazia. Depois do sync inicial o backend:

1. registra um `log.warn` único (`[tracker] <nick>: current_room ausente...`);
2. marca o track como `locationHidden` e para de tentar `current_room`, `friends` e catvu a cada ciclo (o probe das filas `chat-<cid>-*` e a assinatura do IMQ continuam ativos);
3. envia `location_hidden` para o frontend, que troca o card da sala por **Localização Indisponível** com um link para a aba **Ajuda**;
4. se um evento do IMQ ou o probe trouxer uma sala depois, o estado oculto é limpo automaticamente.

O tutorial da aba Ajuda mostra o caminho em Desktop/Web, Classic e Mobile. Para testar, use uma conta alvo e deixe **Show Current Room = None**; o radar deve exibir o card de aviso em vez de “Fora de sala”. Com **Everywhere** ou **Recommendations Only**, pare e inicie a vigilância de novo.

### Alertas no navegador / Web Push

O sino no header abre o painel **Alertas**:

1. **Ativar alertas** pede permissão de notificação, registra o `sw.js`, assina o Web Push com a chave VAPID e envia `alert_start` pelo WebSocket.
2. O backend mantém o rastreio do nick mesmo quando a aba fecha. O alerta dura `ALERT_TTL_MS` (padrão 24 horas) e pode ser desativado no painel.
3. Notificações padrão:
   - alvo entrou, saiu ou trocou de sala;
   - sala atual no momento em que o alerta é ativado.
4. Opcional: **Avisar também quando alguém entrar ou sair da sala** (`occupants: true`).
5. Clique na notificação abre o site já no nick monitorado.

Se o navegador não suportar Push (ou a assinatura demorar), o painel cai no modo **aba aberta**: as notificações continuam enquanto a aba estiver aberta/minimizada. No iPhone, instale o site na tela inicial (iOS 16.4+) para o push funcionar. A assinatura push é vinculada ao `clientId` do navegador: outra sessão não consegue parar nem testar os seus alertas.

O backend guarda as assinaturas em memória. Se o backend reiniciar, reative os alertas no painel. O workflow `.github/workflows/keepalive.yml` faz um ping no `/health` a cada 5 minutos para manter o Render acordado e renovar a presença do bot.

### Mobile

Abaixo de 640px o site muda para um layout compacto: hero curto, cards de alvo/sala empilhados em uma coluna, ocupantes em 2 colunas e painel de alertas como bottom sheet. Nada fica cortado ou sobreposto; a página rola normalmente. Ao clicar em **Vigiar**, uma barra fixa oferece ativar o push 24h em um toque, já personalizada com o nick monitorado. O painel **Alertas** usa o mesmo conteúdo no desktop e no celular: cabeçalho fixo, corpo rolável, histórico de avisos com data/hora e botão **Limpar**.

### Crawler + Cache (Tier 0)

O Radar tem um cache local (`room_cache`, no mesmo `radar.db`) para responder rápido em salas públicas:

1. O WebSocket `watch` consulta o cache pelo último nick → sala (TTL padrão de 5 min) **antes** de acionar o Tier 1. O cache é um **catálogo de última sala vista**: ele não vira sala ativa sozinho. A sala ativa só entra por `current_room`, IMQ ou scan.
2. Toda descoberta on-demand em sala pública também dá UPSERT no cache e no histórico (`historico_salas`).
3. Com `ENABLE_CRAWLER=true`, um loop em background varre `CRAWLER_BATCH_SIZE` salas públicas por ciclo (10 a cada 5s por padrão), lê o roster e atualiza o cache + histórico de cada participante. Em 429 o intervalo triplica (até 60s) e volta ao normal depois.
4. O crawler é opt-in e assíncrono; não bloqueia o Express. O Tier 1–4 continua intacto como fallback quando o cache está vazio ou velho.
5. Endpoint REST: `GET /api/radar/locate/:nick?wait=15000` responde `{ "source": "cache", "speed": "instant" }` quando o cache está fresco; sem cache, roda o fluxo normal por até `wait` ms.
6. Endpoint do catálogo: `GET /api/radar/history/:nick?hours=48&limit=30` lista as últimas salas vistas com `lastSeenAt` e `ageMinutes`. O painel mostra **"Últimas salas vistas"** por nick e continua buscando a sala atual; a sala antiga não entra como ativa/ocupantes.

### Guardião de Sala (bot de companhia)

A aba **🛡️ Ferramentas para Sala** substituiu o antigo módulo de música. O Guardião usa `@imvu/client` para logar, entrar na sala, escutar o chat e responder com a **API da NVIDIA NIM**. O cérebro fica em `backend/src/aiEngine.js`: ele mantém memória curta por usuário, responde em até 3 frases e usa **streaming** com o modelo Nemotron via endpoint compatível com OpenAI. O modelo separa o raciocínio (`reasoning_content`) da resposta final (`content`); só o `content` vai para o chat. A busca na internet é feita pela **Tavily**: a consulta remove o nome do bot, inclui a data atual e o resultado é injetado como contexto prioritário. O modelo também recebe a data/hora de Brasília para calcular "hoje" e "próximo" sem usar informação velha. Sem `NVIDIA_API_KEY` o bot entra na sala mas não conversa.

**O que ele faz:**

- Dá boas-vindas a cada pessoa que entra e avisa: `Se quiser conversar, me chame por [nome do bot] ou Guardião e diga o assunto.`
- **Só responde quando é chamado pelo nome:** a mensagem precisa mencionar o login/display do bot (ex.: `tropinha1` ou `tropinha`) ou `Guardião` e trazer um assunto. Conversas paralelas da sala são ignoradas.
- Responde a **qualquer assunto** no chat: conhecimento geral, tecnologia, matemática, conselhos, piadas, histórias e atualidades. Não fica preso a assuntos da sala.
- **Memória curta:** guarda as últimas **5 interações** por usuário (10 mensagens) para manter o contexto. A memória é em RAM; zera quando o backend reinicia.
- **Nome de quem fala:** o bot recebe o display name do autor e trata a pessoa pelo nome; se ela disser “me chama de X”, guarda o apelido na memória da conversa.
- **Links corretos:** perguntas sobre o dono ou alguém da sala usam o perfil real do contexto (username), não um nick aleatório da frase.
- **Boas-vindas e saída:** ao entrar/sair, o bot usa o nome e o gênero do perfil (quando o IMVU expõe) para escolher uma piada curta. Se o gênero não estiver disponível, usa uma mensagem neutra. As frases ficam em `backend/src/roomJokes.js`.
- **Busca web (Tavily):** quando o usuário pede algo atual (notícias, preços, promoções do IMVU, "pesquise"), o backend consulta a Tavily e injeta os **3 principais resultados** no contexto do modelo, que formula a resposta. Não há function calling: a busca é feita antes da chamada da IA.
- **Anti-flood:** no máximo uma resposta a cada **5 s por pessoa** (`GUARDIAN_COOLDOWN_MS`), uma fila global com intervalo mínimo de **1500 ms** entre mensagens (`BOT_SEND_INTERVAL_MS`) e um intervalo global de **4,5 s** entre chamadas à NVIDIA NIM (`NVIDIA_MIN_INTERVAL_MS`) para não estourar a cota.
- Mantém a presença com o keepalive de 45 s do IMQ e **reentra automaticamente** se cair (com backoff), enquanto a assinatura da sala estiver ativa.
- Persiste a sala ativa no SQLite (`guardiao_estado`) e **retoma sozinho após restart/deploy** do backend, desde que a assinatura continue válida.
- **Sala fixa (auto-join):** com `GUARDIAN_AUTO_ROOM` definido (padrão `394019688-1`, My Room da conta `tropinha2`), o bot entra sozinho nessa sala no boot e volta com backoff se o login/join falhar. Use vazio para desativar.
- **Assinatura/VIP:** a ativação cria ou renova um registro em SQLite (`backend/data/radar.db`, tabela `assinaturas_guardiao`) por `GUARDIAN_TRIAL_HOURS` (padrão 720 h). Um watchdog verifica a cada 60 s; se a assinatura expirar, o bot sai da sala.

**Comandos no chat:**

| Comando | O que faz |
|---|---|
| `!vigiar [nick]` | Salva o alvo na sala e liga o monitoramento 24h. |
| `!localizar [nick]` | Procura até achar; mostra ocupantes e o link da sala. Se não achar de imediato, continua em segundo plano por até 24h. |
| `!parar [nick]` | Remove o alvo do monitoramento e cancela buscas do `!localizar`. |
| `!historico [nick]` | Mostra até 10 salas recentes, com “há 2h”, “há 1h” quando o backend observou a visita. |

O `!historico` cruza três fontes: a tabela `historico_salas` (alimentada pelo índice de salas públicas a cada 3 min e pelo tracker dos alvos vigiados), a tabela antiga de visitas e o `recent_rooms` do IMVU. O IMVU só entrega `recent_rooms` para a própria conta logada (o rastreador), então para os outros nicks o histórico cresce conforme o backend vê a pessoa nas salas públicas ou enquanto ela está sendo vigiada.

O `!localizar` consulta o índice de salas públicas a cada 20 s e faz uma checagem completa (tracker/API/Catvu) a cada 10 min. Se ainda não achou, ele também liga o mesmo watch do botão **Vigiar** e reexecuta esse watch a cada 60 s — é o equivalente a apertar Vigiar automaticamente até encontrar. Quando encontra, envia no chat o nome da sala, os ocupantes e o link direto `https://www.imvu.com/next/chat/room-<id>/`. A busca continua em segundo plano por até 24 h ou até você usar `!parar [nick]`.

**IA (NVIDIA NIM):** crie uma API key em https://build.nvidia.com/ e defina `NVIDIA_API_KEY` no `backend/.env` e nas variáveis de ambiente do Render (serviço `imvu-site-backend`). O modelo padrão é `nvidia/nemotron-3.5-lightning-30b-a3b` e pode ser trocado por `NVIDIA_MODEL`. Sem a chave, o bot entra na sala mas não conversa.

**Busca na internet (Tavily):** crie uma conta gratuita em https://tavily.com, copie a API key em **Dashboard → API Keys** e defina `TAVILY_API_KEY` no `backend/.env` e nas variáveis de ambiente do Render (serviço `imvu-site-backend`). Sem a chave, o bot conversa normalmente mas avisa que não conseguiu pesquisar. O free tier da Tavily inclui 1.000 buscas/mês; o engine faz cache de 5 min por query.

**Conta:** recomendado usar uma conta separada do rastreador. Para reutilizar a conta do rastreador, defina `BOT_ALLOW_SAME_ACCOUNT=1` e use as mesmas `BOT_USERNAME`/`BOT_PASSWORD`. **Com a mesma conta, o bot não consegue dar boas-vindas a você**: ele ignora o próprio join e as mensagens aparecem no seu avatar. Para ver o welcome automático, use uma conta IMVU separada para o bot (`BOT_USERNAME`/`BOT_PASSWORD`) e mantenha a sua em `IMVU_USER`/`IMVU_PASS`. A conta do bot precisa ser registrada/antiga: contas Guest novas podem ser recusadas no join com `CHAT_PARTICIPANT-011`.

**Como usar:**

1. Abra o site e clique na aba **🛡️ Ferramentas para Sala**.
2. Cole o ID da sua sala do IMVU (ex.: `391509865-1`) e clique em **Ativar Guardião 24h**. O site envia `POST /api/bot/join` com `{ "roomId": "...", "modo": "guardiao", "clientId": "<sessao do navegador>" }`.
3. Para conversar, chame pelo nome: **"tropinha1, faz uma piada"** ou **"Guardião, pesquise sobre as promoções do IMVU"**. Mensagens sem o nome do bot são ignoradas. O Guardião responde em alguns segundos (a busca na internet pode levar um pouco mais).
4. Para parar, clique em **Desligar Guardião** (ou chame `POST /api/bot/leave`).

**Privacidade por navegador:** o site gera um `clientId` anônimo (chave `radar:clientId` no `localStorage`) e o backend vincula a ativação do Guardião a ele. Só esse navegador vê o status/eventos, desliga o bot ou ativa o Detetive naquela sala; outro navegador recebe **409/403** mesmo sabendo o ID da sala. A sala também fica salva localmente em `guarding_room_id`. Se os dados do navegador forem apagados, o controle fica com a sessão antiga até a assinatura expirar.

**Endpoints:**

| Método | Rota | Função |
|---|---|---|
| `GET` | `/api/bot/status?roomId=391509865-1&clientId=<sessao>` | status escopado à sala e ao navegador; sem `clientId` válido não expõe nada |
| `POST` | `/api/bot/join` | body `{ "roomId": "...", "modo": "guardiao", "clientId": "<sessao>" }`; loga e entra na sala |
| `POST` | `/api/bot/leave` | body `{ "roomId": "...", "clientId": "<sessao>" }`; só a sessão dona desconecta o bot |
| `GET` / `POST` | `/api/bot/keepalive` | renova a presença no chat e serve de ping para o Render |

**Keepalive no Render:** o workflow do GitHub Actions chama `GET /api/bot/keepalive` a cada 5 minutos para o Render free não dormir; um cron externo também funciona. O endpoint também renova a presença do bot. O keepalive interno do IMQ (45 s) mantém a conexão viva enquanto o processo estiver acordado.

**Limitações:** o bot precisa de permissão para entrar na sala e o IMVU pode recusar contas Guest novas. Não há áudio, fila de músicas nem comandos `!play`/`!skip`/`!stop` neste módulo.

### Modo Detetive (Fofoca)

A aba **🛡️ Ferramentas para Sala** tem duas seções separadas: **Ativar Guardião (Conversa)** e **🕵️ Modo Detetive (Fofoca)**. O Detetive vigia um nick, **informa onde ele está** e avisa quando ele muda de sala.

**Como funciona:**

- O navegador usa o mesmo `clientId` anônimo do Guardião (`radar:clientId`) como `dono_id`. O painel só lista os detetives daquele ID.
- A tabela `detetives_ativos` (`backend/data/radar.db`) guarda `id`, `dono_id`, `sala_do_dono`, `nick_alvo`, `cid_alvo`, timestamps.
- A ativação exige que o Guardião esteja conectado na `sala_do_dono` **e que o `dono_id` seja a mesma sessão que ativou o Guardião nessa sala**; senão retorna **409**.
- O backend usa o tracker para vigiar o alvo (cliente fake, sem WebSocket) e reage ao hook de troca de sala.
- **Na ativação**, o bot consulta a sala atual (relation/tracker), o tipo (My Room/AP/privada/pública), a ocupação e o roster, e envia um relatório como:
  `🕵️ Maria está na sala The Penthouse (My Room).`
  `👥 sozinho(a) · total 1 pessoa.`
  `🔗 https://www.imvu.com/next/chat/room-...`
- **Participantes ao vivo (IMQ):** quando o alvo está na mesma sala do Guardião, o relatório usa os participantes do `ChatSession` (observador IMQ), não o roster REST — que em My Room/privada costuma vir 403/vazio. É assim que “com quem/sozinho” reflete a sala de verdade.
- **Entrada/saída/movimento:** o Detetive assina os eventos `join`, `leave` e `seat` do ChatSession. Quando alguém entra no My Room, o bot manda no chat o nome, o link do perfil (`https://www.imvu.com/next/u/<nick>/`) e o relatório atualizado (“com Fulano, total X”). Quando sai, atualiza para “sozinho”. Quando muda de assento, avisa o movimento.
- **Tipo da sala:** My Room é reconhecido por `-1`, nome “My Room” ou `room_type` `my_room`; sala privada de terceiro continua **Privada**; clube público aparece **Pública**.
- **A cada mudança de sala**, o bot envia o relatório atualizado e depois a fofoca dramática gerada pela NVIDIA NIM. Se a NVIDIA falhar ou estourar a cota, a fofoca usa um fallback.
- Tudo é enviado **apenas** para a sala do dono (`guardianBot.sendToRoom`). Se o bot não estiver nessa sala, não envia.

**Tutorial no site:**

1. Ative o Guardião na sua sala.
2. Coloque o nick do alvo no Modo Detetive. O bot já responde com a localização atual.
3. O bot te diz onde ele está (My Room, privada ou pública, com alguém ou sozinho) e avisa quando ele mudar de sala.

**Endpoints:**

| Método | Rota | Função |
|---|---|---|
| `GET` | `/api/detetive/status?donoId=<uuid>` | lista só os detetives daquele `dono_id` |
| `POST` | `/api/detetive/ativar` | body `{ "donoId": "...", "salaDoDono": "391509865-1", "nickAlvo": "Maria123" }` |
| `POST` | `/api/detetive/desativar` | body `{ "donoId": "...", "id": 1 }` |

**Teste de privacidade:**

1. No navegador normal, ative o Guardião e um detetive (ex.: `maria123`). O painel lista o detetive.
2. Abra o site em uma aba anônima ou outro navegador: o `dono_id` é outro e o painel mostra “Nenhum detetive ativo neste navegador”.
3. O alerta é enviado só para o chat da sala do dono; não vai para outras salas nem para o painel de outro `dono_id`.
4. Na ativação, o bot já manda a localização atual do alvo; depois, a cada mudança de sala, manda o relatório atualizado + fofoca no chat do dono.

> No Render free o disco é efêmero: o SQLite reseta em deploy/restart. O bot volta sozinho para a sala fixa no boot.

---

## WebSocket do site (frontend ↔ backend)

O frontend conecta em `ws://localhost:8080` (ou `wss://<backend>`).

Cliente → backend:

```json
{ "type": "watch", "nick": "AnaZaniel" }
{ "type": "stop" }
{ "type": "ping" }
```

Backend → cliente:

```json
{ "type": "hello", "service": "imvu-radar", "version": "1.0.0" }
{ "type": "watching", "target": { "cid": "104826507", "username": "AnaZaniel", "displayName": "Ana", "avatar": "...", "portrait": "...", "online": true } }
{ "type": "status", "state": "loading|online|offline|error", "message": "..." }
{ "type": "room", "room": { "roomId": "128923122-3240", "name": "Gallaway", "privacy": "public", "privacyLabel": "Pública", "owner": "aens", "directLink": "imvu://room/aens/Gallaway", "webLink": "https://www.imvu.com/next/chat/room-128923122-3240/" }, "occupants": [], "total": 5 }
{ "type": "occupant_join", "occupant": { "cid": "...", "username": "...", "displayName": "...", "avatar": "..." }, "total": 6 }
{ "type": "occupant_leave", "cid": "...", "occupant": { "...": "..." }, "total": 5 }
{ "type": "room_leave", "room": { "...": "..." }, "message": "Saiu da sala" }
{ "type": "offline", "message": "Sem sala no momento" }
{ "type": "error", "code": "nick_not_found", "message": "Nick ... nao encontrado" }
```

Quando o navegador fecha a aba, o servidor remove o watcher, dá unsubscribe nas filas do alvo e, se não houver mais ninguém vigiando, remove a assinatura da sala.

---

## Deploy gratuito

### Backend no Render (deploy atual)

1. O serviço `imvu-site-backend` já existe no Render (região Virginia, plano free).
2. O deploy é manual para evitar restart e novo login no IMVU:

```powershell
render deploys create srv-dc66rngu01pc73bdq7a0 --confirm --wait
```

3. O workflow `.github/workflows/keepalive.yml` chama `/health` e `/api/bot/keepalive` a cada 5 minutos para o Render free não dormir.
4. Teste:

```text
https://imvu-site-backend.onrender.com/health
```

> O disco do Render free é efêmero: SQLite de alvos/assinatura reseta em deploy/restart. O bot volta sozinho para a sala fixa `394019688-1` (tropinha2) no boot.

> O Fly foi desativado. O `fly.toml`/`Dockerfile` continuam no repositório como fallback, mas o deploy oficial é o Render.

### Frontend no GitHub Pages (deploy atual)

O workflow `.github/workflows/pages.yml` publica `frontend/` em **https://ronilsondesouza045-beep.github.io/imvu-site/** a cada push na `main` que altere o frontend. Não precisa de CLI nem build local.

O `frontend/config.js` aponta para o backend no Render; o CORS `*` permite o site em qualquer host.

### Frontend na Vercel (alternativa)

1. Edite `frontend/config.js`:

```js
window.RADAR_BACKEND = "https://imvu-site-backend.onrender.com";
```

2. Na Vercel: **Add New → Project**, importe o repositório.
3. Em **Root Directory**, escolha `frontend`.
4. Framework Preset: **Other**. Build Command: vazio. Output Directory: `.`.
5. Deploy. O `vercel.json` já define os headers básicos.

Abra a URL da Vercel. O app conecta em `wss://imvu-site-backend.onrender.com`.

### Cloudflare Workers?

O backend usa `ws` com uma conexão de longa duração para o IMQ e processos em memória para os watchers. Workers não rodam esse modelo diretamente; para Cloudflare seria necessário reescrever com **Durable Objects** e a API WebSocket do runtime. Para o caminho gratuito e sem reescrita, use **Render**.

---

## Problemas comuns

| Sintoma | Causa provável | Correção |
|---|---|---|
| `login recusado (HTTP 403/401)` | credenciais inválidas, 2FA ou bloqueio de região | use uma conta dedicada que consiga logar em `api.imvu.com` |
| `nick nao encontrado` | você digitou o display name, não o username | use o username exato do IMVU |
| `IMQ autenticacao falhou` | sessão expirada | o backend força novo login e reconecta; veja o log |
| Frontend conecta mas não recebe nada | backend dormindo ou CORS | abra `/health`; ajuste `CORS_ORIGIN` |
| `Mixed Content` no navegador | frontend HTTPS tentando backend HTTP | use HTTPS/WSS no backend |
| Avatar preto/vazio | portrait vazio no IMVU | o proxy já cai para o avatar completo; limpe o cache se precisar |
| Primeira vigilância demora | sync inicial (catvu + listas + salas + probe) | é normal: 5–30s; o status mostra cada etapa |
| Grafo social cai na armadilha | lista de amigos do alvo bloqueada por privacidade (403) ou vazia | o IMVU não expõe a lista; o fallback tenta os seguidores, mas se o primeiro lote estiver todo offline o grafo aborta |
| Grafo social não acha seguidores online | o endpoint de seguidores devolve só a primeira página (~20 itens) e ignora `start_index` | teste quando algum dos primeiros seguidores estiver online; o IMVU não entrega as 2.000 posições de uma vez |

---

## Notas técnicas

- O backend usa **uma** conta IMVU para todas as consultas; os watchers compartilham a mesma sessão e a mesma conexão IMQ.
- Se o app Android estiver rodando com a mesma conta, os dois logins podem competir pela sessão. Use uma conta dedicada para o backend ou pare o app durante o teste.
- Não rode o backend local e o backend do Render ao mesmo tempo com a mesma conta: são duas sessões IMQ distintas. Para testar localmente, pare o serviço no Render ou use outra conta.
- O `imvu://` é exibido em formato legível na interface, mas o botão **Copiar link** copia a versão URL-encoded que o cliente do IMVU espera.
- O sync inicial consulta primeiro o cache Tier 0 (`room_cache`, 5 min); se não houver, tenta `relations.current_room` do usuário (sala atual, inclusive parado) → evento IMQ → catvu, amigos do alvo e varredura pública **em paralelo** (o primeiro que achar vence; a varredura começa em 2s) → grafo social. Re-vigiar o mesmo nick reaproveita a busca em andamento em vez de reiniciar.
- **Plano C (grafo social):** depois de todos os fallbacks, o backend tenta em cascata: amigos (cache 10 min, até 50 online, concorrência 5) → seguidores (`/profile/profile-user-<cid>/subscribers`, só online, máx. 20) → seguindo (`/profile/profile-user-<cid>/subscriptions`, só online, máx. 20). Para cada pessoa, lê o `current_room`; se vier vazio, força a My Room (`<cid>-1`), e confere o roster (REST + snapshot do catvu). Hard timeout global de 15 s (`SOCIAL_GRAPH_TIMEOUT_MS`). O card chega com `source: "social_graph"`, `"social_graph_followers"` ou `"social_graph_following"`. Logs: “Tentando grafo social via Following...” e “X pessoas online encontradas na lista de Following.”. Se não achar, o status final é: “Localização oculta. Armadilha IMQ ativada.”
- Sala privada: a relation `current_room` aponta a sala mesmo sem evento; se o roster do IMVU vier 403, os ocupantes conhecidos vêm dos eventos `edge:participants` do IMQ e o `catvu watch` (quando acessível) complementa o snapshot inicial.
- O probe assina `chat-<cid>-1..800` e considera fila viva quando o gateway responde `status: 0`. As heurísticas de sala privada seguem o `Tracker.kt`.
- `MAX_WATCHERS` limita o custo. Cada alvo assina até 800 filas; com muitos alvos simultâneos, aumente apenas se o host aguentar.
- A API do IMVU não é oficial/documentada para esse uso e pode mudar sem aviso. Se um endpoint mudar, ajuste `backend/src/imvu.js`.
- Credenciais ficam somente no `.env`/variáveis de ambiente do backend. O frontend nunca as recebe.

---

## Presente de Natal 2027

A aba **Natal 2027** substituiu o extrator de look. O usuário digita o nick, o site mostra a wishlist da conta e o backend envia **1 item de até 600 créditos** pela API normal de presentes do site IMVU (`POST /user/user-<bot>/gifts`, com `type: 1` e `product_id`).

- 1 presente por nick a cada 24h. IP, navegador e fingerprint ficam para auditoria e não bloqueiam outras pessoas na mesma rede/dispositivo.
- A conta de destino precisa ter um item de até 600 créditos na wishlist; sem item elegível, não envia.
- O bot precisa ter **créditos pagos** para comprar o item.
- O IMVU pode aplicar limites e recusar o envio.
- O endpoint de consulta é `GET /api/christmas/wishlist?nick=...`; o envio é `POST /api/christmas/claim` com `productId`.
### Persistência do bloqueio de 24h

No Render free o disco é efêmero. O estado do presente fica num repositório **privado** do GitHub:

- `CHRISTMAS_DB=github:owner/repo/state/christmas.json`
- `CHRISTMAS_GITHUB_TOKEN=<token com Contents read/write no repo>`

O backend carrega o estado e salva o registro `pending` **antes** de transferir; assim restart/deploy não libera o mesmo nick/IP/navegador antes de 24h. O save usa o SHA do arquivo (compare-and-swap), então duas instâncias não dão o presente duas vezes. Se o GitHub falhar, o resgate falha fechado: nenhum crédito é enviado.

Para quem usar um Render Disk/disco persistente, basta apontar `CHRISTMAS_DB=/var/data/christmas.db`; o backend usa SQLite local.

Envs opcionais: `CHRISTMAS_MAX_CREDITS` (padrão 600) e `CHRISTMAS_DAILY_BUDGET` (0 = sem teto; o saldo do bot é o limite).

---

## Raio-X de Salas (histórico + 3D)

A aba **Raio-X** recebe um nick ou CID, resolve o perfil público e cruza com o histórico do radar (`historico_salas`). O endpoint é `GET /api/rooms/:nick?hours=720`; para cada sala ele retorna nome, imagem, horários, contagem de registros, quem o radar viu junto e o link do IMVU.

- A retenção é controlada por `VISIT_HISTORY_HOURS` (padrão `2160` = 90 dias). O filtro da tela usa 7, 30 ou 90 dias.
- O visual 3D usa `/api/sala-3d/:roomId`, o proxy de assets e Three.js; o proxy só aceita hosts `*.imvu.com` com caminho `/asset/`.
- O Render free pode recriar o SQLite em restart/deploy; o histórico de salas recomeça vazio. O controle de 24h do presente é separado e fica no GitHub. Para histórico permanente, use Render Disk/Postgres.

## Termos, privacidade e segurança

- O primeiro acesso abre um gate de **Termos de Uso e Privacidade** (versão `2026-12-01`). O aceite fica em `localStorage` (`radar:terms`); a página e os scripts do app/Three.js só carregam depois do aceite.
- O rodapé tem **Termos e Privacidade** para reabrir o texto.
- O site é declarado como terceiro, sem afiliação com a IMVU/Together Labs.
- O backend usa Helmet, limite global de 600 req/min por IP, 30 buscas/min no Raio-X e 1,2 s entre aberturas de 3D. O proxy de imagens/assets valida host/protocolo/caminho. O token do estado do Natal fica como secret no Render; o repo é privado.
