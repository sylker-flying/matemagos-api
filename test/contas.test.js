// Google / Apple login. Run against a disposable copy of the Flying schema with sql/12 and sql/13 applied:
//   TEST_DATABASE_URL=postgresql://... node --test test/contas.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const http = require("http");
const { generateKeyPair, exportJWK, exportPKCS8, jwtVerify, SignJWT } = require("jose");

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error("Set TEST_DATABASE_URL to a disposable copy of the Flying database.");
}
process.env.DATABASE_URL = url;
process.env.DB_SCHEMA = "flying";
process.env.GOOGLE_CLIENT_ID = "google-teste";
process.env.APPLE_CLIENT_ID = "com.teste.app";
const { app, pool } = require("../src/server");

const ID = 990000010;
const NONCE = "nonce-de-teste-1234567890";
let server, keyServer, base, privateKey, otherKey, applePublicKey;
// Requests received by the fake Apple, and how it answers them.
let appleCalls = [];
let appleFails = null;

const cleanup = async () => {
  await pool.query("DELETE FROM flying.contas WHERE sub LIKE 'teste-%'");
  await pool.query("DELETE FROM flying.servidores WHERE id = $1", [ID]);
  await pool.query("DELETE FROM flying.tickets WHERE nome = 'teste-contas'");
};
const sign = (claims, { iss = "https://accounts.google.com", aud = "google-teste", exp = "5m", key = privateKey } = {}) =>
  new SignJWT({ nonce: crypto.createHash("sha256").update(NONCE).digest("hex"), ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(key);
const login = async (token, extra) => {
  const r = await fetch(`${base}/contas/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provedor: "google", token, nonce: NONCE, ...extra })
  });
  return { status: r.status, body: await r.json() };
};
const apple = async (claims, extra) =>
  login(await sign(claims, { iss: "https://appleid.apple.com", aud: "com.teste.app" }), { provedor: "apple", ...extra });
const teacher = { email: "prof.teste@gmail.com", email_verified: true };

before(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  keyServer = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (!req.url.startsWith("/auth/")) return res.end(JSON.stringify({ keys: [jwk] }));
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = req.url.slice("/auth/".length);
    appleCalls.push({ path, ...Object.fromEntries(new URLSearchParams(body)) });
    if (appleFails === path) return res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
    return res.end(path === "token" ? JSON.stringify({ access_token: "a", refresh_token: "refresh-teste" }) : "");
  });
  await new Promise((done) => keyServer.listen(0, done));
  process.env.GOOGLE_JWKS_URL = process.env.APPLE_JWKS_URL = `http://127.0.0.1:${keyServer.address().port}/`;
  process.env.APPLE_AUTH_URL = `${process.env.APPLE_JWKS_URL}auth`;
  const appleKey = await generateKeyPair("ES256", { extractable: true });
  applePublicKey = appleKey.publicKey;
  process.env.APPLE_TEAM_ID = "TIME123456";
  process.env.APPLE_KEY_ID = "CHAVE12345";
  // In one line, as some panels save it.
  process.env.APPLE_PRIVATE_KEY = (await exportPKCS8(appleKey.privateKey)).replaceAll("\n", "\\n");
  await cleanup();
  await pool.query("INSERT INTO flying.tickets (nome, validade) VALUES ('teste-contas', CURRENT_DATE)");
  await pool.query(
    "INSERT INTO flying.servidores (id, matricula, nome, email, ticket) VALUES ($1, 'teste-contas', 'Ana Teste', 'Prof.Teste@gmail.com', 'teste-contas')", [ID]);
  await new Promise((done) => (server = app.listen(0, done)));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await cleanup();
  server?.close();
  keyServer?.close();
  await pool.end();
});

test("cria a conta uma vez e a reconhece depois", async () => {
  const first = await login(await sign({ sub: "teste-1", email: "ze@gmail.com", email_verified: true, name: "Zé Silva" }));
  assert.equal(first.status, 200);
  assert.equal(first.body.tipo, "conta");
  assert.equal(first.body.nome, "Zé Silva");
  assert.equal(first.body.assinante, false);
  const again = await login(await sign({ sub: "teste-1" }));
  assert.equal(again.body.id, first.body.id);
  assert.equal(again.body.nome, "Zé Silva");
});

test("a conta com ticket válido é assinante; vencido, não", async () => {
  const { body } = await login(await sign({ sub: "teste-2" }));
  const access = async () => (await fetch(`${base}/contas/${body.id}/acesso`)).json();
  assert.deepEqual(await access(), { assinante: false });
  await pool.query("UPDATE flying.contas SET ticket = 'teste-contas' WHERE id = $1", [body.id]);
  assert.deepEqual(await access(), { assinante: true });
  await pool.query("UPDATE flying.tickets SET validade = CURRENT_DATE - 1 WHERE nome = 'teste-contas'");
  assert.deepEqual(await access(), { assinante: false });
  await pool.query("UPDATE flying.tickets SET validade = CURRENT_DATE WHERE nome = 'teste-contas'");
  assert.equal((await fetch(`${base}/contas/999999999/acesso`)).status, 404);
  assert.equal((await fetch(`${base}/contas/abc/acesso`)).status, 400);
});

test("email de servidor entra como professor, sem criar conta", async () => {
  const { body } = await login(await sign({ sub: "teste-3", ...teacher }));
  assert.equal(body.tipo, "professor");
  assert.equal(body.id, ID);
  assert.equal((await apple({ sub: "teste-3", ...teacher, email_verified: "true" })).body.tipo, "professor");
  assert.equal((await pool.query("SELECT 1 FROM flying.contas WHERE sub = 'teste-3'")).rowCount, 0);
});

test("professor com ticket vencido recebe conta própria", async () => {
  await pool.query("UPDATE flying.tickets SET validade = CURRENT_DATE - 1 WHERE nome = 'teste-contas'");
  assert.equal((await login(await sign({ sub: "teste-4", ...teacher }))).body.tipo, "conta");
  await pool.query("UPDATE flying.tickets SET validade = CURRENT_DATE WHERE nome = 'teste-contas'");
});

test("fora do Brasil, o professor recebe conta comum", async () => {
  const claims = { sub: "teste-exterior", ...teacher };
  assert.equal((await login(await sign(claims), { escola: false, aceite: false })).body.tipo, "nova");
  assert.equal((await login(await sign(claims), { escola: false, aceite: true })).body.tipo, "conta");
  assert.equal((await login(await sign(claims), { escola: true })).body.tipo, "professor");
});

test("email sem garantia do provedor não vira professor", async () => {
  await pool.query("UPDATE flying.servidores SET email = 'prof@escola.com' WHERE id = $1", [ID]);
  const claims = { sub: "teste-5", email: "prof@escola.com", email_verified: true };
  assert.equal((await login(await sign(claims))).body.tipo, "conta");
  assert.equal((await login(await sign({ ...claims, hd: "escola.com" }))).body.tipo, "professor");
  assert.equal((await login(await sign({ ...claims, hd: "escola.com", email_verified: false }))).body.tipo, "conta");
  assert.equal((await apple({ ...claims, is_private_email: "true" })).body.tipo, "conta");
  await pool.query("UPDATE flying.servidores SET email = 'Prof.Teste@gmail.com' WHERE id = $1", [ID]);
});

test("na Apple o nome vem do jogo e não se perde", async () => {
  assert.equal((await apple({ sub: "teste-6" }, { nome: "Bia Souza" })).body.nome, "Bia Souza");
  assert.equal((await apple({ sub: "teste-6" })).body.nome, "Bia Souza");
});

test("sem o aceite da política nada é guardado", async () => {
  const count = async (sub) => (await pool.query("SELECT 1 FROM flying.contas WHERE sub = $1", [sub])).rowCount;
  const token = await sign({ sub: "teste-10", email: "nova@gmail.com", email_verified: true, name: "Lia Reis" });

  const before = await login(token, { aceite: false });
  assert.equal(before.status, 200);
  assert.equal(before.body.tipo, "nova");
  assert.equal(before.body.id, 0);
  assert.equal(await count("teste-10"), 0);

  // The game sends the same token again after the player accepts.
  const accepted = await login(token, { aceite: true });
  assert.equal(accepted.body.tipo, "conta");
  assert.equal(accepted.body.nome, "Lia Reis");
  assert.equal(await count("teste-10"), 1);

  // On another device: the account exists, so it logs in.
  const again = await login(await sign({ sub: "teste-10" }), { aceite: false });
  assert.deepEqual([again.body.tipo, again.body.id], ["conta", accepted.body.id]);

  assert.equal((await login(await sign({ sub: "teste-11", ...teacher }), { aceite: false })).body.tipo, "professor");
  assert.equal((await login(await sign({ sub: "teste-11" }, { key: otherKey }), { aceite: false })).status, 401);
  assert.equal(await count("teste-11"), 0);
});

test("tokens inválidos são recusados", async () => {
  const claims = { sub: "teste-7" };
  assert.equal((await login(await sign(claims, { key: otherKey }))).status, 401);
  assert.equal((await login(await sign(claims, { aud: "outro-app" }))).status, 401);
  assert.equal((await login(await sign(claims, { iss: "https://appleid.apple.com" }))).status, 401);
  assert.equal((await login(await sign(claims, { exp: "-5m" }))).status, 401);
  assert.equal((await login(await sign(claims), { nonce: "outro-nonce-1234567890" })).status, 401);
  assert.equal((await login("abc")).status, 401);
  assert.equal((await login(await sign(claims), { provedor: "toString" })).status, 400);
  assert.equal((await pool.query("SELECT 1 FROM flying.contas WHERE sub = 'teste-7'")).rowCount, 0);
});

test("só o dono exclui a conta", async () => {
  const { body } = await login(await sign({ sub: "teste-8" }));
  const remove = async (claims, id = body.id, options) => {
    const r = await fetch(`${base}/contas/${id}/excluir`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provedor: "google", token: await sign(claims, options), nonce: NONCE })
    });
    return r.status;
  };
  const exists = async () => (await fetch(`${base}/contas/${body.id}/acesso`)).status === 200;
  assert.equal(await remove({ sub: "teste-9" }), 403);
  assert.equal(await remove({ sub: "teste-8" }, body.id, { key: otherKey }), 401);
  assert.equal(await remove({ sub: "teste-8" }, "abc"), 400);
  assert.equal((await fetch(`${base}/contas/${body.id}/excluir`, { method: "POST" })).status, 400);
  assert.equal(await exists(), true);
  assert.equal(await remove({ sub: "teste-8" }), 204);
  assert.equal(await exists(), false);
  assert.equal(await remove({ sub: "teste-8" }), 404);
});

