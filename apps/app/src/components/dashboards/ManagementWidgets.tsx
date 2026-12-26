'use client';

import {
  type ManagementDayState,
  type ManagementOverview,
  WIDGET_CATALOG,
  type WidgetType,
} from '@advisor/contracts';
import type { ReactNode } from 'react';
import { Donut } from '@/components/widgets/Donut';
import { EChart } from '@/components/widgets/EChart';
import { Widget } from '@/components/widgets/Widgets';
import { timeAgo } from '@/lib/agents';
import { formatBytes, formatUptime, timeSeriesOption } from '@/lib/dashboard';
import {
  affectedText,
  change,
  DAY_LABELS,
  daysText,
  type Decision,
  decisions,
  forecastText,
  growthText,
  periodText,
  problemsOption,
  protection,
  spaceShare,
  storageSeries,
  sum,
} from '@/lib/management';
import type { FindingsList, OrgSummary } from '@/lib/summary';

export interface ManagementData {
  overview: ManagementOverview | null;
  overviewError: string | null;
  summary: OrgSummary | null;
  summaryError: string | null;
  open: FindingsList | null;
}

const MAX_DECISIONS = 4;
const MAX_WORST = 4;
const MAX_DISKS = 6;
const DAY = 24 * 60 * 60_000;

/** Blocos do painel de gestão (T-132). Sem dado: diz que falta, nunca "está tudo bem". */
export function ManagementWidget(props: { type: WidgetType; data: ManagementData; base: string }) {
  const { type, data, base } = props;
  const title = WIDGET_CATALOG[type].title;
  const { overview: m, summary: s } = data;
  const wait = (error: string | null) => (
    <Widget title={title}>
      {error ? <p className="muted empty">{error}</p> : <p className="loading">Carregando…</p>}
    </Widget>
  );
  if (type === 'org.mgmt_verdict' || type === 'org.mgmt_priorities') {
    if (!s) return wait(data.summaryError);
    const list = decisions(s, data.open, m);
    return type === 'org.mgmt_verdict' ? (
      <Verdict title={title} s={s} next={list.find((d) => d.deadline)} />
    ) : (
      <Priorities title={title} list={list} s={s} base={base} />
    );
  }
  if (!m) return wait(data.overviewError);
  const during = `${title} · ${periodText(m.period)}`;
  switch (type) {
    case 'org.mgmt_numbers':
      return <Numbers title={during} m={m} s={s} />;
    case 'org.mgmt_backups':
      return <Backups title={title} m={m} base={base} />;
    case 'org.mgmt_days':
      return <Days title={during} m={m} base={base} />;
    case 'org.mgmt_problems':
      return (
        <Widget
          title={during}
          note={`Abertos: ${sum(m.problems.opened)}. Resolvidos: ${sum(m.problems.resolved)}. Conta gravidade média ou maior.`}
        >
          <EChart
            option={(t) => problemsOption(m, t)}
            label="Problemas abertos e resolvidos por dia"
          />
        </Widget>
      );
    case 'org.mgmt_storage':
      return (
        <Widget title={during} note={growthText(m.storage)}>
          {m.storage.some(([, v]) => v !== null) && (
            <EChart
              option={(t) => timeSeriesOption(storageSeries(m.storage), t, { zoom: true })}
              label="Espaço somado de todos os bancos"
            />
          )}
        </Widget>
      );
    case 'org.mgmt_space': {
      const { slices, unknown } = spaceShare(m);
      return (
        <Widget
          title={title}
          note={unknown ? `${unknown} sem tamanho informado, fora da conta.` : undefined}
        >
          <Donut
            slices={slices}
            format={formatBytes}
            center={formatBytes(sum(slices.map((x) => x.value)))}
            caption="no total"
            empty="O tamanho dos bancos ainda não chegou."
          />
        </Widget>
      );
    }
    case 'org.mgmt_disks':
      return <Disks title={title} m={m} base={base} />;
    default:
      return null;
  }
}

