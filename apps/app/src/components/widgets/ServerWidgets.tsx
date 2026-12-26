import type { InstanceDashboard, MetricName } from '@advisor/contracts';
import type { ChartOptions } from '@/lib/dashboard';
import { formatBytes, formatValue } from '@/lib/dashboard';
import { formatLatency, latencyNote, logNote, volumeRows } from '@/lib/server-usage';
import { TimeChartWidget } from './UsageWidgets';
import { Widget } from './Widgets';

/**
 * Gráficos que só alguns motores têm (T-150). Cada um aparece quando o agente coleta a métrica no
 * motor; coletada mas sem dado, mostra o motivo.
 */
export function ServerCharts(props: {
  d: InstanceDashboard;
  marks: NonNullable<ChartOptions['marks']>;
  has: (metric: MetricName) => boolean;
  none: (metric: MetricName) => string;
}) {
  const { d, marks, has, none } = props;
  return (
    <>
      {has('db_batch_requests_total') && (
        <TimeChartWidget
          group="banco"
          title="Quantos comandos chegam?"
          label="Gráfico de lotes de comandos por segundo"
          series={d.series.batches}
          options={{ marks, perSecond: true }}
          empty={none('db_batch_requests_total')}
          note="Lotes de comandos por segundo, somando todos os bancos. Conta também as consultas que não abrem transação."
        />
      )}
      {has('db_page_life_expectancy_ms') && (
        <TimeChartWidget
          group="banco"
          title="Por quanto tempo os dados ficam na memória?"
          label="Gráfico da vida útil da página na memória"
          series={d.series.pageLife}
          options={{ marks }}
          empty={none('db_page_life_expectancy_ms')}
          note="Quanto maior, melhor. Queda brusca quer dizer que algo ocupou a memória e o banco voltou a ler do disco. Compare com o normal deste servidor."
        />
      )}
      {has('db_io_read_stall_ms_total') && (
        <TimeChartWidget
          group="banco"
          title="O disco responde rápido?"
          label="Gráfico da latência média de leitura e escrita"
          series={d.series.ioLatency}
          options={{ marks, format: formatLatency }}
          empty={none('db_io_read_stall_ms_total')}
          note={latencyNote(d.ioByDatabase)}
        />
      )}
      {has('db_log_used_ratio') && (
        <TimeChartWidget
          group="banco"
          title="O log de transações está enchendo?"
          label="Gráfico do uso do log de transações nos bancos mais cheios"
          series={d.series.logUsed}
          options={{ marks }}
          empty={none('db_log_used_ratio')}
          note={logNote(d.logs)}
        />
      )}
      {has('db_server_memory_total_bytes') && (
        <TimeChartWidget
          group="banco"
          title="Sobra memória no servidor?"
          label="Gráfico da memória total e livre do servidor"
          series={d.series.serverMemory}
          options={{ marks }}
          empty={none('db_server_memory_total_bytes')}
          note="O SQL Server usa a memória que puder até o limite configurado: pouca memória livre e estável é normal."
        />
      )}
      {has('db_volume_size_bytes') && <VolumesWidget d={d} empty={none('db_volume_size_bytes')} />}
    </>
  );
}

function VolumesWidget({ d, empty }: { d: InstanceDashboard; empty: string }) {
  const rows = volumeRows(d.volumes);
  return (
    <Widget
      title="Ainda há espaço nos discos dos bancos?"
      wide
      note={
        rows.some((r) => r.unnamed) &&
        'Sem o nome do disco, o volume é identificado pelo tamanho: no Linux o SQL Server não informa o nome, e o caminho de rede não sai do servidor.'
      }
    >
      {rows.length === 0 ? (
        <p className="muted empty">{empty}</p>
      ) : (
        <div className="table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th scope="col">Volume</th>
                <th scope="col">Em uso</th>
                <th scope="col">Livre</th>
                <th scope="col">Tamanho</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.mount}>
                  <td>
                    <code>{r.mount}</code>
                  </td>
                  <td data-label="Em uso">
                    {formatValue(r.used, 'ratio')}
                    <span className="topn-bar" aria-hidden="true">
                      <span style={{ width: `${Math.max(2, Math.round(r.used * 100))}%` }} />
                    </span>
                  </td>
                  <td data-label="Livre">{formatBytes(r.availableBytes)}</td>
                  <td data-label="Tamanho">{formatBytes(r.sizeBytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Widget>
  );
}
