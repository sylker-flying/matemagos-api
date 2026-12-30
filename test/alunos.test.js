// What the student and leaderboard routes reveal. Run against a disposable copy of the Flying database (schema only is enough):
//   TEST_DATABASE_URL=postgresql://... node --test test/alunos.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error("Set TEST_DATABASE_URL to a disposable copy of the Flying database.");
}
process.env.DATABASE_URL = url;
process.env.DB_SCHEMA = "flying";
const { app, pool } = require("../src/server");

const FIELDS = ["matricula", "nome", "nickname", "avatar", "escola", "ano", "pontos", "progresso", "device", "ticket", "acesso", "validade"];
let server, base;

const cleanup = async () => {
  await pool.query("DELETE FROM flying.alunos WHERE matricula LIKE 'testealuno%'");
  await pool.query("DELETE FROM flying.tickets WHERE nome = 'teste-alunos'");
  await pool.query("DELETE FROM flying.escolas WHERE codigo = 'teste-alunos'");
};
const get = async (path) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json() };
};
const put = async (path, body) => {
  const r = await fetch(base + path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

before(async () => {
  await cleanup();
  await pool.query("INSERT INTO flying.tickets (nome, validade) VALUES ('teste-alunos', CURRENT_DATE)");
  await pool.query("INSERT INTO flying.escolas (codigo, nome) VALUES ('teste-alunos', 'Escola Teste')");
  await pool.query(
    `INSERT INTO flying.alunos (matricula, nome, sexo, nascimento, escola, ano, turma, pontos, ticket) VALUES
       ('testealuno1', 'Ana Maria Silva', 'F', '2015-03-02', 'teste-alunos', '5', 'B', 30, 'teste-alunos'),
       ('testealuno2', 'Beto', 'M', '2014-03-02', 'teste-alunos', '6', 'A', 50, 'teste-alunos')`
  );
  await new Promise((done) => (server = app.listen(0, done)));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await cleanup();
  server?.close();
  await pool.end();
});

test("o cadastro só traz o que o jogo lê, na ordem de sempre", async () => {
  const { status, body } = await get("/alunos/testealuno1");
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body), FIELDS);
  assert.equal(body.nome, "Ana S.");
  assert.equal(body.ano, "5");
  assert.equal(body.pontos, 30);
  assert.equal(body.acesso, "valido");
  assert.equal((await get("/alunos/testealuno2")).body.nome, "Beto");
  assert.equal((await get("/alunos/testealuno9")).status, 404);
});

test("select não alcança os campos retirados", async () => {
  assert.deepEqual((await get("/alunos/testealuno1?select=nome,ano")).body, { nome: "Ana S.", ano: "5" });
  for (const field of ["nascimento", "sexo", "turma", "id"]) {
    assert.equal((await get(`/alunos/testealuno1?select=${field}`)).status, 400);
  }
});

test("as respostas das alterações também não trazem os campos retirados", async () => {
  const stats = await put("/alunos/testealuno1/stats", { pontos: 40 });
  assert.equal(stats.body.pontos, 40);
  assert.deepEqual(Object.keys(stats.body), FIELDS);
  const avatar = await put("/alunos/testealuno1", { avatar: "Arcana" });
  assert.equal(avatar.body.avatar, "Arcana");
  assert.deepEqual(Object.keys(avatar.body), FIELDS);
});

test("a classificação não revela matrículas, e o jogo ainda acha a linha do jogador", async () => {
  const top = await get("/leaderboard/top?ticket=teste-alunos");
  const mine = await get("/leaderboard/rank/testealuno1?ticket=teste-alunos");
  assert.equal(JSON.stringify([top.body, mine.body]).includes("testealuno"), false);
  assert.deepEqual(top.body.map((row) => row.nome), ["Beto", "Ana S."]);
  assert.deepEqual(top.body.map((row) => row.matricula === mine.body.matricula), [false, true]);
  assert.equal(Number(mine.body.rank), 2);
});

test("muitas matrículas desconhecidas bloqueiam só aquela conexão, certas ou erradas", async () => {
  const from = async (ip, path, options = {}) =>
    (await fetch(base + path, { ...options, headers: { "Content-Type": "application/json", "X-Real-IP": ip } })).status;

  // The same mistake many times counts once, and right ones do not count.
  for (let i = 0; i < 110; i++) assert.equal(await from("10.0.0.1", "/alunos/testealuno9"), 404);
  for (let i = 0; i < 110; i++) assert.equal(await from("10.0.0.1", "/alunos/testealuno1"), 200);

  // Spread over the routes and sent together, they still share one limit.
  const tries = await Promise.all(
    Array.from({ length: 150 }, (_, i) => from("10.0.0.1", i % 2 ? `/alunos/testealunox${i}` : `/partidas?matricula=testealunox${i}`))
  );
  assert.equal(tries.filter((status) => status !== 429).length, 99);

  const body = JSON.stringify({ matricula: "testealuno1", deviceId: "a" });
  for (const [path, options] of [
    ["/alunos/testealuno1"],
    ["/direcionamentos/testealuno1"],
    ["/partidas?matricula=testealuno1"],
    ["/leaderboard/rank/testealuno1?ticket=teste-alunos"],
    ["/torneios/1/ranking?matricula=testealuno1"],
    ["/device-id", { method: "PUT", body }],
    ["/device-id/reset", { method: "PUT", body }],
    ["/alunos/testealuno1/stats", { method: "PUT", body }],
    ["/alunos/testealuno1", { method: "PUT", body }],
    ["/partidas", { method: "POST", body }],
    // A matricula in the address does not hide the one in the body.
    ["/habilidades?matricula=", { method: "POST", body }]
  ]) {
    assert.equal(await from("10.0.0.1", path, options), 429, path);
  }

  assert.equal(await from("10.0.0.2", "/alunos/testealuno1"), 200);
  assert.equal(await from("10.0.0.1", "/leaderboard/top?ticket=teste-alunos"), 200);
});
