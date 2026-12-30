# Matemagos Backend API

REST API gateway for Matemagos Unity game, connecting to a PostgreSQL database via Railway cloud platform.

## Architecture Overview

```
┌─────────────────────┐
│ Matemagos Unity Game │
│   (Client)          │
└──────────┬──────────┘
           │ HTTP/HTTPS
           ▼
┌──────────────────────────────────────────────┐
│   Railway Cloud Platform                      │
│   ├─ Node.js Express API (src/server.js)     │
│   │   └─ 5 REST Endpoints                    │
│   └─ Environment: DATABASE_URL, DB_SCHEMA, PG_SSL, PG_SSL_REJECT_UNAUTHORIZED, PG_SSL_CA, CORS_ORIGIN │
└──────────┬───────────────────────────────────┘
           │ PostgreSQL Driver (pg)
           ▼
┌──────────────────────────────────┐
│ PostgreSQL Database              │
│ ├─ Host: 157.245.87.116           │
│ ├─ Port: 55433                   │
│ ├─ Database: flying_integratia   │
│ ├─ Schema: flying                │
│ └─ Table: alunos                 │
└──────────────────────────────────┘
```

## Infrastructure

### 1. PostgreSQL Database

- **Host**: `157.245.87.116:55433`
- **Database**: `flying_integratia`
- **Schema**: `flying`
- **Table**: `alunos`
  - Primary key: `id` (bigserial)
  - Unique key: `matricula` (varchar)
  - Data: nome, nickname, avatar, sexo, nascimento, escola, ano, turma
  - Stats: vitorias, derrotas, acertos, erros, progresso
- **SSL**: Optional (`PG_SSL=false` by default)

### 2. Backend API (Railway Cloud)

- **Hosting**: Railway.app
- **Framework**: Express.js v4.19.2 (Node.js)
- **Source Code**: https://github.com/sylker-flying/matemagos-api
- **Repository**: GitHub main branch (auto-deploys on push)
- **Production URL**: https://matemagos-api-production.up.railway.app

#### Environment Variables (Railway Dashboard → Variables):

```
DATABASE_URL=postgresql://flying_app:<password>@157.245.87.116:55433/flying_integratia
DB_SCHEMA=flying
PG_SSL=false
PG_SSL_REJECT_UNAUTHORIZED=false
CORS_ORIGIN=*
```

You can also use `PG_SSL_CA_BASE64` instead of `PG_SSL_CA` if copying a PEM block into Railway is inconvenient.

### 3. Unity Client

- **File**: `Assets/_Matemagos/Scripts/Utils/Database.cs`
- **API URL**: `https://matemagos-api-production.up.railway.app` (configured in public field)
- **HTTP Client**: UnityWebRequest (coroutines)
- **Features**: Player check, creation, avatar/stats updates

## Deployment Pipeline

1. **Local Development**: 
   - Set `.env` with PostgreSQL credentials
   - Run `npm run dev` (uses localhost:8080)
   - Test endpoints locally

2. **Push to GitHub**:
   - Commit changes to `https://github.com/sylker-flying/matemagos-api`
   - Push to `main` branch

3. **Railway Auto-Deploy**:
   - Railway detects new commit
   - Builds using Nixpacks (detects Node.js from package.json)
   - Runs `npm start` → `node src/server.js`
   - API available at `https://matemagos-api-production.up.railway.app`

4. **Unity Connection**:
   - Game reads `ApiURL` from `Database.cs`
   - Calls Railway API endpoints via UnityWebRequest
  - Data persists in PostgreSQL

## Quick Start

### 1. Install Dependencies

```bash
npm install
```

### 2. Local Environment

```bash
cp .env.example .env
```

Set `DATABASE_URL` to your PostgreSQL connection string and `DB_SCHEMA` to the target schema.

If your PostgreSQL server requires TLS, also set one of:

```bash
PG_SSL_CA="-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"
```

or:

