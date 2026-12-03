// Run against a disposable copy of the Flying database (schema only is enough):
//   TEST_DATABASE_URL=postgresql://... node --test test/questoes.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error("Set TEST_DATABASE_URL to a disposable copy of the Flying database.");
}
process.env.DATABASE_URL = url;
process.env.DB_SCHEMA = "flying";
const { app, pool } = require("../src/server");

const MATRICULA = "teste-api-questoes";
let server;
let base;
const ids = {};

const insertQuestion = async (codigo, questao, resposta) => {
  const { rows } = await pool.query(
    `INSERT INTO flying.questoes (questao, alternativas, resposta, bncc, disciplina, etapa, codigo_externo)
     VALUES ($1, '["1","2","3"]'::jsonb, $2, 'EF06MA03', 'MA', 'EF06', $3) RETURNING id`,
    [questao, resposta, codigo]
  );
  return Number(rows[0].id);
};

before(async () => {
  await pool.query("DELETE FROM flying.habilidades WHERE matricula = $1", [MATRICULA]);
  await pool.query("DELETE FROM flying.questoes WHERE codigo_externo LIKE 'TESTE-API-%'");
  await pool.query("DELETE FROM flying.alunos WHERE matricula = $1", [MATRICULA]);
  await pool.query("INSERT INTO flying.jogos (codigo, nome) VALUES ('matemagos', 'Matemagos') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO flying.escolas (codigo, nome) VALUES ('teste-api', 'Escola Teste API') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO flying.alunos (matricula, nome, escola) VALUES ($1, 'Teste API', 'teste-api')", [MATRICULA]);
  ids.a = await insertQuestion("TESTE-API-A", "Quanto é 2 + 2?", "4");
  ids.b = await insertQuestion("TESTE-API-B", "Quanto é 3 × 3?", "9");
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await pool.query("DELETE FROM flying.habilidades WHERE matricula = $1", [MATRICULA]);
  await pool.query("DELETE FROM flying.questoes WHERE codigo_externo LIKE 'TESTE-API-%'");
  await pool.query("DELETE FROM flying.alunos WHERE matricula = $1", [MATRICULA]);
  await pool.query("DELETE FROM flying.escolas WHERE codigo = 'teste-api' AND NOT EXISTS (SELECT 1 FROM flying.alunos WHERE escola = 'teste-api')");
  server?.close();
  await pool.end();
});

const pacote = (headers = {}) => fetch(base + "/questoes/pacote", { headers });

test("o pacote traz todas as questões, com versão no corpo e no ETag", async () => {
  const response = await pacote();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.match(body.versao, /^[0-9a-f]{16}$/);
  assert.equal(response.headers.get("etag"), `"${body.versao}"`);
  assert.equal(body.total, body.questoes.length);
  const a = body.questoes.find((q) => q.codigo === "TESTE-API-A");
  assert.equal(a.id, String(ids.a));
  assert.equal(a.resposta, "4");
  assert.deepEqual(a.alternativas, ["1", "2", "3"]);
  assert.equal(a.etapa, "EF06");
});

test("com a mesma versão em If-None-Match a resposta é 304 sem corpo", async () => {
  const etag = (await pacote()).headers.get("etag");
  const same = await pacote({ "If-None-Match": etag });
  assert.equal(same.status, 304);
  assert.equal(await same.text(), "");
  assert.equal((await pacote({ "If-None-Match": `W/${etag}` })).status, 304);
  assert.equal((await pacote({ "If-None-Match": '"0000000000000000"' })).status, 200);
});

test("mudar uma questão muda a versão", async () => {
  const before = (await pacote()).headers.get("etag");
  await pool.query("UPDATE flying.questoes SET questao = 'Quanto é 2 + 3?', resposta = '5' WHERE id = $1", [ids.a]);
  const after = await pacote({ "If-None-Match": before });
  assert.equal(after.status, 200);
  assert.notEqual(after.headers.get("etag"), before);
  await pool.query("UPDATE flying.questoes SET questao = 'Quanto é 2 + 2?', resposta = '4' WHERE id = $1", [ids.a]);
});

test("vem em gzip quando o cliente aceita", async () => {
  const { request } = require("http");
  const { port } = server.address();
  const raw = await new Promise((resolve, reject) => {
    request({ port, path: "/questoes/pacote", headers: { "Accept-Encoding": "gzip" } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ headers: res.headers, data: Buffer.concat(chunks) }));
    }).on("error", reject).end();
  });
  assert.equal(raw.headers["content-encoding"], "gzip");
  const body = JSON.parse(zlib.gunzipSync(raw.data).toString("utf8"));
  assert.ok(body.questoes.some((q) => q.codigo === "TESTE-API-B"));
});

const habilidade = (fields) =>
  fetch(base + "/habilidades", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ matricula: MATRICULA, habilidade: "EF06MA03", tentativas: 1, acertos: 1, performance: 1, ...fields })
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

test("questao_codigo é resolvido para o id atual da questão", async () => {
  const { status, body } = await habilidade({ questao_codigo: "TESTE-API-B" });
  assert.equal(status, 201);
  assert.equal(body.origem, "acervo");
  assert.equal(body.questao_id, ids.b);
});

test("o código vale mais que um questao_id antigo enviado junto", async () => {
  const { status, body } = await habilidade({ questao_codigo: "TESTE-API-A", questao_id: 999999999 });
  assert.equal(status, 201);
  assert.equal(body.questao_id, ids.a);
});

test("código que saiu do banco grava a resposta sem origem", async () => {
  const { status, body } = await habilidade({ questao_codigo: "TESTE-API-REMOVIDA" });
  assert.equal(status, 201);
  assert.equal(body.origem, null);
  assert.equal(body.questao_id, null);
});

test("código inválido ou junto com gerador é recusado", async () => {
  assert.equal((await habilidade({ questao_codigo: "inválido!" })).status, 400);
  assert.equal((await habilidade({ questao_codigo: "TESTE-API-A", gerador: "soma" })).status, 400);
});

test("clientes antigos continuam enviando só questao_id", async () => {
  const ok = await habilidade({ questao_id: ids.a });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.questao_id, ids.a);
  assert.equal((await habilidade({ questao_id: 999999999 })).status, 400);
});
