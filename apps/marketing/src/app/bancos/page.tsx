import { PageIntro } from '@/components/PageIntro';
import { PilotCta } from '@/components/PilotCta';
import { pageMetadata } from '@/lib/metadata';

export const metadata = pageMetadata(
  '/bancos',
  'Bancos suportados',
  'SQL Server, Oracle e PostgreSQL: o que será coletado e o estado atual do suporte a cada engine.',
);

interface Engine {
  name: string;
  status: string;
  text: string;
}

const ENGINES: readonly Engine[] = [
  {
    name: 'SQL Server',
    status: 'Em desenvolvimento — primeira engine do piloto',
    text: 'Coleta por DMVs, Query Store (quando já estiver habilitado no seu ambiente; o agente nunca o habilita sozinho) e a sessão system_health de Extended Events. Nada que dependa da edição Enterprise.',
  },
  {
    name: 'Oracle',
    status: 'Em desenvolvimento — previsto depois do SQL Server',
    text: 'Coleta sem Diagnostics Pack e sem Tuning Pack: nada de AWR, ASH, DBA_HIST_* ou SQL Monitor. O histórico de atividade vem de amostragem própria das sessões, feita pelo agente.',
  },
  {
    name: 'PostgreSQL',
    status: 'Planejado',
    text: 'Coleta pelas views de estatísticas nativas do PostgreSQL. O suporte entra depois de SQL Server e Oracle.',
  },
];

export default function BancosPage() {
  return (
    <>
      <PageIntro title="Bancos suportados">
        <p>
          O suporte é construído engine por engine, com scripts de coleta próprios. Abaixo está o
          estado atual de cada uma — nenhuma delas está disponível comercialmente ainda.
        </p>
      </PageIntro>
      <section className="section" aria-label="Engines">
        <div className="container">
          <ul className="grid">
            {ENGINES.map((engine) => (
              <li key={engine.name} className="card">
                <h2>{engine.name}</h2>
                <p className="status">{engine.status}</p>
                <p>{engine.text}</p>
              </li>
            ))}
          </ul>
          <p className="prose">
            As versões mínimas suportadas de cada engine ainda estão sendo definidas e serão
            publicadas aqui.
          </p>
        </div>
      </section>
      <PilotCta />
    </>
  );
}