```bash
PG_SSL_CA_BASE64="<base64-encoded-pem>"
```

### 2.1 Create Schema (PostgreSQL)

Run:

```bash
psql "postgresql://flying_app:<password>@157.245.87.116:55433/flying_integratia" -f sql/01_create_alunos_mysql.sql
```

### 3. Run Locally

```bash
npm run dev
```

Health check:

```bash
curl http://localhost:8080/health
```

## Endpoints

- `POST /alunos`
- `GET /alunos/:matricula`
- `PUT /alunos/:matricula`
- `PUT /alunos/:matricula/stats`
- `PUT /device-id`
- `PUT /device-id/reset`
- `POST /partidas`, `GET /partidas`
- `POST /habilidades`
- `GET /questoes/pacote`, `GET /questoes/random`
- `GET /leaderboard/top`, `GET /leaderboard/rank/:matricula`
- `GET /direcionamentos/:matricula`
- `GET /torneios/:id/ranking?matricula=`
- `POST /professores/codigo`, `POST /professores/login`, `GET /professores/:id/acesso`
- `POST /contas/login`, `GET /contas/:id/acesso`, `POST /contas/:id/excluir`

### Create aluno

```bash
curl -X POST http://localhost:8080/alunos \
  -H "Content-Type: application/json" \
  -d '{
    "matricula": "20260001",
    "nome": "Aluno Teste",
    "nickname": "teste",
    "sexo": "O",
    "nascimento": "2012-05-10",
    "escola": "Escola Central",
    "ano": 6,
    "turma": "A",
    "vitorias": 3,
    "derrotas": 1,
    "acertos": 25,
    "erros": 5,
    "progresso": 42.5
  }'
```

### Get aluno

```bash
curl http://localhost:8080/alunos/20260001
```

Answers only what the game reads: `matricula`, `nome` (first name + last-name initial), `nickname`, `avatar`, `escola`, `ano`, `pontos`, `progresso`, `device`, `ticket`, `acesso` and `validade`. The full name, birth date, sex and class never leave the server, also in the answers of the `PUT` routes. On the leaderboards `matricula` is a temporary code, not the real one.

Every route that takes a matricula answers `429` after 100 different unknown matriculas from the same IP in 15 minutes, counted in memory. The game shows it as a connection failure and keeps the results to send later.

### Update stats

```bash
curl -X PUT http://localhost:8080/alunos/20260001/stats \
  -H "Content-Type: application/json" \
  -d '{
    "vitorias": 4,
    "acertos": 30,
    "progresso": 50
  }'
```

### Record skill performance (`POST /habilidades`)

One row per BNCC code and question source in a match. `jogo` is set by the API (`GAME_CODE`, default `matemagos`, must exist in `flying.jogos`). Send at most one of:

- `questao_codigo`: the bank question answered (`flying.questoes.codigo_externo`, as in `GET /questoes/pacote`) → `origem = acervo`. The API looks up the current id, so it keeps working when the bank is reloaded and ids change. A code no longer in the bank (an old local copy) stores the answer without origin instead of failing. If `questao_id` is sent too, the code wins;
- `questao_id`: the bank question answered (`flying.questoes.id`, as returned by `GET /questoes/random`) → `origem = acervo`. Kept for older builds; an unknown id is refused;
- `gerador`: the game's generator and version (e.g. `fracoes-v1`, lowercase) → `origem = gerada`.

Older game builds send neither and the row is stored without origin. Requires `sql/11_jogo_e_origem_das_respostas.sql`.

```bash
curl -X POST http://localhost:8080/habilidades \
  -H "Content-Type: application/json" \
  -d '{"matricula":"20260001","habilidade":"EF05MA03","tentativas":3,"acertos":2,"performance":0.6667,"gerador":"fracoes-v1"}'
```

### Match with its answers, sent later (`POST /partidas`)

The game keeps every finished match on the device and sends it when there is network, offline play included. It sends the match fields as before plus:

