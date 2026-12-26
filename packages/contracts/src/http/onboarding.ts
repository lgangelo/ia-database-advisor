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
   * Oracle: o script é um bloco PL/SQL; aqui ficam os comandos que ele executa num CDB.
   */
  readonly grants: readonly string[];
  /** Versão no nome do arquivo do script, quando difere (Oracle 26ai usa oracle-23.sql). */
  readonly scriptVersion?: string;
}

export interface SupportedEngine {
  readonly engine: DatabaseEngine;
  readonly label: string;
  /** false = versão suportada pela política (D-17), mas o coletor do agente ainda não existe. */
  readonly collectorAvailable: boolean;
  /** true = coletor em prévia: ainda não passou na VM de testes com o banco real. */
  readonly preview: boolean;
  /** Avisos que a tela mostra junto dos passos (limites honestos do coletor). */
  readonly notices: readonly string[];
  readonly versions: readonly EngineVersion[];
  /** Versão sugerida quando o usuário ainda não escolheu (a mesma do padrão do agente). */
  readonly defaultVersion: string;
}

/** Histórico de backup (DB-013): usuário no msdb com leitura de uma tabela só. */
const SQLSERVER_GRANTS_BACKUP = [
  'USE msdb;',
  'CREATE USER [$(ADVISOR_LOGIN)] FOR LOGIN [$(ADVISOR_LOGIN)];',
  'GRANT SELECT ON dbo.backupset TO [$(ADVISOR_LOGIN)];',
] as const;
const SQLSERVER_GRANTS_STATE = [
  'GRANT VIEW SERVER STATE TO [$(ADVISOR_LOGIN)];',
  'GRANT CONNECT ANY DATABASE TO [$(ADVISOR_LOGIN)];',
  'GRANT VIEW ANY DATABASE TO [$(ADVISOR_LOGIN)];',
  ...SQLSERVER_GRANTS_BACKUP,
] as const;
const SQLSERVER_GRANTS_PERFORMANCE = [
  'GRANT VIEW SERVER PERFORMANCE STATE TO [$(ADVISOR_LOGIN)];',
  'GRANT CONNECT ANY DATABASE TO [$(ADVISOR_LOGIN)];',
  'GRANT VIEW ANY DATABASE TO [$(ADVISOR_LOGIN)];',
  ...SQLSERVER_GRANTS_BACKUP,
] as const;
const POSTGRESQL_GRANTS = [
  'GRANT pg_monitor TO :"ADVISOR_LOGIN";',
  'GRANT CONNECT ON DATABASE :"ADVISOR_DATABASE" TO :"ADVISOR_LOGIN";',
  'ALTER ROLE :"ADVISOR_LOGIN" SET default_transaction_read_only = on;',
  'ALTER ROLE :"ADVISOR_LOGIN" SET statement_timeout = \'15s\';',
  'ALTER ROLE :"ADVISOR_LOGIN" SET lock_timeout = \'1s\';',
] as const;

/** Views que o script Oracle libera (agent/scripts/grants/oracle; um teste confere com os três). */
export const ORACLE_VIEWS = [
  'V_$INSTANCE',
  'V_$DATABASE',
  'V_$PARAMETER',
  'V_$CONTAINERS',
  'V_$SESSION',
  'V_$LOCK',
  'V_$SYSTEM_EVENT',
  'V_$SYSSTAT',
  'V_$CON_SYSSTAT',
  'V_$OSSTAT',
  'V_$SQLSTATS',
  'V_$DATAFILE',
  'V_$TEMPFILE',
  'CDB_TABLESPACE_USAGE_METRICS',
  'CDB_TABLESPACES',
  // Opcionais (T-171): sem elas, só backup, banco de reserva e rotinas ficam sem verificação.
  'V_$RMAN_BACKUP_JOB_DETAILS',
  'V_$BACKUP_SET_DETAILS',
  'V_$ARCHIVE_DEST',
  'V_$ARCHIVE_DEST_STATUS',
  'V_$ARCHIVED_LOG',
  'V_$DATAGUARD_STATS',
  'V_$DATAFILE_HEADER',
  'CDB_SCHEDULER_JOBS',
  'CDB_SCHEDULER_JOB_RUN_DETAILS',
] as const;
/** Usuário comum de CDB (C##); num banco não-CDB (19c/21c) também serve. */
export const ORACLE_MONITOR_LOGIN = 'C##ADVISOR_MONITOR';
const ORACLE_GRANTS = [
  'GRANT CREATE SESSION TO &&ADVISOR_LOGIN CONTAINER=ALL;',
  ...ORACLE_VIEWS.map((v) => `GRANT SELECT ON SYS.${v} TO &&ADVISOR_LOGIN CONTAINER=ALL;`),
  'ALTER USER &&ADVISOR_LOGIN SET CONTAINER_DATA = ALL CONTAINER = CURRENT;',
];
export const ORACLE_PORT = 1521;

