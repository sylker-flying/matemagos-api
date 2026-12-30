// Google / Apple login: POST /contas/login. A school teacher (servidores) enters as a teacher; anyone else gets
// an account in flying.contas. POST /contas/:id/excluir deletes it. Requires sql/13_contas.sql, GOOGLE_CLIENT_ID (web client) and APPLE_CLIENT_ID (bundle id).
const crypto = require("crypto");
const { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT, errors } = require("jose");
const { ipLimiter, SERVIDOR_SQL } = require("./professores");

const PROVIDERS = {
  google: {
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    jwks: () => process.env.GOOGLE_JWKS_URL || "https://www.googleapis.com/oauth2/v3/certs",
    audience: () => process.env.GOOGLE_CLIENT_ID
  },
  apple: {
    issuer: "https://appleid.apple.com",
    jwks: () => process.env.APPLE_JWKS_URL || "https://appleid.apple.com/auth/keys",
    audience: () => process.env.APPLE_CLIENT_ID
  }
};

const isTrue = (value) => value === true || value === "true";
const text = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);

// The email proves who owns a servidores row only when the provider is the authority for it:
// Google for Gmail and Workspace addresses, Apple when it is verified and not a relay address.
function trustedEmail(provedor, claims) {
  const email = text(claims.email, 254)?.toLowerCase();
  if (!email || !isTrue(claims.email_verified)) return null;
  if (provedor === "google") return email.endsWith("@gmail.com") || claims.hd ? email : null;
  return isTrue(claims.is_private_email) || email.endsWith("@privaterelay.appleid.com") ? null : email;
}

// Apple requires apps to cancel the "Sign in with Apple" authorization when the account is deleted. The code comes from
// the login the player just did to confirm, so no Apple token is ever stored here.
async function revokeApple(codigo) {
  const { APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY, APPLE_CLIENT_ID } = process.env;
  if (!APPLE_TEAM_ID || !APPLE_KEY_ID || !APPLE_PRIVATE_KEY) throw new Error("the Apple key is not configured");

  const secret = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: APPLE_KEY_ID })
    .setIssuer(APPLE_TEAM_ID).setSubject(APPLE_CLIENT_ID).setAudience("https://appleid.apple.com")
    .setIssuedAt().setExpirationTime("5m")
    .sign(await importPKCS8(APPLE_PRIVATE_KEY.replace(/\\n/g, "\n").trim(), "ES256"));

  const post = async (path, fields) => {
    const response = await fetch(`${process.env.APPLE_AUTH_URL || "https://appleid.apple.com/auth"}/${path}`, {
      method: "POST",
      body: new URLSearchParams({ client_id: APPLE_CLIENT_ID, client_secret: secret, ...fields }),
      // Two requests must fit in the 20 seconds the game waits.
      signal: AbortSignal.timeout(7000)
    });
    const body = await response.text();
    // Only Apple's error code goes to the log, never a token.
    if (!response.ok) throw new Error(`${path} answered ${response.status} ${/"error"\s*:\s*"(\w+)"/.exec(body)?.[1] ?? ""}`);
    return body;
  };
  const token = JSON.parse(await post("token", { grant_type: "authorization_code", code: codigo })).refresh_token;
  if (!token) throw new Error("token answered without a refresh token");
  await post("revoke", { token, token_type_hint: "refresh_token" });
}

const CONTA_SQL = `
  SELECT c.id, c.nome,
         EXISTS (SELECT 1 FROM tickets t WHERE t.nome = TRIM(c.ticket) AND t.validade::date >= CURRENT_DATE) AS assinante,
         c.ticket
    FROM contas c`;

