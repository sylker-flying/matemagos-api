// Matches sent with their answers (offline play): POST /partidas with envio_id, idade and habilidades.
// Run against a disposable copy of the Flying database with migration 20261203_envio_partidas.sql applied:
//   TEST_DATABASE_URL=postgresql://... node --test test/partidas.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error("Set TEST_DATABASE_URL to a disposable copy of the Flying database.");
}
process.env.DATABASE_URL = url;
process.env.DB_SCHEMA = "flying";
const { app, pool } = require("../src/server");

const MATRICULA = "teste-api-partidas";
let server;
let base;
let questaoId;
let direcaoId;

const cleanup = async () => {
  await pool.query("DELETE FROM flying.habilidades WHERE matricula = $1", [MATRICULA]);
  await pool.query("DELETE FROM flying.partidas WHERE matricula = $1", [MATRICULA]);
  await pool.query("DELETE FROM flying.direcionamentos WHERE intervencao = 'teste-api-partidas'");
  await pool.query("DELETE FROM flying.questoes WHERE codigo_externo = 'TESTE-API-PARTIDA'");
  await pool.query("DELETE FROM flying.alunos WHERE matricula = $1", [MATRICULA]);
};

before(async () => {
  await cleanup();
  await pool.query("INSERT INTO flying.jogos (codigo, nome) VALUES ('matemagos', 'Matemagos') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO flying.escolas (codigo, nome) VALUES ('teste-api', 'Escola Teste API') ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO flying.alunos (matricula, nome, escola) VALUES ($1, 'Teste API', 'teste-api')", [MATRICULA]);
  const q = await pool.query(
    `INSERT INTO flying.questoes (questao, alternativas, resposta, bncc, disciplina, etapa, codigo_externo)
     VALUES ('Quanto é 5 × 5?', '["10","20","30"]'::jsonb, '25', 'EF06MA03', 'MA', 'EF06', 'TESTE-API-PARTIDA') RETURNING id`
  );
  questaoId = Number(q.rows[0].id);
  // A mission that ended two days ago: a match played three days ago, offline, still counts for it.
  const d = await pool.query(
    `INSERT INTO flying.direcionamentos (intervencao, acao, tipo, peso, inicio, fim, ativo)
     VALUES ('teste-api-partidas', 'teste-api-partidas', 'missao', 0.5, now() - interval '10 days', now() - interval '2 days', true) RETURNING id`
  );
  direcaoId = Number(d.rows[0].id);
  await pool.query("INSERT INTO flying.direcionamento_alunos (direcionamento, matricula) VALUES ($1, $2)", [direcaoId, MATRICULA]);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await cleanup();
  server?.close();
  await pool.end();
});

const partida = (fields) =>
  fetch(base + "/partidas", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ matricula: MATRICULA, questoes: 3, acertos: 2, duracao: 60, tempo: 5, vitoria: true, pvp: false, ...fields })
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

const answers = [
  { habilidade: "EF06MA03", tentativas: 2, acertos: 2, performance: 1, questao_codigo: "TESTE-API-PARTIDA" },
  { habilidade: "ef06ma07", tentativas: 1, acertos: 0, performance: 0, gerador: "fracoes-v1" }
];

test("a partida e as respostas são gravadas juntas, com a data em que foram jogadas", async () => {
  const envio = crypto.randomUUID();
  const { status, body } = await partida({ envio_id: envio, idade: 3600, habilidades: answers });
  assert.equal(status, 201);
  assert.equal(body.duplicado, false);
  assert.equal(body.habilidades, 2);

  const p = await pool.query("SELECT envio, extract(epoch FROM now() - data) AS idade FROM flying.partidas WHERE id = $1", [body.id]);
  assert.equal(p.rows[0].envio, envio);
  assert.ok(Math.abs(Number(p.rows[0].idade) - 3600) < 60);

  const h = await pool.query(
    `SELECT habilidade, origem, questao_id, gerador, extract(epoch FROM now() - atualizado_em) AS idade
       FROM flying.habilidades WHERE matricula = $1 ORDER BY habilidade`, [MATRICULA]);
  assert.equal(h.rowCount, 2);
  assert.equal(h.rows[0].origem, "acervo");
  assert.equal(Number(h.rows[0].questao_id), questaoId);
  assert.equal(h.rows[1].habilidade, "EF06MA07");
  assert.equal(h.rows[1].gerador, "fracoes-v1");
  for (const row of h.rows) assert.ok(Math.abs(Number(row.idade) - 3600) < 60);
});

