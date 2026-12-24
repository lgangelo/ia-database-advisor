import { z } from 'zod';
import {
  type AgentOs,
  agentErrorSchema,
  agentOsSchema,
  type DatabaseEngine,
} from '../agent/common';
import { agentStatusSchema, databaseInstanceSchema } from './agents';

/**
 * Onboarding (E08-01, E08-02, E08-04, E08-05). O estado é sempre derivado do que existe
 * (agentes, bancos, heartbeat e primeira coleta válida gravada pela ingestão); nada é marcado à
 * mão. "Agente registrado" não conclui: só a primeira coleta válida (db_up = 1 gravado) conclui.
 */

// ---------------------------------------------------------------------------------------------
// Versões suportadas (D-17) e instruções de permissão por engine/versão (E08-02)
// ---------------------------------------------------------------------------------------------

export interface EngineVersion {
  /** Valor passado ao `advisor-agent db grants -version`. */
  readonly version: string;
  readonly label: string;
  /**
   * Comandos de permissão do script `agent/scripts/grants/<engine>/<engine>-<versão>.sql`,
   * como estão no arquivo (com as variáveis do sqlcmd/psql). Um teste confere com os scripts.
   */
  readonly grants: readonly string[];
}

export interface SupportedEngine {
  readonly engine: DatabaseEngine;
  readonly label: string;
  /** false = versão suportada pela política (D-17), mas o coletor do agente ainda não existe. */
  readonly collectorAvailable: boolean;
  readonly versions: readonly EngineVersion[];
  /** Versão sugerida quando o usuário ainda não escolheu (a mesma do padrão do agente). */
  readonly defaultVersion: string;
}

const SQLSERVER_GRANTS_STATE = [
  'GRANT VIEW SERVER STATE TO [$(ADVISOR_LOGIN)];',
  'GRANT CONNECT ANY DATABASE TO [$(ADVISOR_LOGIN)];',
  'GRANT VIEW ANY DATABASE TO [$(ADVISOR_LOGIN)];',
] as const;
const SQLSERVER_GRANTS_PERFORMANCE = [
  'GRANT VIEW SERVER PERFORMANCE STATE TO [$(ADVISOR_LOGIN)];',
  'GRANT CONNECT ANY DATABASE TO [$(ADVISOR_LOGIN)];',
  'GRANT VIEW ANY DATABASE TO [$(ADVISOR_LOGIN)];',
] as const;
const POSTGRESQL_GRANTS = [
  'GRANT pg_monitor TO :"ADVISOR_LOGIN";',
  'GRANT CONNECT ON DATABASE :"ADVISOR_DATABASE" TO :"ADVISOR_LOGIN";',
  'ALTER ROLE :"ADVISOR_LOGIN" SET default_transaction_read_only = on;',
  'ALTER ROLE :"ADVISOR_LOGIN" SET statement_timeout = \'15s\';',
  'ALTER ROLE :"ADVISOR_LOGIN" SET lock_timeout = \'1s\';',
] as const;

/** D-17 (2026-12-21): só versões com suporte vigente do fornecedor. */
export const SUPPORTED_ENGINES: readonly SupportedEngine[] = [
  {
    engine: 'sqlserver',
    label: 'SQL Server',
    collectorAvailable: true,
    defaultVersion: '2022',
    versions: [
      { version: '2017', label: 'SQL Server 2017 (14.x)', grants: SQLSERVER_GRANTS_STATE },
      { version: '2019', label: 'SQL Server 2019 (15.x)', grants: SQLSERVER_GRANTS_STATE },
      { version: '2022', label: 'SQL Server 2022 (16.x)', grants: SQLSERVER_GRANTS_PERFORMANCE },
      { version: '2025', label: 'SQL Server 2025 (17.x)', grants: SQLSERVER_GRANTS_PERFORMANCE },
    ],
  },
  {
    engine: 'postgresql',
    label: 'PostgreSQL',
    collectorAvailable: true,
    defaultVersion: '17',
    versions: ['15', '16', '17', '18', '19'].map((v) => ({
      version: v,
      label: `PostgreSQL ${v}`,
      grants: POSTGRESQL_GRANTS,
    })),
  },
  {
    engine: 'oracle',
    label: 'Oracle',
    collectorAvailable: false,
    defaultVersion: '19c',
    versions: [
      { version: '19c', label: 'Oracle 19c', grants: [] },
      { version: '21c', label: 'Oracle 21c', grants: [] },
      { version: '26ai', label: 'Oracle 26ai', grants: [] },
    ],
  },
];

