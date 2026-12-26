'use client';

import { useEffect, useState } from 'react';
import { FindingExample, type FindingPart } from './FindingExample';

/**
 * Tour da home: janela do produto com 4 etapas (coletar → analisar → explicar → agir).
 * À esquerda, o registro do que acontece; à direita, o achado com a parte da etapa em destaque.
 *
 * É SEMPRE um exemplo ilustrativo com dados fictícios. Avança sozinho a cada poucos segundos,
 * para quando a pessoa escolhe uma etapa ou passa o mouse, e não anima com "reduzir movimento".
 */

interface Step {
  id: FindingPart;
  label: string;
  title: string;
  lines: { text: string; tone?: 'ok' | 'warn' | 'info' }[];
}

export const TOUR_STEPS: Step[] = [
  {
    id: 'collect',
    label: 'Coletar',
    title: 'O agente local lê métricas com um usuário somente leitura.',
    lines: [
      { text: '$ agente coletar srv-exemplo-01' },
      { text: '✓ conexão somente leitura', tone: 'ok' },
      { text: '✓ métricas enviadas · HTTPS 443, só saída', tone: 'ok' },
    ],
  },
  {
    id: 'analyze',
    label: 'Analisar',
    title: 'Regras determinísticas encontram o problema e guardam as evidências.',
    lines: [
      { text: '→ avaliando regras de diagnóstico', tone: 'info' },
      { text: '▲ atenção  bloqueio-recorrente  pico: 14 sessões', tone: 'warn' },
    ],
  },
  {
    id: 'explain',
    label: 'Explicar',
    title: 'O achado vira uma explicação que qualquer pessoa entende.',
    lines: [
      { text: '→ texto em linguagem comum, parte técnica à parte', tone: 'info' },
      { text: '✓ explicação em linguagem clara', tone: 'ok' },
    ],
  },
  {
    id: 'act',
    label: 'Agir',
    title: 'Você sabe o que verificar e quem procurar.',
    lines: [
      { text: '→ verificar: transação longa na aplicação', tone: 'info' },
      { text: '→ procurar: DBA e time da aplicação', tone: 'info' },
    ],
  },
];

const STEP_MS = 4800;

export function ProductTour() {
  const [step, setStep] = useState(0);
  const [auto, setAuto] = useState(false);
  const [paused, setPaused] = useState(false);

  // Só anima se o sistema não pede menos movimento (decidido no cliente, após a hidratação).
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    setAuto(!media.matches);
  }, []);

  useEffect(() => {
    if (!auto || paused) return;
    const timer = window.setTimeout(() => setStep((s) => (s + 1) % TOUR_STEPS.length), STEP_MS);
    return () => window.clearTimeout(timer);
  }, [auto, paused, step]);

  const current = TOUR_STEPS[step]!;
  const lines = TOUR_STEPS.slice(0, step + 1).flatMap((s, i) =>
    s.lines.map((line, j) => ({ ...line, key: `${i}-${j}`, fresh: i === step })),
  );

  return (
    <figure
      className="tour"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <div className="panel-bar">
        <span className="panel-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <span className="panel-title">srv-exemplo-01 · SQL Server</span>
        <span className="panel-tag">Exemplo ilustrativo</span>
      </div>

      <div className="tour-tabs" role="group" aria-label="Etapas do diagnóstico">
        {TOUR_STEPS.map((s, i) => (
          <button
            key={s.id}
            type="button"
            className="tour-tab"
            aria-pressed={i === step}
            onClick={() => {
              setStep(i);
              setAuto(false);
            }}
          >
            <span className="tour-tab-index">{i + 1}</span>
            {s.label}
            {i === step && auto && !paused ? (
              <span key={step} className="tour-progress" aria-hidden="true" />
            ) : null}
          </button>
        ))}
      </div>

      <div className="tour-body">
        <div className="tour-console">
          <p className="tour-caption" aria-live="polite">
            {current.title}
          </p>
          <ol className="tour-log" aria-label="Registro do exemplo">
            {lines.map((line) => (
              <li
                key={line.key}
                className={`tour-line${line.tone ? ` tone-${line.tone}` : ''}${line.fresh ? ' is-fresh' : ''}`}
              >
                {line.text}
              </li>
            ))}
            <li className="tour-line" aria-hidden="true">
              <span className="cursor" />
            </li>
          </ol>
        </div>
        <div className="tour-finding">
          <FindingExample focus={current.id} bare />
        </div>
      </div>

      <figcaption className="panel-caption">
        Exemplo ilustrativo com dados fictícios: não representa um ambiente real nem a tela final do
        produto.
      </figcaption>
    </figure>
  );
}
