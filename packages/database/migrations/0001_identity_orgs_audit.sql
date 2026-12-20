-- 0001 — Camada 1: identidade, organizações, memberships, convites e auditoria.
-- Referência: docs/DATABASE_MODEL.md §2. Executada pelo papel advisor_migrator dentro de uma transação.
-- Migrations publicadas são imutáveis: correções vão em uma nova migration.

-- ---------------------------------------------------------------------------
-- Contexto de tenant (lido pelas políticas RLS). A aplicação define os valores
-- por transação com set_config(..., true). Valor ausente ou vazio => NULL => nenhuma linha.
-- ---------------------------------------------------------------------------
CREATE FUNCTION advisor.current_org_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.org_id', true), '')::uuid $$;

CREATE FUNCTION advisor.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

CREATE FUNCTION advisor.current_invitation_token_hash() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.invitation_token_hash', true), '') $$;

-- ---------------------------------------------------------------------------
-- Identidade (global, sem tenant)
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.users (
  id                 uuid PRIMARY KEY,
  email              public.citext NOT NULL UNIQUE,
  name               text NOT NULL,
  password_hash      text NOT NULL,
  email_verified_at  timestamptz NULL,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'locked', 'disabled')),
  failed_login_count int  NOT NULL DEFAULT 0,
  locked_until       timestamptz NULL,
  last_login_at      timestamptz NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE advisor.sessions (
  id                 uuid PRIMARY KEY,
  user_id            uuid NOT NULL REFERENCES advisor.users (id),
  refresh_token_hash text NOT NULL UNIQUE,
  family_id          uuid NOT NULL,
  user_agent         text NULL,
  ip                 inet NULL,
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz NULL,
  revoked_reason     text NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_used_at       timestamptz NULL
);
CREATE INDEX sessions_active_by_user ON advisor.sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_by_family ON advisor.sessions (family_id);

CREATE TABLE advisor.email_verification_tokens (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES advisor.users (id),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Tenant
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.organizations (
  id          uuid PRIMARY KEY,
  name        text NOT NULL,
  slug        public.citext NOT NULL UNIQUE,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'closed')),
  created_by  uuid NOT NULL REFERENCES advisor.users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE advisor.memberships (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  user_id          uuid NOT NULL REFERENCES advisor.users (id),
  role             text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer', 'billing')),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);
CREATE INDEX memberships_by_user ON advisor.memberships (user_id) WHERE status = 'active';

CREATE TABLE advisor.invitations (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES advisor.organizations (id),
  email            public.citext NOT NULL,
  role             text NOT NULL CHECK (role IN ('admin', 'member', 'viewer', 'billing')),
  token_hash       text NOT NULL UNIQUE,
  invited_by       uuid NOT NULL REFERENCES advisor.users (id),
  expires_at       timestamptz NOT NULL,
  accepted_at      timestamptz NULL,
  revoked_at       timestamptz NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX invitations_one_pending_per_email
  ON advisor.invitations (organization_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Auditoria (append-only para a aplicação)
-- ---------------------------------------------------------------------------
CREATE TABLE advisor.audit_logs (
  id               uuid PRIMARY KEY,
  organization_id  uuid NULL REFERENCES advisor.organizations (id),
  actor_type       text NOT NULL CHECK (actor_type IN ('user', 'agent', 'system', 'provider')),
  actor_id         uuid NULL,
  action           text NOT NULL,
  target_type      text NULL,
  target_id        uuid NULL,
  request_id       text NULL,
  ip               inet NULL,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_by_org_time ON advisor.audit_logs (organization_id, occurred_at DESC);

-- ---------------------------------------------------------------------------
-- Row Level Security (segunda linha de defesa; FORCE vale inclusive para o dono)
-- ---------------------------------------------------------------------------
ALTER TABLE advisor.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.organizations FORCE ROW LEVEL SECURITY;
-- Leitura: a organização ativa ou qualquer organização da qual o usuário é membro ativo.
CREATE POLICY organizations_select ON advisor.organizations FOR SELECT
  USING (
    id = advisor.current_org_id()
    OR EXISTS (
      SELECT 1 FROM advisor.memberships m
       WHERE m.organization_id = organizations.id
         AND m.user_id = advisor.current_user_id()
         AND m.status = 'active'
    )
  );
CREATE POLICY organizations_insert ON advisor.organizations FOR INSERT
  WITH CHECK (id = advisor.current_org_id());
CREATE POLICY organizations_update ON advisor.organizations FOR UPDATE
  USING (id = advisor.current_org_id())
  WITH CHECK (id = advisor.current_org_id());

ALTER TABLE advisor.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_select ON advisor.memberships FOR SELECT
  USING (organization_id = advisor.current_org_id() OR user_id = advisor.current_user_id());
CREATE POLICY memberships_insert ON advisor.memberships FOR INSERT
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY memberships_update ON advisor.memberships FOR UPDATE
  USING (organization_id = advisor.current_org_id())
  WITH CHECK (organization_id = advisor.current_org_id());

ALTER TABLE advisor.invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.invitations FORCE ROW LEVEL SECURITY;
-- O convidado ainda não é membro: no aceite, o acesso vem de conhecer o token (o backend define o hash).
CREATE POLICY invitations_select ON advisor.invitations FOR SELECT
  USING (
    organization_id = advisor.current_org_id()
    OR token_hash = advisor.current_invitation_token_hash()
  );
CREATE POLICY invitations_insert ON advisor.invitations FOR INSERT
  WITH CHECK (organization_id = advisor.current_org_id());
CREATE POLICY invitations_update ON advisor.invitations FOR UPDATE
  USING (
    organization_id = advisor.current_org_id()
    OR token_hash = advisor.current_invitation_token_hash()
  )
  WITH CHECK (
    organization_id = advisor.current_org_id()
    OR token_hash = advisor.current_invitation_token_hash()
  );

ALTER TABLE advisor.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE advisor.audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_logs_select ON advisor.audit_logs FOR SELECT
  USING (organization_id = advisor.current_org_id());
-- Eventos globais de identidade (login etc.) têm organization_id NULL.
CREATE POLICY audit_logs_insert ON advisor.audit_logs FOR INSERT
  WITH CHECK (organization_id IS NULL OR organization_id = advisor.current_org_id());

-- ---------------------------------------------------------------------------
-- Permissões do papel da aplicação (sem DELETE; auditoria só INSERT/SELECT)
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA advisor TO advisor_app;
GRANT SELECT, INSERT, UPDATE ON
  advisor.users,
  advisor.sessions,
  advisor.email_verification_tokens,
  advisor.organizations,
  advisor.memberships,
  advisor.invitations
  TO advisor_app;
GRANT SELECT, INSERT ON advisor.audit_logs TO advisor_app;
