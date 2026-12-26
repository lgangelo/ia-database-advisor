import type {
  DashboardSeries,
  InstanceDashboard,
  QueryTextsResponse,
  TableUsage,
} from '@advisor/contracts';
import { createContext, Fragment, type ReactNode, useCallback, useContext } from 'react';
import {
  chartFormatter,
  type ChartOptions,
  type ChartTheme,
  formatDurationMs,
  formatValue,
  isLimitSeries,
  seriesStats,
  timeSeriesOption,
} from '@/lib/dashboard';
import {
  backupRows,
  databaseStateRows,
  formatCount,
  fullScanRows,
  missingIndexRows,
  queryTextHint,
  scanAdvice,
  textOfQuery,
  unusedIndexRows,
} from '@/lib/usage';
import { ChartStats } from './ChartStats';
import { EChart } from './EChart';
import { QueryText } from './QueryTexts';
import { Widget } from './Widgets';

/** Início do eixo do tempo de todos os gráficos da página, para o cursor continuar alinhado. */
export const ChartStart = createContext<number | null>(null);

/** Gráfico no tempo com título em forma de pergunta; sem dado, o motivo no lugar do gráfico. */
export function TimeChartWidget(props: {
  title: string;
  /** Descrição para leitor de tela. */
  label: string;
  series: readonly DashboardSeries[];
  empty: string;
  note?: ReactNode;
  options?: ChartOptions;
  /** Cursor junto com os outros gráficos do grupo. */
  group?: string;
}) {
  const { series, options } = props;
  const from = useContext(ChartStart);
  const option = useCallback(
    (t: ChartTheme) => timeSeriesOption(series, t, { ...options, from, noLegend: true }),
    [series, options, from],
  );
  const first = series.find((s) => !isLimitSeries(s));
  const now = first && !options?.bars ? seriesStats(first)?.now : undefined;
  return (
    <Widget
      title={props.title}
      wide
      value={
        now === undefined || options?.stack ? undefined : chartFormatter(first!.unit, options)(now)
      }
      note={series.length ? props.note : undefined}
    >
      {series.length ? (
        <EChart
          option={option}
          label={props.label}
          height={240}
          {...(props.group ? { group: props.group } : {})}
        />
      ) : (
        <p className="muted empty">{props.empty}</p>
      )}
      {series.length > 0 && !options?.bars && <ChartStats series={series} options={options} />}
    </Widget>
  );
}