/** D-17 (2026-12-21): só versões com suporte vigente do fornecedor. */
export const SUPPORTED_ENGINES: readonly SupportedEngine[] = [
  {
    engine: 'sqlserver',
    label: 'SQL Server',
    collectorAvailable: true,
    preview: false,
    notices: [],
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
    preview: false,
    notices: [],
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
    collectorAvailable: true,
    preview: true,
    notices: [
      'Prévia: a coleta foi testada num Oracle 26ai Free de verdade. Na 19c e na 21c, só com respostas gravadas. Confira a primeira coleta com atenção.',
      'Só instância única: RAC é recusado pelo agente até a política de suporte a RAC (P-12).',
      'Nenhum recurso dos Diagnostics Pack e Tuning Pack (AWR, ASH, SQL Monitor) é usado: só views V$ e CDB_ gratuitas. O histórico de sessões é amostragem do próprio agente.',
      'Qual serviço usar: o do CDB$ROOT (ex.: ORCLCDB; no Oracle Free, FREE) faz o agente coletar o root e todas as PDBs abertas, uma série por contêiner; o de uma PDB (ex.: FREEPDB1) limita a coleta a ela. Nos dois casos o script roda no CDB$ROOT e o usuário é o comum C##ADVISOR_MONITOR. Banco não-CDB (19c e 21c): o serviço do banco, e qualquer nome de usuário serve.',
    ],
    defaultVersion: '19',
    // version = o -version do "db grants -engine oracle" (19, 21 ou 26).
    versions: [
      { version: '19', label: 'Oracle 19c', grants: ORACLE_GRANTS },
      { version: '21', label: 'Oracle 21c', grants: ORACLE_GRANTS },
      { version: '26', label: 'Oracle 26ai', grants: ORACLE_GRANTS, scriptVersion: '23' },
    ],
  },
];

export function supportedEngine(engine: DatabaseEngine): SupportedEngine {
  return SUPPORTED_ENGINES.find((e) => e.engine === engine)!;
}

export const MONITOR_LOGIN = 'advisor_monitor';

/**
 * Service name do Oracle para preencher o `db add -service` (o SID não é aceito). Lista permitida
 * estrita, a MESMA do agente (`ServiceNamePattern` em agent/internal/collectors/oracle/conn.go; um
 * teste compara): o valor entra num comando colado como root ou administrador, então nada de
 * espaço, aspas, `$`, crase, `;`, `|`, `&`, barra ou quebra de linha. Sem trim: o que não casa é
 * recusado com o motivo, nunca ajustado em silêncio.
 */
export const ORACLE_SERVICE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
export const oracleServiceNameSchema = z
  .string()
  .min(1, 'informe o service name')
  .max(128, 'máximo de 128 caracteres')
  .regex(
    ORACLE_SERVICE_NAME_PATTERN,
    'use só letras, números, ponto, _ ou -, começando por letra (sem espaço, aspas ou símbolos)',
  );
