// Google / Apple login: POST /contas/login. A school teacher (servidores) enters as a teacher; anyone else gets
// an account in flying.contas. Requires sql/13_contas.sql, GOOGLE_CLIENT_ID (web client) and APPLE_CLIENT_ID (bundle id).
const crypto = require("crypto");
const { createRemoteJWKSet, jwtVerify, errors } = require("jose");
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

  app.post("/contas/login", ipLimiter(), async (req, res) => {
    try {
      const { provedor, token, nonce, nome } = req.body || {};
      const provider = Object.hasOwn(PROVIDERS, provedor ?? "") ? PROVIDERS[provedor] : null;
      if (!provider || typeof token !== "string" || typeof nonce !== "string" || nonce.length < 16) {
        return res.status(400).json({ message: "provedor, token and nonce are required" });
      }
      if (!provider.audience()) return res.status(503).json({ message: "login is not configured" });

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
          console.error("POST /contas/login: could not read the provider keys:", error.message);
          return res.status(503).json({ message: "provider unavailable" });
        }
        return res.status(401).json({ message: "invalid token" });
      }

      // The game sends the provider the SHA-256 of the nonce, so a token alone cannot be replayed here.
      const sentNonce = crypto.createHash("sha256").update(nonce).digest("hex");
      if (!claims.sub || claims.nonce !== sentNonce) return res.status(401).json({ message: "invalid token" });

      // With an expired school ticket the teacher still gets an own account, to play free or subscribe.
      const email = trustedEmail(provedor, claims);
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
      const saved = await query(
        `INSERT INTO contas AS c (provedor, sub, email, nome) VALUES (?, ?, ?, ?)
         ON CONFLICT (provedor, sub) DO UPDATE SET
           email = COALESCE(EXCLUDED.email, c.email), nome = COALESCE(EXCLUDED.nome, c.nome), ultimo_acesso = now()
         RETURNING id`,
        [provedor, claims.sub, text(claims.email, 254), text(claims.name, 200) ?? text(nome, 200)]
      );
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
}

module.exports = { registerContas };