export function supportedEngine(engine: DatabaseEngine): SupportedEngine {
  return SUPPORTED_ENGINES.find((e) => e.engine === engine)!;
}

export const MONITOR_LOGIN = 'advisor_monitor';

export interface GrantInstructions {
  readonly engine: DatabaseEngine;
  readonly version: EngineVersion;
  readonly os: AgentOs;
  /** GRANTs da versão com o login de monitoramento no lugar da variável. */
  readonly grants: readonly string[];
  /** 1) gera o script da versão com o próprio agente (embutido no binário assinado). */
  readonly scriptCommand: string;
  /** 2) roda o script como administrador do banco. */
  readonly runCommand: string;
  /** 3) cadastra o banco no agente (testa conexão, permissões e uma coleta real). */
  readonly addCommand: string;
  /** 4) reinicia o serviço para o agente começar a coletar o banco novo. */
  readonly restartCommand: string;
}

/**
 * Onde o instalador grava o agente (agent/installer): fora do PATH. No Linux, como root
 * (/etc/advisor-agent é do serviço); no Windows, PowerShell como administrador.
 */
export const AGENT_BINARY: Record<AgentOs, string> = {
  linux: 'sudo /opt/advisor-agent/bin/advisor-agent',
  windows: '& "$env:ProgramFiles\\AdvisorAgent\\advisor-agent.exe"',
};
export const AGENT_RESTART: Record<AgentOs, string> = {
  linux: 'sudo systemctl restart advisor-agent',
  windows: 'Restart-Service AdvisorAgent',
};

/** Aspas para o shell (POSIX e PowerShell aceitam aspas duplas sem `"`, `$` ou crase). */
function quoteName(name: string): string {
  return `"${name.replace(/["$`\\]/g, '')}"`;
}

/**
 * Instruções da versão escolhida (E08-02), para o sistema do servidor do agente. null para engine
 * sem coletor na tela ou versão fora da D-17: a tela diz isso em vez de mostrar comando que não
 * funcionaria. O `-instance-ref <uuid>` é o único UUID do `db add` (scripts/vm/agent.sh o procura).
 */