/** Marcador do comando enquanto o serviço não foi preenchido (a tela não oferece copiar). */
export const ORACLE_SERVICE_PLACEHOLDER = '<PREENCHA-O-SERVIÇO>';

export interface GrantInstructions {
  readonly engine: DatabaseEngine;
  readonly version: EngineVersion;
  readonly os: AgentOs;
  /** GRANTs da versão com o login de monitoramento no lugar da variável. */
  readonly grants: readonly string[];
  /** 1) gera o script da versão com o próprio agente (embutido no binário assinado). */
  readonly scriptCommand: string;
  /** Usuário de monitoramento que o script cria (advisor_monitor; Oracle: C##ADVISOR_MONITOR). */
  readonly login: string;
  /** 2) roda o script como administrador do banco. */
  readonly runCommand: string;
  /** 3) cadastra o banco no agente (testa conexão, permissões e uma coleta real). */
  readonly addCommand: string;
  /**
   * false = o comando ainda tem um marcador (Oracle sem serviço válido): a tela mostra, mas não
   * oferece copiar. `addProblem` diz por quê.
   */
  readonly addReady: boolean;
  readonly addProblem: string | null;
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
 * Primeira versão do agente com o `db setup` (T-122). A 0.1.0 publicada não o tem: a tela só o
 * oferece quando o agente do banco informou esta versão ou uma mais nova no heartbeat.
 */
export const DB_SETUP_MIN_AGENT_VERSION = '0.1.1';

/** Primeira versão com o `db setup` do SQL Server e do Oracle, no Linux e no Windows (T-156). */
export const DB_SETUP_NETWORK_MIN_AGENT_VERSION = '0.4.0';

/** Primeira versão com o `db query-text` (D-25, T-176). */
export const QUERY_TEXT_MIN_AGENT_VERSION = '0.5.0';

/**
 * Comando que liga o texto das consultas de um banco, rodado no servidor do agente (D-25). null
 * quando o agente instalado ainda não o tem. Não existe outro jeito de ligar.
 */
export function queryTextCommand(
  instanceId: string,
  os: AgentOs,
  agentVersion: string | null | undefined,
): string | null {
  if (!agentVersionAtLeast(agentVersion, QUERY_TEXT_MIN_AGENT_VERSION)) return null;
  return `${AGENT_BINARY[os]} db query-text on -instance-ref ${instanceId}`;
}

/** versão >= mínimo. Sem versão, formato desconhecido ou pré-lançamento do mínimo: false. */
export function agentVersionAtLeast(version: string | null | undefined, min: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)(-)?/.exec(v);
  const a = parse(version ?? '');
  const b = parse(min);
  if (!a || !b) return false;
  for (const i of [1, 2, 3]) {
    const d = Number(a[i]) - Number(b[i]);
    if (d !== 0) return d > 0;
  }
  return !a[4];
}

/**
 * Comando único que conecta um banco (T-122, T-156), rodado no servidor do agente. null quando o
 * agente instalado ainda não o tem. PostgreSQL: só no Linux e na mesma máquina do agente. SQL Server e
 * Oracle: também em outro servidor; o que falta (endereço, serviço, senha) o próprio comando pergunta.
 */
export function dbSetupCommand(
  engine: DatabaseEngine,
  instance: { id: string; name: string },
  os: AgentOs,
  agentVersion: string | null | undefined,
): string | null {
  if (engine === 'postgresql' && os !== 'linux') return null;
  const min =
    engine === 'postgresql' ? DB_SETUP_MIN_AGENT_VERSION : DB_SETUP_NETWORK_MIN_AGENT_VERSION;
  if (!agentVersionAtLeast(agentVersion, min)) return null;
  return `${AGENT_BINARY[os]} db setup -engine ${engine} -instance-ref ${instance.id} -name ${quoteName(instance.name)}`;
}

