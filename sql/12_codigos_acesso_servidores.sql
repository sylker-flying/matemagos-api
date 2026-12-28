-- Códigos de acesso enviados por email aos servidores (login de professor no jogo).
-- Uma linha por servidor: um código novo substitui o anterior, e o código usado é apagado.
-- Só o hash do código é guardado. Pode ser executada por flying_app. Seguro repetir.
CREATE TABLE IF NOT EXISTS flying.codigos_acesso_servidores (
  servidor_id bigint PRIMARY KEY REFERENCES flying.servidores (id) ON DELETE CASCADE,
  codigo_hash char(64) NOT NULL,
  expira_em timestamptz NOT NULL,
  tentativas smallint NOT NULL DEFAULT 0,
  enviado_em timestamptz NOT NULL DEFAULT now(),
  -- Envios desde janela_inicio, para limitar os pedidos por hora.
  janela_inicio timestamptz NOT NULL DEFAULT now(),
  envios smallint NOT NULL DEFAULT 1
);
