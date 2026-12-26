import type { InstanceDashboard, QueryTextsResponse } from '@advisor/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { QueryTextStatus } from '@/components/widgets/QueryTexts';
import { StatementsWidget } from '@/components/widgets/UsageWidgets';
import { formatSql } from '@/lib/usage';

const off: QueryTextsResponse = { enabled: false, enabledAt: null, disabledAt: null, items: [] };
const on: QueryTextsResponse = {
  enabled: true,
  enabledAt: '2026-12-26T12:00:00.000Z',
  disabledAt: null,
  items: [
    { database: 'erp', queryId: '0xA1', text: 'SELECT nome FROM t WHERE id = ?', receivedAt: '' },
    { database: 'erp', queryId: '0xA2', text: null, receivedAt: '' },
    { database: 'outro', queryId: '0xA3', text: 'SELECT saldo FROM contas', receivedAt: '' },
  ],
};
const d = {
  instance: { engine: 'sqlserver' },
  range: { stepMs: 60_000 },
  series: { sessions: [{ points: [] }] },
  statements: {
    windowMs: 3_600_000,
    items: ['0xA1', '0xA2', '0xA3'].map((queryId) => ({
      database: 'erp',
      queryId,
      share: 0.3,
      executions: 10,
      avgMs: 5,
    })),
  },
} as unknown as InstanceDashboard;
const table = (texts: QueryTextsResponse | null) =>
  renderToStaticMarkup(<StatementsWidget d={d} empty="" texts={texts} />);
const status = (
  texts: QueryTextsResponse,
  over: Partial<Parameters<typeof QueryTextStatus>[0]> = {},
) =>
  renderToStaticMarkup(
    <QueryTextStatus
      texts={texts}
      instanceId="0193f6a0-1111-7222-8333-444455556666"
      instanceName="ERP"
      agent={{ os: 'linux', agentVersion: '0.5.0' }}
      manage
      onDisable={async () => undefined}
      {...over}
    />,
  );

describe('texto das consultas na tela do banco (D-25)', () => {
  it('ligado: comando recolhido com botão de copiar, e o motivo de cada texto que falta', () => {
    const html = table(on);
    expect(html).toContain('<details><summary>Ver o comando</summary>');
    expect(html).toContain('SELECT nome\nFROM t\nWHERE id = ?');
    expect(html).toContain('Copiar');
    expect(html).toContain('Texto não enviado');
    expect(html).toContain('ainda não chegou'); // 0xA3 é de outro banco
    expect(html).not.toContain('saldo');
    expect(html).not.toContain('query_hash');
  });

  it('desligado ou sem resposta: só o identificador e onde procurar', () => {
    for (const html of [table(off), table(null)]) {
      expect(html).not.toContain('<details>');
      expect(html).toContain('query_hash');
    }
  });

  it('ligado: avisa que os valores foram removidos; só dono e administrador desligam', () => {
    expect(status(on)).toContain('valores digitados foram removidos');
    expect(status(on)).toContain('Desligar e apagar os textos');
    expect(status(on, { manage: false })).not.toContain('<button');
  });

  it('desligado: explica, mostra o comando do servidor e não oferece botão que ligue', () => {
    const html = status(off);
    expect(html).toContain('sem os valores digitados');
    expect(html).toContain(
      'db query-text on -instance-ref 0193f6a0-1111-7222-8333-444455556666</code>',
    );
    expect(html.match(/<button[^>]*>[^<]*/g)).toEqual([expect.stringContaining('Copiar')]);
    expect(status(off, { agent: { os: 'windows', agentVersion: '0.5.0' } })).toContain(
      'PowerShell como administrador',
    );
  });

  it('agente antigo, papel sem permissão ou agente desconhecido: sem comando, com o próximo passo', () => {
    const old = status(off, { agent: { os: 'linux', agentVersion: '0.4.0' } });
    expect(old).toContain('atualize o agente para a versão 0.5.0');
    const member = status(off, { manage: false });
    expect(member).toContain('Peça a um administrador');
    for (const html of [old, member, status(off, { agent: undefined })]) {
      expect(html).not.toContain('query-text on');
    }
  });

  it('formata só para leitura, sem mudar o comando', () => {
    const sql = 'SELECT a FROM t LEFT OUTER JOIN u ON a = b WHERE c = ? GROUP BY a ORDER BY a';
    expect(formatSql(sql)).toBe(
      'SELECT a\nFROM t\nLEFT OUTER JOIN u ON a = b\nWHERE c = ?\nGROUP BY a\nORDER BY a',
    );
    expect(formatSql(sql).replaceAll('\n', ' ')).toBe(sql);
    expect(formatSql('SELECT a\n  FROM t WHERE b')).toBe('SELECT a\n  FROM t WHERE b');
  });
});
