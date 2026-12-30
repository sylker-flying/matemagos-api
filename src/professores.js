// Teacher login by email: POST /professores/codigo sends a 6-digit code, POST /professores/login checks it.
// Requires sql/12_codigos_acesso_servidores.sql, RESEND_API_KEY and EMAIL_FROM.
const crypto = require("crypto");

const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
// Slightly under the minute the game counts, so its timer never ends before ours.
const RESEND_SECONDS = 55;
const MAX_CODES_PER_HOUR = 5;
// Per IP and route. High because a whole school can share one address.
const IP_WINDOW_MS = 15 * 60 * 1000;
const MAX_REQUESTS_PER_IP = 60;

const hashCode = (servidorId, codigo) =>
  crypto.createHash("sha256").update(`${servidorId}:${codigo}`).digest("hex");

const normalizeEmail = (value) => {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null;
};

// Railway's proxy sends the client address in X-Real-IP.
const clientIp = (req) => req.get("x-real-ip") || req.ip;

// One entry per IP, dropped after IP_WINDOW_MS. In memory: enough for one instance, and a restart only resets it.
function ipEntries(create) {
  const entries = new Map();
  const get = (req) => {
    const entry = entries.get(clientIp(req));
    return entry && entry.until > Date.now() ? entry.value : null;
  };
  const getOrCreate = (req) => {
    const current = get(req);
    if (current) return current;
    const now = Date.now();
    for (const [key, entry] of entries) if (entry.until <= now) entries.delete(key);
    const value = create();
    entries.set(clientIp(req), { value, until: now + IP_WINDOW_MS });
    return value;
  };
  return { get, getOrCreate };
}

function ipLimiter() {
  const hits = ipEntries(() => ({ count: 0 }));
  return (req, res, next) => {
    const entry = hits.getOrCreate(req);
    entry.count += 1;
    if (entry.count > MAX_REQUESTS_PER_IP) {
      return res.status(429).json({ message: "too many requests" });
    }
    return next();
  };
}

