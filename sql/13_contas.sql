-- Contas de quem joga por conta própria (entrada com Google ou Apple), separadas de alunos e servidores.
-- sub é o identificador fixo da pessoa no provedor; o email pode mudar ou ser um endereço oculto da Apple.
-- ticket: preenchido pela assinatura (cada assinante com o seu). Vazio = conta grátis.
-- Pode ser executada por flying_app. Seguro repetir.
CREATE TABLE IF NOT EXISTS flying.contas (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provedor varchar(10) NOT NULL CONSTRAINT contas_provedor_valido CHECK (provedor IN ('google', 'apple')),
  sub varchar(255) NOT NULL,
  email varchar(254),
  nome varchar(200),
  ticket varchar(200),
  criado_em timestamptz NOT NULL DEFAULT now(),
  ultimo_acesso timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT contas_provedor_sub_key UNIQUE (provedor, sub)
);