test("apagar a conta Apple cancela a autorização, e uma falha lá não impede a exclusão", async () => {
  const claims = { sub: "teste-12" };
  const create = async () => (await apple(claims)).body.id;
  const exists = async (id) => (await fetch(`${base}/contas/${id}/acesso`)).status === 200;
  const remove = async (id, extra, who = claims) => {
    appleCalls = [];
    const token = await sign(who, { iss: "https://appleid.apple.com", aud: "com.teste.app" });
    const r = await fetch(`${base}/contas/${id}/excluir`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provedor: "apple", token, nonce: NONCE, ...extra })
    });
    return r.status;
  };

  let id = await create();
  // Someone else's login deletes nothing and revokes nothing.
  assert.equal(await remove(id, { codigo: "codigo-teste" }, { sub: "teste-13" }), 403);
  assert.equal(appleCalls.length, 0);

  assert.equal(await remove(id, { codigo: "codigo-teste" }), 204);
  assert.equal(await exists(id), false);
  assert.deepEqual(appleCalls.map((call) => call.path), ["token", "revoke"]);
  const [token, revoke] = appleCalls;
  assert.deepEqual([token.grant_type, token.code, token.client_id], ["authorization_code", "codigo-teste", "com.teste.app"]);
  assert.deepEqual([revoke.token, revoke.token_type_hint, revoke.client_id], ["refresh-teste", "refresh_token", "com.teste.app"]);
  const secret = await jwtVerify(token.client_secret, applePublicKey, {
    issuer: "TIME123456", subject: "com.teste.app", audience: "https://appleid.apple.com"
  });
  assert.equal(secret.protectedHeader.kid, "CHAVE12345");

  for (const step of ["token", "revoke"]) {
    id = await create();
    appleFails = step;
    assert.equal(await remove(id, { codigo: "codigo-teste" }), 204, step);
    assert.equal(await exists(id), false);
  }
  appleFails = null;

  // Installed versions send no code.
  id = await create();
  assert.equal(await remove(id), 204);
  assert.equal(appleCalls.length, 0);

  id = await create();
  const key = process.env.APPLE_PRIVATE_KEY;
  delete process.env.APPLE_PRIVATE_KEY;
  assert.equal(await remove(id, { codigo: "codigo-teste" }), 204);
  process.env.APPLE_PRIVATE_KEY = key;
  assert.equal(appleCalls.length, 0);
});
