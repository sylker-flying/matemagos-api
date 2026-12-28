// Teacher login by email. Run against a disposable copy of the Flying schema with sql/12 applied:
//   TEST_DATABASE_URL=postgresql://... node --test test/professores.test.js
const { test, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error("Set TEST_DATABASE_URL to a disposable copy of the Flying database.");
}
process.env.DATABASE_URL = url;
process.env.DB_SCHEMA = "flying";
process.env.RESEND_API_KEY = "teste";
process.env.EMAIL_FROM = "Matemagos <teste@example.com>";
const { app, pool } = require("../src/server");

const ID = 990000001;
const EMAIL = "teste-api-professor@example.com";
let server, provider, base;
let sent = [];
let providerStatus = 200;

const post = (path, body) =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
const ask = (email = EMAIL) => post("/professores/codigo", { email });
const login = (codigo, email = EMAIL) => post("/professores/login", { email, codigo });
const lastCode = () => sent.at(-1).text.match(/\d{6}/)[0];
const wrongCode = () => (lastCode() === "000000" ? "111111" : "000000");
const age = (sql) => pool.query(`UPDATE flying.codigos_acesso_servidores SET ${sql} WHERE servidor_id = $1`, [ID]);

const TICKET = "teste-api-prof";
// days: validade counted from today; null leaves the teacher without a ticket.
const setTicket = async (days) => {
  await pool.query("UPDATE flying.servidores SET ticket = NULL WHERE id = $1", [ID]);
  await pool.query("DELETE FROM flying.tickets WHERE nome = $1", [TICKET]);
  if (days === null) return;
  await pool.query("INSERT INTO flying.tickets (nome, validade) VALUES ($1, CURRENT_DATE + $2::int)", [TICKET, days]);
  await pool.query("UPDATE flying.servidores SET ticket = $2 WHERE id = $1", [ID, TICKET]);
};
const access = async (id = ID) => {
  const r = await fetch(`${base}/professores/${id}/acesso`);
  return [r.status, (await r.json()).acesso];
};

before(async () => {
  provider = http.createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      if (providerStatus === 200) sent.push(JSON.parse(data));
      res.writeHead(providerStatus, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await new Promise((done) => provider.listen(0, done));
  process.env.RESEND_API_URL = `http://127.0.0.1:${provider.address().port}`;
  await pool.query("DELETE FROM flying.servidores WHERE id = $1", [ID]);
  await pool.query("INSERT INTO flying.servidores (id, matricula, nome, email) VALUES ($1, 'teste-api-prof', 'Ana Teste', $2)", [
    ID,
    " Teste-API-Professor@example.com "
  ]);
  await new Promise((done) => (server = app.listen(0, done)));
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  sent = [];
  providerStatus = 200;
  await pool.query("DELETE FROM flying.codigos_acesso_servidores WHERE servidor_id = $1", [ID]);
  await setTicket(null);
});

after(async () => {
  await setTicket(null);
  await pool.query("DELETE FROM flying.servidores WHERE id = $1", [ID]);
  server?.close();
  provider?.close();
  await pool.end();
});

test("envia o código e entra uma única vez", async () => {
  assert.equal((await ask()).status, 204);
  assert.deepEqual(sent[0].to, [EMAIL]);
  const ok = await login(lastCode());
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { id: ID, nome: "Ana Teste", avatar: null, ticket: null });
  assert.equal((await login(lastCode())).status, 401);
});

test("email inválido ou não cadastrado", async () => {
  assert.equal((await ask("abc")).status, 400);
  assert.equal((await ask("ninguem@example.com")).status, 404);
  assert.equal(sent.length, 0);
});

test("um novo código só depois do intervalo, e ele substitui o anterior", async () => {
  await ask();
  const first = lastCode();
  assert.equal((await ask()).status, 429);
  await age("enviado_em = now() - interval '1 minute'");
  assert.equal((await ask()).status, 204);
  if (first !== lastCode()) assert.equal((await login(first)).status, 401);
  assert.equal((await login(lastCode())).status, 200);
});

test("pedidos simultâneos enviam um só email", async () => {
  const statuses = (await Promise.all([ask(), ask(), ask()])).map((r) => r.status).sort();
  assert.deepEqual(statuses, [204, 429, 429]);
  assert.equal(sent.length, 1);
});

test("limite de códigos por hora", async () => {
  await ask();
  await age("enviado_em = now() - interval '2 minutes', envios = 5");
  assert.equal((await ask()).status, 429);
  await age("janela_inicio = now() - interval '61 minutes'");
  assert.equal((await ask()).status, 204);
});

test("código expirado", async () => {
  await ask();
  await age("expira_em = now() - interval '1 second'");
  assert.equal((await login(lastCode())).status, 410);
});

test("bloqueia depois de 5 tentativas, mesmo com o código certo", async () => {
  await ask();
  for (let i = 0; i < 5; i++) assert.equal((await login(wrongCode())).status, 401);
  assert.equal((await login(lastCode())).status, 429);
});

test("se o email falha, o professor pode tentar de novo na hora", async () => {
  providerStatus = 500;
  assert.equal((await ask()).status, 502);
  providerStatus = 200;
  assert.equal((await ask()).status, 204);
  assert.equal((await login(lastCode())).status, 200);
});

test("ticket vencido bloqueia o envio, o login e a sessão salva", async () => {
  await ask();
  await setTicket(-1);
  assert.equal((await login(lastCode())).status, 403);
  assert.equal((await ask()).status, 403);
  assert.equal(sent.length, 1);
  assert.deepEqual(await access(), [200, "expirado"]);
});

test("no dia da validade, ou sem ticket, o acesso vale", async () => {
  assert.deepEqual(await access(), [200, "valido"]);
  await setTicket(0);
  assert.deepEqual(await access(), [200, "valido"]);
  assert.equal((await ask()).status, 204);
  assert.equal((await login(lastCode())).status, 200);
});

test("acesso de id desconhecido ou inválido", async () => {
  assert.equal((await access(990000002))[0], 404);
  assert.equal((await access("abc"))[0], 400);
});