async function sendCode(email, codigo) {
  const response = await fetch(process.env.RESEND_API_URL || "https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: [email],
      subject: "Seu código de acesso ao Matemagos",
      text:
        `Seu código de acesso ao Matemagos é ${codigo}.\n\n` +
        `Ele vale por ${CODE_MINUTES} minutos. Se você não pediu este código, ignore este email.`,
      html:
        `<div style="font-family:Arial,sans-serif;color:#222">` +
        `<p>Seu código de acesso ao Matemagos é:</p>` +
        `<p style="font-size:32px;font-weight:bold;letter-spacing:6px">${codigo}</p>` +
        `<p>Ele vale por ${CODE_MINUTES} minutos. Se você não pediu este código, ignore este email.</p></div>`
    }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    throw new Error(`email provider answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
}

// Same rule as students: only a ticket past its validade blocks the access.
const SERVIDOR_SQL = `
  SELECT s.id, s.nome, s.avatar, s.ticket,
         EXISTS (SELECT 1 FROM tickets t WHERE t.nome = TRIM(s.ticket) AND t.validade::date < CURRENT_DATE) AS expirado
    FROM servidores s`;

function registerProfessores(app, query) {
  const findServidor = async (email) =>
    (await query(`${SERVIDOR_SQL} WHERE LOWER(TRIM(s.email)) = ? ORDER BY s.id LIMIT 1`, [email])).rows[0] || null;
  const ticketExpired = (res) => res.status(403).json({ message: "expired ticket" });

  // Details go to the log only.
  const fail = (res, route, error) => {
    console.error(`${route}:`, error.message);
    return res.status(500).json({ message: "internal error" });
  };

  app.post("/professores/codigo", ipLimiter(), async (req, res) => {
    try {
      const email = normalizeEmail(req.body?.email);
      if (!email) return res.status(400).json({ message: "valid email is required" });
      if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
        return res.status(503).json({ message: "email is not configured" });
      }

      const servidor = await findServidor(email);
      if (!servidor) return res.status(404).json({ message: "email not registered" });
      if (servidor.expirado) return ticketExpired(res);

      const codigo = String(crypto.randomInt(1000000)).padStart(6, "0");
      const hash = hashCode(servidor.id, codigo);

      // One statement, so simultaneous requests cannot both pass the limits. No row: limit reached.
      const saved = await query(
        `INSERT INTO codigos_acesso_servidores AS c (servidor_id, codigo_hash, expira_em)
         VALUES (?, ?, now() + make_interval(mins => ${CODE_MINUTES}))
         ON CONFLICT (servidor_id) DO UPDATE SET
           codigo_hash = EXCLUDED.codigo_hash,
           expira_em = EXCLUDED.expira_em,
           tentativas = 0,
           enviado_em = now(),
           janela_inicio = CASE WHEN c.janela_inicio <= now() - interval '1 hour' THEN now() ELSE c.janela_inicio END,
           envios = CASE WHEN c.janela_inicio <= now() - interval '1 hour' THEN 1 ELSE c.envios + 1 END
         WHERE c.enviado_em <= now() - make_interval(secs => ${RESEND_SECONDS})
           AND (c.envios < ${MAX_CODES_PER_HOUR} OR c.janela_inicio <= now() - interval '1 hour')
         RETURNING servidor_id`,
        [servidor.id, hash]
      );
      if (saved.rowCount === 0) return res.status(429).json({ message: "wait before asking for another code" });

      try {
        await sendCode(email, codigo);
      } catch (error) {
        console.error("POST /professores/codigo: could not send the email:", error.message);
        // Nothing arrived: let the teacher try again without waiting.
        await query(
          `UPDATE codigos_acesso_servidores
              SET expira_em = now(), enviado_em = now() - interval '1 hour', envios = envios - 1
            WHERE servidor_id = ? AND codigo_hash = ?`,
          [servidor.id, hash]
        );
        return res.status(502).json({ message: "could not send the email" });
      }

      return res.status(204).end();
    } catch (error) {
      return fail(res, "POST /professores/codigo", error);
    }
  });

  app.post("/professores/login", ipLimiter(), async (req, res) => {
    try {
      const email = normalizeEmail(req.body?.email);
      const codigo = String(req.body?.codigo ?? "").trim();
      if (!email || !/^\d{6}$/.test(codigo)) {
        return res.status(400).json({ message: "email and a 6-digit codigo are required" });
      }

      const wrong = () => res.status(401).json({ message: "invalid code" });
      const servidor = await findServidor(email);
      if (!servidor) return wrong();

      // Counts the attempt before comparing, so parallel guesses cannot exceed the limit.
      const attempt = await query(
        `UPDATE codigos_acesso_servidores SET tentativas = tentativas + 1
          WHERE servidor_id = ? AND tentativas < ${MAX_ATTEMPTS}
          RETURNING codigo_hash, expira_em <= now() AS expirado`,
        [servidor.id]
      );
      if (attempt.rowCount === 0) {
        const existing = await query("SELECT 1 FROM codigos_acesso_servidores WHERE servidor_id = ?", [servidor.id]);
        return existing.rowCount > 0 ? res.status(429).json({ message: "too many attempts" }) : wrong();
      }

      if (attempt.rows[0].expirado) return res.status(410).json({ message: "expired code" });

      const hash = hashCode(servidor.id, codigo);
      if (attempt.rows[0].codigo_hash !== hash) return wrong();

      // Single use: only the request that deletes the code logs in.
      const used = await query(
        "DELETE FROM codigos_acesso_servidores WHERE servidor_id = ? AND codigo_hash = ? RETURNING servidor_id",
        [servidor.id, hash]
      );
      if (used.rowCount === 0) return wrong();
      if (servidor.expirado) return ticketExpired(res);

      return res.json({
        id: Number(servidor.id),
        nome: servidor.nome,
        avatar: servidor.avatar,
        ticket: servidor.ticket
      });
    } catch (error) {
      return fail(res, "POST /professores/login", error);
    }
  });

  // Asked by the game when it opens with a teacher already logged in.
  app.get("/professores/:id/acesso", async (req, res) => {
    try {
      if (!/^\d{1,18}$/.test(req.params.id)) return res.status(400).json({ message: "invalid id" });
      const servidor = (await query(`${SERVIDOR_SQL} WHERE s.id = ?`, [req.params.id])).rows[0];
      if (!servidor) return res.status(404).json({ message: "servidor not found" });
      return res.json({ acesso: servidor.expirado ? "expirado" : "valido" });
    } catch (error) {
      return fail(res, "GET /professores/:id/acesso", error);
    }
  });
}

module.exports = { registerProfessores, ipLimiter, ipEntries, SERVIDOR_SQL };