- `envio_id`: a uuid made by the game. If the reply is lost and the game sends the same match again, the API answers `200` with `"duplicado": true` and stores nothing (`flying.partidas.envio`, unique; Sabido `migrations/20261203_envio_partidas.sql`). A new match answers `201`. Before that migration the field is accepted but repeats are not detected;
- `idade`: seconds since the match ended, measured on the device (a wrong device clock does not matter). `partidas.data` and the answers' `habilidades.atualizado_em` are set to that time, and a direction counts if it applied then. 0 to 1 year;
- `habilidades`: the answers of the match, each with the fields of `POST /habilidades` without `matricula` (at most 200).

The match and its answers are stored in one transaction: an invalid answer refuses the whole match (`400`, message starting with `habilidades[i]`). The game drops a match the API refuses with a 4xx and keeps it for another try when the API cannot be reached or answers 5xx. Older builds send none of these fields and post the answers to `/habilidades`, which also accepts `idade`.

```bash
curl -X POST http://localhost:8080/partidas \
  -H "Content-Type: application/json" \
  -d '{"matricula":"20260001","envio_id":"8a6c1c1e-6a4e-4b8e-9d1e-2f0c4a1b7e55","idade":5400,"questoes":5,"acertos":4,"duracao":95.5,"tempo":6.2,"vitoria":true,"pvp":false,"pontos":0,"habilidades":[{"habilidade":"EF06MA03","tentativas":3,"acertos":2,"performance":0.6667,"questao_codigo":"SAEB13-28888"}]}'
```

### Directions from Sabido interventions (`GET /direcionamentos/:matricula`)

Teachers and managers create pedagogical interventions in Sabido; the game actions (missions and small class or school tournaments) are published to `flying.direcionamentos`. Requires `migrations/20261127_direcionamentos.sql` (Sabido repository). Before it runs, the route returns `[]` and the fields below are ignored.

```bash
curl "http://localhost:8080/direcionamentos/20260001?modo=individual"
```

```json
[{ "id": 12, "tipo": "missao", "nome": null, "peso": 0.5, "classificacao": null, "modo": null, "jogo": null,
   "inicio": "...", "fim": "...", "equipe": null,
   "habilidades": [{ "matriz": "bncc", "codigo": "EF05MA08" }, { "matriz": "saeb", "codigo": "D3" }],
   "bncc": ["EF05MA08"] }]
```

- `peso`: share of the questions to draw from `bncc` (up to 0.7 in a mission, up to 1 in a tournament). With several directions, join the skills and use the largest weight.
- `tipo = torneio`: a tournament separate from the official ranking. Pair only its participants (Fusion session property), show `nome`; `classificacao` is `evolucao`, `equipes` (use `equipe`) or `pontos`. Sabido computes its ranking.
- `modo`: send `individual` or `pvp` to get only the directions for that mode.

Then send `direcionamento_id` with `POST /partidas` and `POST /habilidades` for every match and answer played under it, and `pontos` (points earned in the match, the same amount added to `alunos.pontos`) with every match. A direction that ended (more than 2 hours ago), was deactivated, belongs to another game or does not include the student is stored as empty instead of rejecting the row.

Tournament ranking, for one of its participants (others show only the short name; `eu` marks the asking student):

```bash
curl "http://localhost:8080/torneios/12/ranking?matricula=20260001"
```

It returns `torneio`, `alunos` (posicao, nome, equipe, partidas, vitorias, pontos, respostas, acerto, acerto_antes, evolucao, eu) and `equipes` (ranked by mean evolution, or by points when the tournament ranks by points). Computed by `flying.ranking_torneio` (Sabido `migrations/20261128_ranking_torneio.sql`), the same function Sabido uses.

Bank questions can be filtered by BNCC code: `GET /questoes/random?bncc=EF05MA08,EF05MA03`.

### Question pack (`GET /questoes/pacote`)