function registerContas(app, query) {
  const keySets = new Map();
  const keysOf = (provedor) => {
    if (!keySets.has(provedor)) keySets.set(provedor, createRemoteJWKSet(new URL(PROVIDERS[provedor].jwks())));
    return keySets.get(provedor);
  };

  // Claims of the provider's token sent in the body, or null when the request was already answered with an error.
  async function verifiedClaims(req, res) {
    const refuse = (status, message) => {
      res.status(status).json({ message });
      return null;
    };
    const { provedor, token, nonce } = req.body || {};
    const provider = Object.hasOwn(PROVIDERS, provedor ?? "") ? PROVIDERS[provedor] : null;
    if (!provider || typeof token !== "string" || typeof nonce !== "string" || nonce.length < 16) {
      return refuse(400, "provedor, token and nonce are required");
    }
    if (!provider.audience()) return refuse(503, "login is not configured");

    let claims;
    try {
      ({ payload: claims } = await jwtVerify(token, keysOf(provedor), {
        issuer: provider.issuer,
        audience: provider.audience(),
        algorithms: ["RS256"],
        maxTokenAge: "15m",
        clockTolerance: 60
      }));
    } catch (error) {
      // Could not get the provider's keys: not the player's fault.
      if (!(error instanceof errors.JOSEError) || ["ERR_JWKS_TIMEOUT", "ERR_JOSE_GENERIC"].includes(error.code)) {
        console.error(`POST ${req.path}: could not read the provider keys:`, error.message);
        return refuse(503, "provider unavailable");
      }
      return refuse(401, "invalid token");
    }

    // The game sends the provider the SHA-256 of the nonce, so a token alone cannot be replayed here.
    const sentNonce = crypto.createHash("sha256").update(nonce).digest("hex");
    if (!claims.sub || claims.nonce !== sentNonce) return refuse(401, "invalid token");
    return claims;
  }

  app.post("/contas/login", ipLimiter(), async (req, res) => {
    try {
      const claims = await verifiedClaims(req, res);
      if (!claims) return undefined;
      const { provedor, nome, aceite, escola } = req.body;

      // With an expired school ticket the teacher still gets an own account, to play free or subscribe.
      // Outside Brazil the game sends "escola" false: teachers enter only in Brazil, elsewhere everyone has a common account.
      const email = escola === false ? null : trustedEmail(provedor, claims);
      const servidor =
        email && (await query(`${SERVIDOR_SQL} WHERE LOWER(TRIM(s.email)) = ? ORDER BY s.id LIMIT 1`, [email])).rows[0];
      if (servidor && !servidor.expirado) {
        return res.json({
          tipo: "professor",
          id: Number(servidor.id),
          nome: servidor.nome,
          avatar: servidor.avatar,
          ticket: servidor.ticket,
          assinante: false
        });
      }

      // Apple gives the name to the app, only on the first login: a later login must not erase it.
      const values = [text(claims.email, 254), text(claims.name, 200) ?? text(nome, 200), provedor, claims.sub];
      let saved = await query(
        `UPDATE contas SET email = COALESCE(?, email), nome = COALESCE(?, nome), ultimo_acesso = now()
          WHERE provedor = ? AND sub = ? RETURNING id`,
        values
      );
      if (saved.rowCount === 0) {
        // Not accepted the policies yet: store nothing about this person. The game asks and sends the login again.
        // Installed versions that do not send "aceite" ask only after the login, so they still get the account now.
        if (aceite === false) {
          return res.json({ tipo: "nova", id: 0, nome: values[1], avatar: null, ticket: null, assinante: false });
        }
        saved = await query(
          `INSERT INTO contas (email, nome, provedor, sub) VALUES (?, ?, ?, ?)
           ON CONFLICT (provedor, sub) DO UPDATE SET ultimo_acesso = now() RETURNING id`,
          values
        );
      }
      const conta = (await query(`${CONTA_SQL} WHERE c.id = ?`, [saved.rows[0].id])).rows[0];
      return res.json({
        tipo: "conta",
        id: Number(conta.id),
        nome: conta.nome,
        avatar: null,
        ticket: conta.ticket,
        assinante: conta.assinante
      });
    } catch (error) {
      console.error("POST /contas/login:", error.message);
      return res.status(500).json({ message: "internal error" });
    }
  });

  // Asked by the game when it opens with an account already logged in.
  app.get("/contas/:id/acesso", async (req, res) => {
    try {
      if (!/^\d{1,18}$/.test(req.params.id)) return res.status(400).json({ message: "invalid id" });
      const conta = (await query(`${CONTA_SQL} WHERE c.id = ?`, [req.params.id])).rows[0];
      if (!conta) return res.status(404).json({ message: "account not found" });
      return res.json({ assinante: conta.assinante });
    } catch (error) {
      console.error("GET /contas/:id/acesso:", error.message);
      return res.status(500).json({ message: "internal error" });
    }
  });

  // The id is not a secret: only a new login at the provider proves whose account it is.
  app.post("/contas/:id/excluir", ipLimiter(), async (req, res) => {
    try {
      const { id } = req.params;
      if (!/^\d{1,18}$/.test(id)) return res.status(400).json({ message: "invalid id" });
      const claims = await verifiedClaims(req, res);
      if (!claims) return undefined;

      const deleted = await query("DELETE FROM contas WHERE id = ? AND provedor = ? AND sub = ? RETURNING id", [
        id,
        req.body.provedor,
        claims.sub
      ]);
      if (deleted.rowCount === 0 && (await query("SELECT 1 FROM contas WHERE id = ?", [id])).rowCount > 0) {
        return res.status(403).json({ message: "not the owner of this account" });
      }

      // The account is already deleted: a failure here must not tell the player otherwise. They can still remove the
      // game in the settings of their Apple ID. Older versions of the game do not send the code.
      if (req.body.provedor === "apple") {
        try {
          const codigo = text(req.body.codigo, 2000);
          if (!codigo) throw new Error("the game sent no code");
          await revokeApple(codigo);
        } catch (error) {
          console.error("POST /contas/:id/excluir: Apple authorization not revoked:", error.message);
        }
      }
      // 404 also when the answer of a first try was lost.
      return deleted.rowCount > 0 ? res.status(204).end() : res.status(404).json({ message: "account not found" });
    } catch (error) {
      console.error("POST /contas/:id/excluir:", error.message);
      return res.status(500).json({ message: "internal error" });
    }
  });
}

module.exports = { registerContas };
