'use client';

import { useWorkspace } from '@/components/AppShell';
import { ROLE_PANELS } from '@/lib/panels';

/** Lista de painéis: prontos por papel (E10-07). */
export function PanelsIndex() {
  const { org } = useWorkspace();
  if (!org) return null;
  const base = `/orgs/${encodeURIComponent(org.id)}/paineis`;
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.name}</p>
          <h1>Painéis</h1>
          <p className="muted">
            Visões prontas para cada papel. Os filtros de cada painel ficam no link.
          </p>
        </div>
      </div>
      <h2 id="prontos">Prontos</h2>
      <ul className="cards" aria-labelledby="prontos">
        {ROLE_PANELS.map((p) => (
          <li key={p.key}>
            <a href={`${base}/${p.key}`}>
              <span className="card-title">
                {p.title}
                <span className="card-arrow" aria-hidden="true">
                  →
                </span>
              </span>
              <span className="muted">{p.description}</span>
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}