function Verdict({ title, s, next }: { title: string; s: OrgSummary; next?: Decision }) {
  return (
    <Widget title={title}>
      <p className={`verdict verdict-${s.level}`}>{s.headline}</p>
      <p className="muted verdict-detail">
        {next ? (
          <>
            Prazo mais curto: <strong>{next.where}</strong>, cerca de {next.deadline}.{' '}
          </>
        ) : (
          s.detail
        )}
      </p>
    </Widget>
  );
}

function Numbers({ title, m, s }: { title: string; m: ManagementOverview; s: OrgSummary | null }) {
  const p = protection(m);
  const affected = sum(m.systems.map((x) => x.affectedMs));
  const down = sum(m.systems.map((x) => x.downMs));
  const resolved = sum(m.problems.resolved);
  const atRisk = s?.banks.filter((b) => b.state.level === 'problem').length;
  return (
    <Widget title={title}>
      <dl className="kpis">
        <Kpi
          label="Sistemas com problema agora"
          value={atRisk === undefined ? '—' : `${atRisk} de ${s!.banks.length}`}
          tone={atRisk ? 'bad' : undefined}
          note={
            s && s.healthy < s.banks.length - (atRisk ?? 0)
              ? `${s.banks.length - s.healthy - atRisk!} sem confirmação ou pedindo atenção`
              : 'situação de agora'
          }
        />
        <Kpi
          label="Tempo com problema grave"
          value={affectedText(affected)}
          note={down >= 60_000 ? `${formatUptime(down)} fora do ar` : 'nenhuma queda registrada'}
          change={change(affected, m.problems.previous?.affectedMs, affectedText, true)}
        />
        <Kpi
          label="Problemas resolvidos"
          value={String(resolved)}
          note={
            m.problems.meanResolveMs === null
              ? 'nenhum terminou no período'
              : `em média, ${formatUptime(m.problems.meanResolveMs)} para resolver`
          }
          change={change(sum(m.problems.opened), m.problems.previous?.opened, (v) => `${v}`, true)}
          changeLabel="abertos: "
        />
        <Kpi
          label="Bancos com backup em dia"
          value={p.total ? `${p.ok} de ${p.total}` : '—'}
          tone={p.worst.some((x) => x.bad) ? 'bad' : p.worst.length ? 'warn' : undefined}
          note={p.total ? 'entre os verificados' : 'ainda não verificado aqui'}
        />
      </dl>
    </Widget>
  );
}

function Kpi(props: {
  label: string;
  value: string;
  note: string;
  tone?: 'bad' | 'warn' | undefined;
  change?: { text: string; tone: string } | null;
  changeLabel?: string;
}) {
  return (
    <div className="kpi">
      <dt>{props.label}</dt>
      <dd>
        <span className={`stat-value${props.tone ? ` tone-${props.tone}` : ''}`}>
          {props.value}
        </span>
        <span className="muted kpi-note">{props.note}</span>
        {props.change && (
          <span className={`kpi-note tone-${props.change.tone}`}>
            {props.changeLabel}
            {props.change.text}
          </span>
        )}
      </dd>
    </div>
  );
}

