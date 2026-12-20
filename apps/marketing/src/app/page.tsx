import Link from 'next/link';
import { DraftNotice } from '@/components/DraftNotice';
import { FindingExample } from '@/components/FindingExample';
import { PILOT_CTA_LABEL, PilotCta } from '@/components/PilotCta';
import { pageMetadata } from '@/lib/metadata';
import { PRODUCT_NAME, TAGLINE, pilotUrl } from '@/lib/site';

export const metadata = {
  ...pageMetadata(
    '/',
    TAGLINE,
    'Entenda o que acontece no seu banco de dados e saiba quando e o que pedir a um especialista. Diagnóstico baseado em evidências para SQL Server, Oracle e PostgreSQL.',
  ),
  title: { absolute: `${PRODUCT_NAME} — ${TAGLINE}` },
};

/** Evita quebrar "caixa-preta" no meio do título grande. */
const NON_BREAKING_HYPHEN = '\u2011';

const HIGHLIGHTS = [
  {
    title: 'Agente local somente leitura',
    text: 'O agente roda na sua rede e usa um usuário de monitoramento com permissão apenas de leitura. Ele não altera dados, configurações nem objetos do banco.',
  },
  {
    title: 'Só conexões de saída, por HTTPS',
    text: 'O agente envia os dados para a plataforma por HTTPS (porta 443). Não é preciso abrir nenhuma porta de entrada no seu firewall.',
  },
  {
    title: 'Diagnóstico baseado em evidências',
    text: 'Cada achado mostra as métricas e os fatos que o sustentam, para que você e seu especialista possam conferir antes de agir.',
  },
  {
    title: 'IA que explica, sem acesso ao banco',
    text: 'A inteligência artificial ajuda a explicar os achados em linguagem clara. Ela não acessa o seu banco, não vê credenciais e não executa correções.',
  },
  {
    title: 'Sem recursos pagos das engines',
    text: 'A coleta usa apenas o que já vem nas edições suportadas. No Oracle, nada de AWR, ASH ou outros objetos dos Diagnostics e Tuning Packs.',
  },
  {
    title: 'Instalação com um comando',
    text: 'Você cadastra o agente no app e recebe um comando pronto para Linux ou Windows, com token de uso único.',
  },
];

const FLOW = [
  {
    kicker: 'Sua rede',
    title: 'Agente local',
    text: 'Coleta métricas com um usuário somente leitura.',
  },
  {
    kicker: 'HTTPS · 443 · saída',
    title: 'Envio seguro',
    text: 'Só conexões de dentro para fora. Nenhuma porta de entrada.',
  },
  {
    kicker: 'Regras de análise',
    title: 'Achados com evidências',
    text: 'Regras identificam o problema e guardam os fatos que o sustentam.',
  },
  {
    kicker: 'IA explicativa',
    title: 'Explicação clara',
    text: 'A IA explica o achado já calculado. Não acessa o banco.',
  },
];

export default function HomePage() {
  return (
    <>
      <section className="hero hero-home" aria-labelledby="titulo">
        <div className="container hero-grid">
          <div>
            <p className="chip reveal">
              <span className="dot pulse" aria-hidden="true" />
              Produto em desenvolvimento · piloto em formação
            </p>
            <h1 id="titulo" className="reveal reveal-2">
              {TAGLINE.replaceAll('-', NON_BREAKING_HYPHEN)}
            </h1>
            <p className="lead reveal reveal-3">
              O {PRODUCT_NAME} mostra, com evidências, o que está acontecendo no seu SQL Server,
              Oracle ou PostgreSQL. Sua empresa passa a entender o próprio ambiente e a saber quando
              — e o que — pedir a um especialista.
            </p>
            <p className="actions reveal reveal-3">
              <a href={pilotUrl()} className="button button-primary">
                {PILOT_CTA_LABEL}
                <span className="arrow" aria-hidden="true">
                  →
                </span>
              </a>
              <Link href="/plataforma" className="button button-secondary">
                Conheça a plataforma
              </Link>
            </p>
            <div className="reveal reveal-4">
              <DraftNotice>
                <strong>Produto em desenvolvimento.</strong> Este site é uma versão inicial e o
                produto ainda não está disponível comercialmente. Estamos formando o grupo de
                empresas piloto.
              </DraftNotice>
            </div>
            <ul className="engines-line reveal reveal-4" aria-label="Engines previstas">
              <li>
                <span className="dot dot-accent" aria-hidden="true" />
                SQL Server
              </li>
              <li>
                <span className="dot dot-muted" aria-hidden="true" />
                Oracle
              </li>
              <li>
                <span className="dot dot-muted" aria-hidden="true" />
                PostgreSQL
              </li>
              <li>
                <Link href="/bancos">Ver estado de cada engine</Link>
              </li>
            </ul>
          </div>
          <div className="reveal reveal-3">
            <FindingExample />
          </div>
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="caixa-preta">
        <div className="container">
          <div className="section-head">
            <p className="eyebrow">O problema</p>
            <h2 id="caixa-preta">Banco de dados não precisa ser uma caixa-preta</h2>
          </div>
          <div className="split">
            <div className="card card-before">
              <span className="card-index">Sem visibilidade</span>
              <p>
                Lentidão, travamentos e crescimento de disco costumam aparecer sem explicação clara.
                Fica difícil saber se o problema é do banco, da aplicação ou da infraestrutura — e
                mais difícil ainda descrever o problema para quem vai resolvê-lo.
              </p>
            </div>
            <div className="card card-after">
              <span className="card-index">Com clareza</span>
              <p>
                A proposta é mostrar o que acontece, por que acontece e qual tipo de ajuda faz
                sentido. DBAs e consultorias continuam essenciais; com um diagnóstico claro, a
                conversa com eles fica mais objetiva.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="destaques">
        <div className="container">
          <div className="section-head">
            <p className="eyebrow">Arquitetura</p>
            <h2 id="destaques">Como a plataforma foi pensada</h2>
            <p>
              Do agente na sua rede até a explicação em linguagem clara, cada etapa tem uma
              responsabilidade bem definida.
            </p>
          </div>
          <ol className="flow" aria-label="Caminho dos dados">
            {FLOW.map((step) => (
              <li key={step.title}>
                <span className="flow-kicker">{step.kicker}</span>
                <span className="flow-title">{step.title}</span>
                <span className="flow-text">{step.text}</span>
              </li>
            ))}
          </ol>
          <ul className="grid">
            {HIGHLIGHTS.map((item, index) => (
              <li key={item.title} className="card">
                <span className="card-index" aria-hidden="true">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <h3>{item.title}</h3>
                <p>{item.text}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="como-funciona">
        <div className="container">
          <div className="section-head">
            <p className="eyebrow">Primeiros passos</p>
            <h2 id="como-funciona">Como funciona</h2>
          </div>
          <ol className="steps">
            <li>
              <strong>Instale o agente.</strong> Copie o comando gerado no app e execute no servidor
              (Linux ou Windows).
            </li>
            <li>
              <strong>Conecte o banco.</strong> Crie um usuário de monitoramento somente leitura com
              o script fornecido pelo app.
            </li>
            <li>
              <strong>Acompanhe o diagnóstico.</strong> A plataforma analisa as métricas e aponta
              achados com evidências e recomendações do que verificar.
            </li>
          </ol>
        </div>
      </section>

      <PilotCta />
    </>
  );
}