test("reenviar o mesmo envio não grava de novo", async () => {
  const envio = crypto.randomUUID();
  const first = await partida({ envio_id: envio, habilidades: answers });
  const again = await partida({ envio_id: envio.toUpperCase(), habilidades: answers });
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicado, true);
  assert.equal(again.body.id, first.body.id);
  const count = await pool.query("SELECT count(*)::int AS n FROM flying.habilidades WHERE matricula = $1 AND atualizado_em > now() - interval '1 minute'", [MATRICULA]);
  // Only the two answers of this match are recent: the first test's are an hour old.
  assert.equal(count.rows[0].n, 2);
});

test("o direcionamento vale pela data em que a partida foi jogada", async () => {
  const dias = (n) => n * 24 * 3600;
  const played = await partida({ envio_id: crypto.randomUUID(), idade: dias(3), direcionamento_id: direcaoId,
    habilidades: [{ ...answers[0], direcionamento_id: direcaoId }] });
  assert.equal(played.status, 201);
  assert.equal(played.body.direcionamento_id, direcaoId);
  const h = await pool.query("SELECT direcionamento_id FROM flying.habilidades WHERE matricula = $1 AND direcionamento_id IS NOT NULL", [MATRICULA]);
  assert.equal(h.rowCount, 1);

  // Played now, after the mission ended: stored without it.
  const late = await partida({ envio_id: crypto.randomUUID(), direcionamento_id: direcaoId });
  assert.equal(late.status, 201);
  assert.equal(late.body.direcionamento_id, null);
});

test("uma resposta inválida recusa a partida inteira", async () => {
  const before = await pool.query("SELECT count(*)::int AS n FROM flying.partidas WHERE matricula = $1", [MATRICULA]);
  const bad = await partida({ envio_id: crypto.randomUUID(), habilidades: [answers[0], { habilidade: "EF06MA03", tentativas: 1, acertos: 2 }] });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /^habilidades\[1\]/);
  const missing = await partida({ envio_id: crypto.randomUUID(), habilidades: [{ ...answers[0], questao_codigo: undefined, questao_id: 999999999 }] });
  assert.equal(missing.status, 400);
  const after = await pool.query("SELECT count(*)::int AS n FROM flying.partidas WHERE matricula = $1", [MATRICULA]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("campos novos inválidos são recusados", async () => {
  assert.equal((await partida({ envio_id: "nao-e-uuid" })).status, 400);
  assert.equal((await partida({ idade: -1 })).status, 400);
  assert.equal((await partida({ idade: 400 * 24 * 3600 })).status, 400);
  assert.equal((await partida({ habilidades: "x" })).status, 400);
  assert.equal((await partida({ habilidades: [1] })).status, 400);
});

test("builds antigos: partida sem envio e respostas em /habilidades, datadas agora", async () => {
  const p = await partida({});
  assert.equal(p.status, 201);
  assert.equal(p.body.envio_id, null);
  const h = await fetch(base + "/habilidades", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ matricula: MATRICULA, ...answers[1] })
  });
  assert.equal(h.status, 201);
  const row = await pool.query("SELECT extract(epoch FROM now() - data) AS idade FROM flying.partidas WHERE id = $1", [p.body.id]);
  assert.ok(Number(row.rows[0].idade) < 60);
});
