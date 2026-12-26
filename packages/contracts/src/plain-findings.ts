/**
 * Texto dos achados em linguagem comum, usado pela tela e pelos avisos (e-mail, Telegram).
 * Sem dependências: o app importa só este arquivo.
 */

/** Regras que falam do servidor do agente, e não de um banco (T-148). */
export const SERVER_RULES: readonly string[] = ['DB-014', 'DB-015'];

/** O que cada regra significa para quem não é DBA. Regra sem texto aqui usa o texto do achado. */
export const PLAIN_FINDINGS: Record<string, { title: string; meaning: string }> = {
  'DB-001': {
    title: 'O banco está fora do ar',
    meaning: 'O agente não consegue conectar. Os sistemas que dependem dele podem ter parado.',
  },
  'DB-002': {
    title: 'Consultas travadas',
    meaning: 'Uma operação está segurando outras. Quem usa o sistema pode sentir telas congeladas.',
  },
  'DB-003': {
    title: 'Operações canceladas por conflito',
    meaning:
      'Operações se travaram entre si e o banco cancelou uma delas. Alguém pode ter recebido um erro.',
  },
  'DB-004': {
    title: 'Conexões quase esgotadas',
    meaning: 'Se chegar ao limite, o banco passa a recusar novos acessos.',
  },
  'DB-005': {
    title: 'O banco está crescendo rápido',
    meaning: 'Vale descobrir o que está crescendo antes que falte espaço em disco.',
  },
  'DB-006': {
    title: 'O banco está esperando demais',
    meaning: 'As consultas passam muito tempo na fila. O sistema pode parecer lento.',
  },
  'DB-007': {
    title: 'Uma consulta ficou mais lenta',
    meaning: 'Ela está demorando bem mais do que costumava.',
  },
  'DB-008': {
    title: 'Um índice pode acelerar o banco',
    meaning: 'Tabelas estão sendo lidas por inteiro ou sem um índice que ajudaria as consultas.',
  },
  'DB-009': {
    title: 'Estatísticas desatualizadas',
    meaning: 'Com informação antiga sobre as tabelas, o banco pode escolher caminhos mais lentos.',
  },
  'DB-010': {
    title: 'Parte dos dados não está chegando',
    meaning: 'Enquanto a coleta falhar, outros problemas podem passar despercebidos.',
  },
  'DB-012': {
    title: 'Espaço quase cheio',
    meaning: 'Sem espaço, o banco pode parar de gravar.',
  },
  'DB-013': {
    title: 'Backup atrasado ou ausente',
    meaning: 'Se o banco falhar agora, parte dos dados pode não ter volta.',
  },
  'DB-014': {
    title: 'O disco do servidor está enchendo',
    meaning: 'Se encher, os bancos que gravam nele podem parar. Libere ou aumente o espaço.',
  },
  'DB-015': {
    title: 'O servidor está no limite',
    meaning: 'Falta memória ou processador. Os bancos deste servidor podem ficar lentos.',
  },
  'DB-016': {
    title: 'Um banco da instância está fora do ar',
    meaning:
      'O SQL Server responde, mas este banco não. Os sistemas que usam ele podem ter parado.',
  },
  'DB-017': {
    title: 'O banco de reserva está atrasado',
    meaning: 'Se o principal falhar agora, o que mudou desde a última cópia pode se perder.',
  },
  'DB-018': {
    title: 'Uma rotina agendada falhou ou atrasou',
    meaning: 'O que ela faz (cargas, limpezas, relatórios) pode não estar pronto.',
  },
};

/** A DB-008 também avisa do contrário: índice que existe e ninguém usa (assunto próprio da regra). */
const UNUSED_INDEX = {
  title: 'Há índice que ninguém usa',
  meaning: 'Ele ocupa espaço e deixa as gravações um pouco mais lentas, sem ajudar nas consultas.',
};

/** Nada chega do agente para o banco (assunto próprio da DB-010). */
const AGENT_SILENT = {
  title: 'O agente parou de enviar dados',
  meaning: 'Este banco não está sendo acompanhado. Confira se o servidor do agente está ligado.',
};

/** Banco em RESTORING pode ser só a cópia de um espelho ou log shipping: não é falha certa. */
const RESTORING = {
  title: 'Um banco está em restauração',
  meaning: 'Pode ser normal, se ele for a cópia de reserva de outro servidor. Vale confirmar.',
};

export function plainFinding(f: {
  ruleId: string;
  title: string;
  summary: string;
  subject: string;
}): {
  title: string;
  meaning: string;
} {
  if (f.ruleId === 'DB-008' && f.subject.endsWith(':indices-sem-uso')) return UNUSED_INDEX;
  if (f.ruleId === 'DB-010' && f.subject === 'agente') return AGENT_SILENT;
  if (f.ruleId === 'DB-016' && f.summary.includes('está em RESTORING')) return RESTORING;
  return PLAIN_FINDINGS[f.ruleId] ?? { title: f.title, meaning: f.summary };
}
