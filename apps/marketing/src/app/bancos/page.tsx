import { PageIntro } from '@/components/PageIntro';
import { PilotCta } from '@/components/PilotCta';
import { pageMetadata } from '@/lib/metadata';

export const metadata = pageMetadata(
  '/bancos',
  'Bancos suportados',
  'PostgreSQL, SQL Server e Oracle: o que é coletado, as versões aceitas e o estado atual de cada banco.',
);

interface Engine {
  name: string;
  /** Sigla em texto (não é logotipo da engine). */
  short: string;
  status: string;
  text: string;
}

const ENGINES: readonly Engine[] = [
  {
    name: 'SQL Server',
    short: 'SQL',
    status: 'Em validação — versões 2017, 2019, 2022 e 2025',
    text: 'Coleta por DMVs, Query Store (quando já estiver habilitado no seu ambiente; o agente nunca o habilita sozinho) e a sessão system_health de Extended Events. Nada que dependa da edição Enterprise. O agente roda em Linux e lê o SQL Server pela rede.',
  },
  {
    name: 'Oracle',
    short: 'ORA',
    status: 'Em validação — versões 19c, 21c e 26ai, em instância única',
    text: 'Coleta sem Diagnostics Pack e sem Tuning Pack: nada de AWR, ASH, DBA_HIST_* ou SQL Monitor. O histórico de atividade vem de amostragem própria das sessões, feita pelo agente.',
  },
  {
    name: 'PostgreSQL',
    short: 'PG',
    status: 'Pronto para o piloto — versões 15 a 19',
    text: 'Coleta pelas views de estatísticas nativas do PostgreSQL. No mesmo servidor do agente, um único comando cria o usuário de leitura e conecta o banco.',
  },
];

export default function BancosPage() {
  return (
    <>
      <PageIntro title="Bancos suportados" eyebrow="Engines">
        <p>
          O suporte é construído banco por banco, com scripts de coleta próprios. Abaixo está o
          estado atual de cada um. Nenhum está disponível comercialmente ainda.
        </p>
      </PageIntro>
      <section className="section" aria-label="Engines">
        <div className="container">
          <ul className="grid">
            {ENGINES.map((engine) => (
              <li key={engine.name} className="card card-engine">
                <span className="engine-mark" aria-hidden="true">
                  {engine.short}
                </span>
                <h2>{engine.name}</h2>
                <p className="status">{engine.status}</p>
                <p>{engine.text}</p>
              </li>
            ))}
          </ul>
          <p className="section-note">
            Versões fora da lista são recusadas na conexão, com uma mensagem clara. O agente para
            Windows está em preparação.
          </p>
        </div>
      </section>
      <PilotCta />
    </>
  );
}