export function StatementsWidget(props: {
  d: InstanceDashboard;
  empty: string;
  /** Texto das consultas (D-25); null = ainda não se sabe a situação. */
  texts?: QueryTextsResponse | null;
  /** Situação do texto das consultas, abaixo da tabela. */
  children?: ReactNode;
}) {
  const { d, empty, texts } = props;
  const { items, windowMs } = d.statements;
  const long = d.range.stepMs * d.series.sessions[0]!.points.length > windowMs;
  return (
    <Widget
      title="Quais consultas mais pesam?"
      wide
      note={
        items.length > 0 && (
          <>
            {long && 'Soma das últimas 24 horas. '}
            {!texts?.enabled && queryTextHint(d.instance.engine)}
          </>
        )
      }
    >
      {items.length === 0 ? (
        <p className="muted empty">{empty}</p>
      ) : (
        <div className="table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th scope="col">Consulta</th>
                <th scope="col">Parte do tempo</th>
                <th scope="col">Vezes</th>
                <th scope="col">Média</th>
              </tr>
            </thead>
            <tbody>
              {items.map((q) => (
                <Fragment key={`${q.database} ${q.queryId}`}>
                  <tr className={texts?.enabled ? 'has-detail' : undefined}>
                    <td>
                      <code>{q.queryId}</code>
                      <br />
                      <span className="muted">{q.database || '(instância)'}</span>
                    </td>
                    <td data-label="Parte do tempo">
                      {formatValue(q.share, 'ratio')}
                      <span className="topn-bar" aria-hidden="true">
                        <span style={{ width: `${Math.max(2, Math.round(q.share * 100))}%` }} />
                      </span>
                    </td>
                    <td data-label="Vezes">{formatCount(q.executions)}</td>
                    <td data-label="Média">{formatDurationMs(q.avgMs)}</td>
                  </tr>
                  {texts?.enabled && (
                    <tr>
                      <td colSpan={4}>
                        <QueryText item={textOfQuery(texts.items, q)} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {props.children}
    </Widget>
  );
}

function TablesWidget(props: {
  title: string;
  note: string;
  empty: string;
  rows: readonly TableUsage[];
  columns: readonly { head: string; cell: (t: TableUsage) => ReactNode }[];
}) {
  return (
    <Widget title={props.title} wide note={props.rows.length ? props.note : undefined}>
      {props.rows.length === 0 ? (
        <p className="muted empty">{props.empty}</p>
      ) : (
        <div className="table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th scope="col">Tabela</th>
                {props.columns.map((c) => (
                  <th scope="col" key={c.head}>
                    {c.head}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {props.rows.map((t) => (
                <tr key={`${t.database} ${t.table}`}>
                  <td>
                    <code>{t.table}</code>
                    <br />
                    <span className="muted">{t.database}</span>
                  </td>
                  {props.columns.map((c) => (
                    <td data-label={c.head} key={c.head}>
                      {c.cell(t)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Widget>
  );
}

export function FullScansWidget({ d, empty }: { d: InstanceDashboard; empty: string | null }) {
  return (
    <TablesWidget
      title="Quais tabelas são lidas por inteiro?"
      note="Ler a tabela toda para achar poucas linhas é a causa mais comum de lentidão."
      empty={empty ?? 'Nenhuma tabela foi lida por inteiro no período.'}
      rows={fullScanRows(d.tables)}
      columns={[
        { head: 'Vezes', cell: (t) => formatCount(t.fullScans!) },
        { head: 'Linhas lidas', cell: (t) => formatCount(t.fullScanRows!) },
        { head: 'O que fazer', cell: scanAdvice },
      ]}
    />
  );
}

export function MissingIndexesWidget({ d, empty }: { d: InstanceDashboard; empty: string | null }) {
  return (
    <TablesWidget
      title="Quais índices fazem falta?"
      note="Sugestão do próprio SQL Server. Cada índice deixa as gravações um pouco mais lentas: avalie antes de criar."
      empty={empty ?? 'O SQL Server não sugeriu nenhum índice usado no período.'}
      rows={missingIndexRows(d.tables)}
      columns={[
        { head: 'Buscas que usariam', cell: (t) => formatCount(t.missingIndexUses!) },
        { head: 'Ganho estimado', cell: (t) => `até ${formatValue(t.missingIndexGain, 'ratio')}` },
      ]}
    />
  );
}

export function UnusedIndexesWidget({ d, empty }: { d: InstanceDashboard; empty: string | null }) {
  return (
    <TablesWidget
      title="Quais índices ninguém usa?"
      note="Contado desde o último reset das estatísticas do banco. Confirme se alguma rotina mensal usa antes de remover."
      empty={empty ?? 'Nenhum índice sem uso nas tabelas medidas.'}
      rows={unusedIndexRows(d.tables)}
      columns={[
        { head: 'Índices sem uso', cell: (t) => formatCount(t.unusedIndexes!) },
        {
          head: 'Linhas na tabela',
          cell: (t) => (t.liveRows === null ? 'sem dado' : formatCount(t.liveRows)),
        },
      ]}
    />
  );
}

/** Só aparece quando algum banco da instância não está ONLINE (SQL Server, DB-016). */
export function DatabaseStatesWidget({ d }: { d: InstanceDashboard }) {
  const rows = databaseStateRows(d.databaseStates);
  if (rows.length === 0) return null;
  return (
    <Widget
      title="Quais bancos não estão no ar?"
      wide
      note="O servidor de banco (instância) responde, mas estes bancos não. Os outros números desta página não incluem eles."
    >
      <div className="table-wrap">
        <table className="usage-table">
          <thead>
            <tr>
              <th scope="col">Banco</th>
              <th scope="col">Situação</th>
              <th scope="col">O que quer dizer</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.database}>
                <td>
                  <code>{r.database}</code>
                </td>
                <td data-label="Situação">{r.serious ? <strong>{r.state}</strong> : r.state}</td>
                <td data-label="O que quer dizer">{r.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Widget>
  );
}

export function BackupsWidget({ d, empty }: { d: InstanceDashboard; empty: string | null }) {
  const { rows, hidden, late } = backupRows(d.backups);
  const sqlServer = d.instance.engine === 'sqlserver';
  const [one, many] = sqlServer ? ['banco', 'bancos'] : ['rotina', 'rotinas'];
  return (
    <Widget
      title="Se o banco falhar agora, dá para voltar?"
      wide
      note={
        rows.length > 0 &&
        `${late === 0 ? 'Nenhum backup atrasado. ' : ''}${hidden > 0 ? `Mais ${hidden} ${hidden === 1 ? one : many} sem atraso. ` : ''}${
          sqlServer
            ? 'Vem do histórico do próprio SQL Server: cópia feita por fora dele (da máquina virtual, por exemplo) pode não aparecer, e só'
            : 'Vem do resultado de cada rotina acompanhada pelo agente no servidor. Só'
        } um teste de restauração prova que o backup serve.`
      }
    >
      {rows.length === 0 ? (
        <p className="muted empty">
          {empty ??
            (sqlServer
              ? 'Nenhum banco verificado neste intervalo. Bancos de sistema, somente leitura e em Always On não entram na conta.'
              : 'Nenhuma rotina de backup acompanhada. No servidor do agente, rode: sudo /opt/advisor-agent/bin/advisor-agent backup setup')}
        </p>
      ) : (
        <div className="table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th scope="col">{sqlServer ? 'Banco' : 'Rotina'}</th>
                <th scope="col">Situação</th>
                <th scope="col">Último backup</th>
                <th scope="col">Perda possível</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.database}>
                  <td>
                    <code>{r.database}</code>
                  </td>
                  <td data-label="Situação">
                    {r.state === 'ok' || r.state === 'new' ? r.status : <strong>{r.status}</strong>}
                  </td>
                  <td data-label="Último backup">{r.last}</td>
                  <td data-label="Perda possível">{r.loss}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Widget>
  );
}
