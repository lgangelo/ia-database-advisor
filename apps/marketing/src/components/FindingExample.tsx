/**
 * Ilustração do hero: um achado de diagnóstico com evidências, desenhado em HTML/SVG.
 * É SEMPRE um exemplo ilustrativo com dados fictícios — nunca dado de cliente nem tela final.
 */

// Série fictícia (sessões bloqueadas por intervalo de 5 min) só para a ilustração.
const SERIES = [1, 0, 1, 2, 1, 1, 3, 2, 4, 6, 9, 12, 14, 11, 8, 5, 3, 2, 2, 1, 1, 0, 1, 1];
const MAX = Math.max(...SERIES);
const BAR_WIDTH = 8;
const GAP = 4;
const HEIGHT = 64;
const WIDTH = SERIES.length * (BAR_WIDTH + GAP) - GAP;

export type FindingPart = 'collect' | 'analyze' | 'explain' | 'act';

interface FindingExampleProps {
  /** Parte em destaque no tour da home; sem valor, tudo aparece normal. */
  focus?: FindingPart;
  /** Dentro do tour a moldura (barra e legenda) vem do próprio tour. */
  bare?: boolean;
}

export function FindingExample({ focus, bare = false }: FindingExampleProps = {}) {
  const part = (name: FindingPart) => ({
    'data-part': name,
    className: focus && focus !== name ? 'is-dim' : focus === name ? 'is-focus' : undefined,
  });
  const body = (
    <div className="panel-body">
      <div {...part('analyze')}>
        <div className="finding-head">
          <p className="finding-title">Sessões bloqueadas recorrentes</p>
          <span className="severity">
            <span className="dot pulse" aria-hidden="true" />
            Atenção
          </span>
        </div>
        <p className="finding-meta">regra: bloqueio-recorrente · janela: últimas 2 h</p>
      </div>

      <div {...part('collect')} className={`evidence ${part('collect').className ?? ''}`.trim()}>
        <p className="panel-label">Evidências</p>
        <dl>
          <div>
            <dt>pico de sessões bloqueadas</dt>
            <dd className="hl">14</dd>
          </div>
          <div>
            <dt>maior tempo de espera</dt>
            <dd>00:02:41</dd>
          </div>
          <div>
            <dt>tipo de espera principal</dt>
            <dd>LCK_M_X</dd>
          </div>
          <div>
            <dt>origem do bloqueio</dt>
            <dd>mesma transação longa</dd>
          </div>
        </dl>
        <svg
          className="chart"
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label="Gráfico fictício: sessões bloqueadas sobem até 14 no meio da janela e depois caem."
        >
          <defs>
            <linearGradient id="exemplo-barra" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-warning)" />
              <stop offset="100%" stopColor="var(--color-accent)" stopOpacity="0.35" />
            </linearGradient>
          </defs>
          {SERIES.map((value, i) => {
            const h = Math.max(2, (value / MAX) * HEIGHT);
            return (
              <rect
                key={i}
                x={i * (BAR_WIDTH + GAP)}
                y={HEIGHT - h}
                width={BAR_WIDTH}
                height={h}
                rx={2}
                fill={value >= 9 ? 'url(#exemplo-barra)' : 'var(--color-border-strong)'}
              />
            );
          })}
        </svg>
        <p className="chart-caption" aria-hidden="true">
          <span>-2 h</span>
          <span>agora</span>
        </p>
      </div>

      <div {...part('explain')} className={`explain ${part('explain').className ?? ''}`.trim()}>
        <p className="panel-label">O que está acontecendo</p>
        <p>
          Uma transação demorada mantém bloqueios e faz outras sessões esperarem. Vale revisar o
          trecho da aplicação que abre essa transação.
        </p>
      </div>

      <div {...part('act')}>
        <p className="panel-label">O que verificar</p>
        <ul className="next-steps">
          <li>Transações abertas por muito tempo na aplicação</li>
          <li>Índices nas tabelas envolvidas no bloqueio</li>
          <li>Quem procurar: DBA e time da aplicação</li>
        </ul>
      </div>
    </div>
  );

  if (bare) return body;

  return (
    <figure className="panel">
      <div className="panel-bar">
        <span className="panel-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <span className="panel-title">srv-exemplo-01 · SQL Server</span>
        <span className="panel-tag">Exemplo ilustrativo</span>
      </div>
      {body}
      <figcaption className="panel-caption">
        Exemplo ilustrativo com dados fictícios: não representa um ambiente real nem a tela final do
        produto.
      </figcaption>
    </figure>
  );
}
