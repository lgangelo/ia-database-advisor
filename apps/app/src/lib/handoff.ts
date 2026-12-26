import type { AgentOs } from '@advisor/contracts';

/**
 * Textos para repassar a quem tem acesso ao servidor (T-154). Quem cria a conta muitas vezes não é
 * quem instala. Só afirmam o que o agente faz hoje (docs/SECURITY.md).
 */
export function installHandoff(p: {
  server: string;
  os: AgentOs;
  command: string;
  expiresAt: string;
}): string {
  const how =
    p.os === 'windows' ? 'no PowerShell, como administrador' : 'no terminal, com sudo ou como root';
  return [
    `Olá! Preciso instalar o agente do AI Database Advisor no servidor "${p.server}" (${p.os === 'windows' ? 'Windows' : 'Linux'}).`,
    '',
    'O que ele faz: lê medidas de desempenho do banco e do servidor e envia por HTTPS. Só abre conexões de saída.',
    'O que não sai do servidor: conteúdo das tabelas e a senha do banco. O texto das consultas também não sai, a menos que alguém ligue essa opção no próprio servidor; mesmo assim, vai sem os valores digitados.',
    '',
    `Rode ${how}:`,
    p.command,
    '',
    `O comando vale uma vez, até ${new Date(p.expiresAt).toLocaleString('pt-BR')}. Ele traz um código de instalação: não repasse para outras pessoas.`,
    'Quando terminar, me avise. O próximo passo é ligar o agente ao banco.',
  ].join('\n');
}

export function databaseHandoff(p: { database: string; command: string }): string {
  return [
    `Olá! O agente do AI Database Advisor já está instalado. Falta ligar ele ao banco "${p.database}".`,
    '',
    'Rode no terminal do servidor do agente:',
    p.command,
    '',
    'O comando mostra o que vai fazer e pede confirmação. Ele cria um usuário só de leitura, com senha aleatória que fica só nesse servidor, testa a coleta e reinicia o agente.',
    'Em 1 a 2 minutos o banco aparece no painel.',
  ].join('\n');
}