function Priorities(props: { title: string; list: Decision[]; s: OrgSummary; base: string }) {
  const { list, s, base } = props;
  const rest = list.length - MAX_DECISIONS;
  return (
    <Widget
      title={props.title}
      note={rest > 0 ? <a href={`${base}/diagnosticos`}>Ver todos ({list.length}) →</a> : undefined}
    >
      {list.length === 0 ? (
        <p className="muted empty">{s.level === 'ok' ? 'Nada pede decisão agora.' : s.detail}</p>
      ) : (
        <ol className="decisions">
          {list.slice(0, MAX_DECISIONS).map((d) => (
            <li key={d.key} className={`decision decision-${d.level}`}>
              <div>
                <a href={`${base}${d.href}`}>{d.title}</a>
                <span className="muted"> · {d.where}</span>
                <p>{d.meaning}</p>
                <p className="muted">
                  {d.since && <>Aberto {timeAgo(d.since)}. </>}
                  {d.acknowledged === null
                    ? ''
                    : d.acknowledged
                      ? 'Alguém da equipe está cuidando.'
                      : 'Ninguém assumiu ainda.'}
                </p>
              </div>
              {d.deadline && (
                <p className="deadline">
                  <span className="muted">prazo</span>
                  <strong>{d.deadline}</strong>
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </Widget>
  );
}

function Backups({ title, m, base }: { title: string; m: ManagementOverview; base: string }) {
  const p = protection(m);
  const idOf = (name: string) => m.systems.find((x) => x.name === name)?.id ?? '';
  return (
    <Widget
      title={title}
      note={
        p.unchecked.length
          ? `Ainda não verificado em: ${p.unchecked.join(', ')}.`
          : 'Verifica se o backup foi feito, não se ele restaura.'
      }
    >
      <Donut
        slices={p.slices}
        format={String}
        center={`${p.ok} de ${p.total}`}
        caption="em dia"
        empty="Nenhum backup verificado ainda. Isso não quer dizer que está tudo bem."
      />
      {p.worst.length > 0 && (
        <ul className="worst">
          {p.worst.slice(0, MAX_WORST).map((x) => (
            <li key={`${x.system}|${x.database}`}>
              <a href={`${base}/servidores/bancos/${idOf(x.system)}`} title={x.database}>
                {x.database}
              </a>
              <span className={x.bad ? 'tone-bad' : 'tone-warn'}>{x.text}</span>
            </li>
          ))}
          {p.worst.length > MAX_WORST && (
            <li className="muted">e mais {p.worst.length - MAX_WORST}</li>
          )}
        </ul>
      )}
    </Widget>
  );
}

const LEGEND: readonly ManagementDayState[] = ['ok', 'attention', 'problem', 'down', 'no_data'];

function Days({ title, m, base }: { title: string; m: ManagementOverview; base: string }) {
  const day = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit' });
  let legend: ReactNode = null;
  if (m.systems.length) {
    legend = (
      <ul className="day-legend">
        {LEGEND.map((s) => (
          <li key={s}>
            <span className={`day day-${s}`} aria-hidden="true" /> {DAY_LABELS[s]}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <Widget title={title}>
      {m.systems.length === 0 && <p className="muted empty">Nenhum banco neste filtro.</p>}
      <ul className="day-rows">
        {m.systems.map((s) => (
          <li key={s.id}>
            <a href={`${base}/servidores/bancos/${s.id}`}>{s.name}</a>
            <span className="days" aria-hidden="true">
              {s.days.map((d, i) => (
                <span
                  key={i}
                  className={`day day-${d}`}
                  title={`${day.format(new Date(m.startMs + (i + 1) * DAY))}: ${DAY_LABELS[d]}`}
                />
              ))}
            </span>
            <span className="muted">{daysText(s.days)}</span>
          </li>
        ))}
      </ul>
      {legend}
    </Widget>
  );
}

function Disks({ title, m, base }: { title: string; m: ManagementOverview; base: string }) {
  return (
    <Widget
      title={title}
      note={
        m.disks.length
          ? 'A previsão usa o ritmo do período; sem previsão, o disco não cresceu ou há menos de 3 dias de medida.'
          : undefined
      }
    >
      {m.disks.length === 0 ? (
        <p className="muted empty">
          Nenhum servidor informou o disco ainda (só Linux por enquanto).
        </p>
      ) : (
        <ul className="disks">
          {m.disks.slice(0, MAX_DISKS).map((d) => (
            <li key={`${d.agentId}|${d.mount}`}>
              <a href={`${base}/servidores/agentes/${d.agentId}`}>
                {d.agentName} <span className="muted">{d.mount}</span>
              </a>
              <span className="topn-bar" aria-hidden="true">
                <span style={{ width: `${Math.round((d.usedBytes / d.sizeBytes) * 100)}%` }} />
              </span>
              <span className="muted">
                {formatBytes(d.usedBytes)} de {formatBytes(d.sizeBytes)}
              </span>
              <strong>
                {d.fullInMs === null
                  ? 'sem previsão'
                  : `enche em cerca de ${forecastText(d.fullInMs)}`}
              </strong>
            </li>
          ))}
        </ul>
      )}
    </Widget>
  );
}
