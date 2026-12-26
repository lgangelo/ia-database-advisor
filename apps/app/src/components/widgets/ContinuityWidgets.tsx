'use client';

import type { InstanceDashboard } from '@advisor/contracts';
import { useMemo, useState } from 'react';
import {
  type ContinuityView,
  continuityView,
  lagChart,
  routinesView,
  scriptBackups,
  type Tone,
  type WhyMetric,
} from '@/lib/continuity';
import { BackupsWidget, TimeChartWidget } from './UsageWidgets';
import { Widget } from './Widgets';
import './continuity.css';

type Why = (metric: WhyMetric) => string | null;

const TONE: Record<Tone, { mark: string; text: string }> = {
  ok: { mark: '✓', text: 'Em ordem' },
  warn: { mark: '!', text: 'Atenção' },
  bad: { mark: '!', text: 'Grave' },
  unknown: { mark: '?', text: 'Não verificado' },
  none: { mark: '–', text: 'Informação' },
};
const VERDICT: Record<Tone, string> = {
  ok: 'ok',
  warn: 'attention',
  bad: 'problem',
  unknown: 'unknown',
  none: 'neutral',
};

/** Situação por símbolo e texto, nunca só pela cor. */
function Mark({ tone }: { tone: Tone }) {
  return (
    <span className={`cont-mark cont-${tone}`}>
      <span aria-hidden="true">{TONE[tone].mark}</span>
      <span className="visually-hidden">{TONE[tone].text}: </span>
    </span>
  );
}

/** O motivo pode trazer os GRANTs que faltam: eles saem do texto e viram comandos. */
function Detail({ text }: { text: string }) {
  const at = text.search(/\b(GRANT |sudo )/);
  if (at < 0) return <span className="muted">{text}</span>;
  const commands = text
    .slice(at)
    .split(/(?<=;)\s+/)
    .join('\n');
  return (
    <>
      <span className="muted">{text.slice(0, at).trim()}</span>
      <code className="cont-command">{commands}</code>
    </>
  );
}

/** Backup e DR (T-174): a resposta, o caminho dos dados, o que foi conferido e a defasagem. */
export function BackupAndStandby({ d, why }: { d: InstanceDashboard; why: Why }) {
  const view = continuityView(d, why);
  const scripts = scriptBackups(d);
  const charts = useMemo(
    () =>
      d.series.standbyLag.map((s) => ({
        key: s.key,
        label: s.label,
        ...lagChart(
          s,
          d.standbys?.find((x) => x.name === s.label),
        ),
      })),
    [d],
  );
  return (
    <>
      <section className="panel cont" aria-label="Situação do backup e do banco de reserva">
        <p className={`verdict cont-lead verdict-${VERDICT[view.tone]}`}>{view.headline}</p>
        <div className="cont-body">
          <Flow view={view} />
          <div>
            <h3 className="widget-title">Está tudo bem?</h3>
            <ul className="cont-checks">
              {view.checks.map((c) => (
                <li key={c.key}>
                  <Mark tone={c.tone} />
                  <div>
                    <strong>{c.title}</strong>
                    <Detail text={c.detail} />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <p className="muted widget-note">
          Banco de reserva (DR, standby): cópia da produção em outro servidor, para assumir se ela
          parar. Defasagem: o quanto ele está atrás da produção. Só um teste de restauração prova
          que o backup serve.
        </p>
      </section>
      {(charts.length > 0 || scripts.length > 0) && (
        <div className="widget-grid widget-grid-pairs">
          {charts.map((c) => (
            <TimeChartWidget
              key={c.key}
              group="banco"
              title={
                charts.length > 1
                  ? `Quanto ${c.label} fica atrás da produção?`
                  : 'Quanto o banco de reserva fica atrás da produção?'
              }
              label={`Gráfico da defasagem de ${c.label}, com os limites de atenção e grave`}
              series={c.series}
              options={c.options}
              empty="Nenhum dado neste período."
              note="Os limites acompanham o ritmo de envio observado neste banco."
            />
          ))}
          {scripts.length > 0 && <BackupsWidget d={{ ...d, backups: scripts }} empty={null} />}
        </div>
      )}
    </>
  );
}

function Flow({ view }: { view: ContinuityView }) {
  return (
    <div>
      <h3 className="widget-title">Para onde vão os dados</h3>
      <div className="cont-flow">
        <div className="cont-node cont-source">
          <span className="muted">Produção</span>
          <strong>{view.source}</strong>
        </div>
        <ul className="cont-branches">
          {view.nodes.map((n) => (
            <li key={n.key}>
              <span className="cont-pace muted">{n.pace}</span>
              <div className={`cont-node cont-edge-${n.tone}`}>
                <span className="muted">{n.title}</span>
                <strong>
                  <Mark tone={n.tone} />
                  {n.value}
                </strong>
                <span className="muted">{n.detail}</span>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const SHOWN = 10;

/** Rotinas agendadas (T-174): as que falharam ou atrasaram vêm primeiro. */
export function RoutinesWidget({ d, why }: { d: InstanceDashboard; why: Why }) {
  const [all, setAll] = useState(false);
  if (d.routines === null) {
    return (
      <Widget title="As rotinas agendadas estão rodando?" wide>
        <p className="verdict cont-lead verdict-unknown">Rotinas não verificadas</p>
        <Detail text={why('db_routine_count') ?? 'Não há leitura recente das rotinas.'} />
      </Widget>
    );
  }
  const view = routinesView(d.routines, Date.parse(d.generatedAt));
  // Nenhuma com problema fica escondida atrás do botão.
  const problems = view.rows.filter((r) => r.tone === 'bad' || r.tone === 'warn').length;
  const cut = Math.max(SHOWN, problems);
  const rows = all ? view.rows : view.rows.slice(0, cut);
  return (
    <Widget
      title="As rotinas agendadas estão rodando?"
      wide
      note={
        view.rows.length > 0 &&
        `${view.hidden > 0 ? `Mais ${view.hidden} no banco, fora desta lista; as de problema vêm sempre primeiro. ` : ''}O agente lê só o nome e o resultado, nunca o comando nem a mensagem de erro. Rotina desativada não conta como problema.`
      }
    >
      <p className={`verdict cont-lead verdict-${VERDICT[view.tone]}`}>{view.headline}</p>
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="usage-table cont-routines">
            <thead>
              <tr>
                <th scope="col">Rotina</th>
                <th scope="col">Situação</th>
                <th scope="col">Última execução</th>
                <th scope="col">Duração</th>
                <th scope="col">Próxima</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td>
                    <code>{r.name}</code>
                    {r.database && (
                      <>
                        <br />
                        <span className="muted">{r.database}</span>
                      </>
                    )}
                  </td>
                  <td data-label="Situação">
                    <span className="cont-status">
                      <Mark tone={r.tone} />
                      {r.status}
                    </span>
                    {r.extra && <span className="muted cont-extra">{r.extra}</span>}
                  </td>
                  <td data-label="Última execução">{r.last}</td>
                  <td data-label="Duração">{r.duration}</td>
                  <td data-label="Próxima">{r.next}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {view.rows.length > cut && (
        <button
          type="button"
          className="text-link"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? 'Mostrar menos' : `Mostrar todas (${view.rows.length})`}
        </button>
      )}
    </Widget>
  );
}