export function grantInstructions(
  engine: DatabaseEngine,
  version: string,
  instance: { id: string; name: string },
  os: AgentOs = 'linux',
): GrantInstructions | null {
  const e = supportedEngine(engine);
  const v = e.versions.find((x) => x.version === version);
  if (!e.collectorAvailable || !v) return null;
  const grants = v.grants.map((g) =>
    g
      .replaceAll('$(ADVISOR_LOGIN)', MONITOR_LOGIN)
      .replaceAll(':"ADVISOR_LOGIN"', MONITOR_LOGIN)
      .replaceAll(':"ADVISOR_DATABASE"', 'postgres'),
  );
  const bin = AGENT_BINARY[os];
  const name = quoteName(instance.name);
  const common = { engine, version: v, os, grants, restartCommand: AGENT_RESTART[os] };
  if (engine === 'sqlserver') {
    return {
      ...common,
      scriptCommand: `${bin} db grants -engine sqlserver -version ${v.version} > advisor-grants.sql`,
      runCommand: `sqlcmd -S <servidor> -E -b -i advisor-grants.sql -v ADVISOR_LOGIN="${MONITOR_LOGIN}" ADVISOR_PASSWORD="<senha forte>"`,
      addCommand: `${bin} db add -instance-ref ${instance.id} -name ${name} -host <servidor> -user ${MONITOR_LOGIN}`,
    };
  }
  return {
    ...common,
    scriptCommand: `${bin} db grants -engine postgresql -version ${v.version} > advisor-grants.sql`,
    runCommand: `psql -v ON_ERROR_STOP=1 -v ADVISOR_LOGIN=${MONITOR_LOGIN} -v ADVISOR_PASSWORD='<senha forte>' -v ADVISOR_DATABASE=postgres -f advisor-grants.sql`,
    addCommand: `${bin} db add -engine postgresql -instance-ref ${instance.id} -name ${name} -host <servidor> -database postgres -user ${MONITOR_LOGIN}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Estado derivado (E08-01, E08-05) e status ao vivo (E08-04)
// ---------------------------------------------------------------------------------------------

export const ONBOARDING_STEPS = [
  'organization',
  'server_registered',
  'agent_installed',
  'agent_online',
  'instance_added',
  'first_collection',
] as const;
export const onboardingStepKeySchema = z.enum(ONBOARDING_STEPS);
export type OnboardingStepKey = z.infer<typeof onboardingStepKeySchema>;

export const onboardingStepSchema = z.object({
  key: onboardingStepKeySchema,
  done: z.boolean(),
  /** Quando o passo foi cumprido (ISO), se o dado existe. */
  at: z.string().nullable(),
});
export type OnboardingStep = z.infer<typeof onboardingStepSchema>;

export const collectorIssueSchema = z.object({
  collector: z.string(),
  code: z.string(),
  message: z.string(),
});
export type CollectorIssue = z.infer<typeof collectorIssueSchema>;

export const connectionStateSchema = z.enum(['ok', 'failed', 'unknown']);
export type ConnectionState = z.infer<typeof connectionStateSchema>;

export const instanceLiveStatusSchema = z.object({
  instance: databaseInstanceSchema,
  agentName: z.string(),
  agentStatus: agentStatusSchema,
  /** Primeira e última coleta válida (db_up = 1 gravado); null enquanto não houve. */
  firstCollectionAt: z.string().nullable(),
  lastCollectionAt: z.string().nullable(),
  /**
   * Conexão, pelo último heartbeat: failed = algum coletor do banco com AUTH_FAILED,
   * CONNECTION_FAILED ou TIMEOUT; ok = algum coletor com sucesso; unknown = sem relato ainda.
   */
  connection: z.object({ state: connectionStateSchema, error: agentErrorSchema.nullable() }),
  /** PERMISSION_DENIED: falta GRANT; o cliente corrige rodando o script da versão. */
  permissionErrors: z.array(collectorIssueSchema),
  /** PERMISSION_NOT_GRANTED e outros desligados com motivo: cobertura parcial, por decisão. */
  partialCoverage: z.array(collectorIssueSchema),
  collectors: z.object({
    ok: z.number().int(),
    error: z.number().int(),
    disabled: z.number().int(),
    starting: z.number().int(),
  }),
});
export type InstanceLiveStatus = z.infer<typeof instanceLiveStatusSchema>;

export const onboardingResponseSchema = z.object({
  /** true só com a primeira coleta válida de algum banco. */
  completed: z.boolean(),
  completedAt: z.string().nullable(),
  /** Primeiro passo não cumprido: é onde o fluxo retoma (E08-05). null quando concluído. */
  current: onboardingStepKeySchema.nullable(),
  steps: z.array(onboardingStepSchema),
  agents: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      os: agentOsSchema,
      status: agentStatusSchema,
      lastHeartbeatAt: z.string().nullable(),
      enrolledAt: z.string().nullable(),
    }),
  ),
  instances: z.array(instanceLiveStatusSchema),
});
export type OnboardingResponse = z.infer<typeof onboardingResponseSchema>;
