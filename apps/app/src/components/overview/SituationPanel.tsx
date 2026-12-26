import type { Situation } from '@/lib/situation';

/** A resposta para "está tudo bem?" antes de qualquer gráfico (T-147). */
export function SituationPanel(props: { situation: Situation; base: string }) {
  const { situation: s, base } = props;
  return (
    <section className="panel situation" aria-label="Situação">
      <p className={`verdict verdict-${s.level}`}>{s.headline}</p>
      <p className="muted verdict-detail">{s.detail}</p>
      {s.problems.length > 0 && (
        <ol className="steps-list">
          {s.problems.map((p) => (
            <li key={p.key}>
              <a href={`${base}${p.href}`}>{p.title}</a> <span className="muted">· {p.note}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