The whole question bank in one JSON, for the game to keep locally and play offline: `{ "versao", "total", "questoes": [ { id, codigo, questao, alternativas, resposta, imagem, bncc, contexto, disciplina, etapa } ] }`. `alternativas` holds only the wrong options and `resposta` the right one.

`versao` is a hash of the content and also goes in the `ETag` header. Send it back in `If-None-Match`: an unchanged bank answers `304` with no body. Any edit, addition or removal of a question changes it. With `Accept-Encoding: gzip` the body is gzipped (the whole bank is under 20 KB that way).

```bash
curl -i --compressed http://localhost:8080/questoes/pacote
curl -i -H 'If-None-Match: "<versao>"' http://localhost:8080/questoes/pacote
```

### Teacher login by email (`/professores`)

Teachers log in with the email in `flying.servidores` and a 6-digit code sent to it. Requires `sql/12_codigos_acesso_servidores.sql` and the variables `RESEND_API_KEY` and `EMAIL_FROM` (an address on a domain verified in Resend).

- `POST /professores/codigo` `{ "email" }`: `204` sent, `400` invalid email, `403` expired ticket, `404` not registered, `429` wait (55 s between codes, 5 per hour), `502` the email could not be sent, `503` email not configured.
- `POST /professores/login` `{ "email", "codigo" }`: `200` `{ id, nome, avatar, ticket }`, `401` wrong code, `403` expired ticket, `410` expired code (10 minutes), `429` more than 5 attempts.
- `GET /professores/:id/acesso`: `200` `{ "acesso": "valido" | "expirado" }`, `404` unknown id. The game asks it when it opens with a teacher logged in.

The ticket follows the student rule: it blocks only after `tickets.validade`; a teacher without a ticket gets in. A code works once, a new one replaces the previous, and only its hash is stored. Both routes also allow 60 requests per IP every 15 minutes, counted in memory.

### Google / Apple login (`/contas`)

For people who play on their own. Requires `sql/13_contas.sql` and the variables `GOOGLE_CLIENT_ID` (the **web** client id) and `APPLE_CLIENT_ID` (the iOS bundle id).

- `POST /contas/login` `{ "provedor": "google" | "apple", "token", "nonce", "nome", "aceite", "escola" }`: `token` is the provider's ID token, requested with the SHA-256 (hex) of `nonce`; `nome` is only used for Apple. Answers `200` `{ tipo, id, nome, avatar, ticket, assinante }`, `401` invalid token, `503` not configured or provider unavailable. `aceite` tells if the player accepted the policies: with `false`, someone without an account gets `tipo` `nova` and `id` 0, and nothing is stored; the game asks and sends the same login again with `true`. Without the field (older versions of the game) the account is created at once. `escola` `false` (the game outside Brazil) skips the teacher check below, so a teacher also gets a common account.
- `GET /contas/:id/acesso`: `200` `{ "assinante" }`, `404` unknown id.
- `POST /contas/:id/excluir` `{ "provedor", "token", "nonce", "codigo" }`: deletes the account for good, after a new login at the provider. `codigo` is Apple's authorization code of that login, used to cancel the "Sign in with Apple" authorization (required by the App Store). It needs `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY` (contents of the `.p8` file); without them, or if Apple fails, the account is deleted anyway and the reason goes to the log. Answers `204`, `401` invalid token, `403` the token is of someone else, `404` unknown id.

`tipo` is `professor` when the email belongs to a teacher in `flying.servidores` with a valid ticket and the provider is the authority for that email; otherwise `conta`, stored in `flying.contas`. An account is a subscriber while its `ticket` is valid in `flying.tickets`.

### Tests

```bash
TEST_DATABASE_URL=postgresql://... npm test
```

Use a disposable copy of the Flying database with the directions migration applied: the tests write and remove rows. `test/questoes.test.js` (question pack and `questao_codigo`) and `test/partidas.test.js` (matches sent later; needs `20261203_envio_partidas.sql`) only need the current `flying` schema: `pg_dump --schema-only -n flying` of the real database is enough.