/**
 * Instruções da versão escolhida (E08-02), para o sistema do servidor do agente. null para engine
 * sem coletor na tela ou versão fora da D-17: a tela diz isso em vez de mostrar comando que não
 * funcionaria. O `-instance-ref <uuid>` é o único UUID do `db add` (scripts/vm/agent.sh o procura).
 * Senha nunca na linha de comando: o `db add` pede sem eco (ou lê da entrada padrão, no Oracle).
 */
export function grantInstructions(
  engine: DatabaseEngine,
  version: string,
  instance: { id: string; name: string },
  os: AgentOs = 'linux',
  opts: { service?: string } = {},
): GrantInstructions | null {
  const e = supportedEngine(engine);
  const v = e.versions.find((x) => x.version === version);
  if (!e.collectorAvailable || !v) return null;
  const login = engine === 'oracle' ? ORACLE_MONITOR_LOGIN : MONITOR_LOGIN;
  const grants = v.grants.map((g) =>
    g
      .replaceAll('$(ADVISOR_LOGIN)', login)
      .replaceAll(':"ADVISOR_LOGIN"', login)
      .replaceAll('&&ADVISOR_LOGIN', login)
      .replaceAll(':"ADVISOR_DATABASE"', 'postgres'),
  );
  const bin = AGENT_BINARY[os];
  const name = quoteName(instance.name);
  const common = {
    engine,
    version: v,
    os,
    grants,
    login,
    restartCommand: AGENT_RESTART[os],
    addReady: true,
    addProblem: null,
  };
  if (engine === 'sqlserver') {
    return {
      ...common,
      scriptCommand: `${bin} db grants -engine sqlserver -version ${v.version} -out advisor-grants.sql`,
      runCommand: `sqlcmd -S <servidor> -E -b -i advisor-grants.sql -v ADVISOR_LOGIN="${MONITOR_LOGIN}" ADVISOR_PASSWORD="<senha forte>"`,
      addCommand: `${bin} db add -engine sqlserver -instance-ref ${instance.id} -name ${name} -host <servidor> -user ${MONITOR_LOGIN}`,
    };
  }
  if (engine === 'oracle') {
    // Valor inválido nunca entra no comando: fica o marcador, e a tela explica o motivo.
    const raw = opts.service ?? '';
    const parsed = oracleServiceNameSchema.safeParse(raw);
    const service = parsed.success ? parsed.data : ORACLE_SERVICE_PLACEHOLDER;
    const addProblem = parsed.success
      ? null
      : raw === ''
        ? 'Preencha o service name acima para montar o comando.'
        : `Service name inválido: ${parsed.error.issues[0]?.message ?? 'formato não aceito'}.`;
    const add = `${bin} db add -engine oracle -instance-ref ${instance.id} -name ${name} -host <servidor> -port ${ORACLE_PORT} -service ${service} -user ${login} -password-stdin`;
    return {
      ...common,
      addReady: parsed.success,
      addProblem,
      scriptCommand: `${bin} db grants -engine oracle -version ${v.version} -out advisor-grants.sql`,
      // A senha do SYS e a do usuário novo são pedidas sem eco pelo próprio SQL*Plus.
      runCommand: `sqlplus -L "sys@//<servidor>:${ORACLE_PORT}/<serviço do CDB> as sysdba" @advisor-grants.sql ${login}`,
      // A senha é lida sem eco pelo shell e entregue pela entrada padrão (-password-stdin).
      addCommand:
        os === 'windows'
          ? `$pw = Read-Host -AsSecureString 'Senha do ${login}'; $OutputEncoding = [Text.UTF8Encoding]::new($false); [Net.NetworkCredential]::new('', $pw).Password | ${add}; Remove-Variable pw`
          : `read -rsp 'Senha do ${login}: ' ADVISOR_PW; echo; printf '%s\\n' "$ADVISOR_PW" | ${add}; unset ADVISOR_PW`,
    };
  }
  return {
    ...common,
    scriptCommand: `${bin} db grants -engine postgresql -version ${v.version} -out advisor-grants.sql`,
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
