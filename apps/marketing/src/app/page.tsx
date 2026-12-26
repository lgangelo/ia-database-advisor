import Link from 'next/link';
import { DraftNotice } from '@/components/DraftNotice';
import { ProductTour } from '@/components/ProductTour';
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

/** Bento da arquitetura: cada bloco tem um pequeno visual próprio, não um ícone genérico. */
const HIGHLIGHTS: { title: string; text: string; size: 'wide' | 'narrow'; visual?: string[] }[] = [
  {
    title: 'Agente local somente leitura',
    text: 'O agente roda na sua rede e usa um usuário de monitoramento com permissão apenas de leitura. Ele não altera dados, configurações nem objetos do banco.',
    size: 'wide',
    visual: [
      'usuário: monitoramento (somente leitura)',
      'altera dados: não',
      'altera configurações ou objetos: não',
    ],
  },
  {
    title: 'Só conexões de saída',
    text: 'O agente envia os dados por HTTPS (porta 443). Nenhuma porta de entrada no seu firewall.',
    size: 'narrow',
    visual: ['agente ──▶ 443 ──▶ plataforma', 'entrada: nenhuma porta aberta'],
  },
  {
    title: 'Regras fixas, resultado que se confere',
    text: 'O mesmo dado gera sempre o mesmo diagnóstico. A explicação com IA está planejada e não terá acesso ao banco nem às credenciais.',
    size: 'narrow',
    visual: ['diagnóstico: por regras, sem IA', 'explicação com IA: planejada'],
  },
  {
    title: 'Diagnóstico baseado em evidências',
    text: 'Cada achado mostra as métricas e os fatos que o sustentam, para que você e seu especialista possam conferir antes de agir.',
    size: 'wide',
    visual: [
      'achado: sessões bloqueadas recorrentes',
      'evidência: pico de 14 sessões · espera LCK_M_X',
      'origem: métricas coletadas pelo agente',
    ],
  },
  {
    title: 'Sem recursos pagos das engines',
    text: 'A coleta usa apenas o que já vem nas edições suportadas. No Oracle, nada de AWR, ASH ou outros objetos dos Diagnostics e Tuning Packs.',
    size: 'wide',
    visual: ['oracle: sem AWR, ASH ou Tuning Pack', 'coleta: só o que vem na edição'],
  },
  {
    title: 'Instalação com um comando',
    text: 'Você cadastra o agente no app e recebe um comando pronto para Linux, com token de uso único. O agente para Windows está em preparação.',
    size: 'narrow',
    visual: ['comando gerado no app', 'token de uso único · Linux'],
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
    kicker: 'Linguagem comum',
    title: 'Explicação clara',
    text: 'O que está acontecendo, o que fazer e a parte técnica para quem precisar.',
  },
];

export default function HomePage() {
  return (
    <>
      <section className="hero hero-home" aria-labelledby="titulo">
        <div className="hero-beams" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <div className="container">
          <div className="hero-copy">
            <p className="chip reveal">
              <span className="dot pulse" aria-hidden="true" />
              Produto em desenvolvimento · piloto em formação
            </p>
            <h1 id="titulo" className="reveal reveal-2">
              {TAGLINE.replaceAll('-', NON_BREAKING_HYPHEN)}
            </h1>
            <div className="hero-side reveal reveal-3">
              <p className="lead">
                O {PRODUCT_NAME} mostra, com evidências, o que está acontecendo no seu SQL Server,
                Oracle ou PostgreSQL. Sua empresa passa a entender o próprio ambiente e a saber
                quando — e o que — pedir a um especialista.
              </p>
              <p className="actions">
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
            </div>
          </div>

          <div className="hero-product reveal reveal-4">
            <ProductTour />
          </div>

          <div className="hero-foot reveal reveal-4">
            <ul className="engines-line" aria-label="Bancos suportados">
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
                <Link href="/bancos">Ver o estado de cada banco</Link>
              </li>
            </ul>
            <DraftNotice>
              <strong>Produto em desenvolvimento.</strong> Este site é uma versão inicial e o
              produto ainda não está disponível comercialmente. Estamos formando o grupo de empresas
              piloto.
            </DraftNotice>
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
          <ul className="bento">
            {HIGHLIGHTS.map((item) => (
              <li key={item.title} className={`card bento-${item.size}`}>
                <h3>{item.title}</h3>
                <p>{item.text}</p>
                {item.visual ? (
                  <pre className="bento-code" aria-hidden="true">
                    {item.visual.join('\n')}
                  </pre>
                ) : null}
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
              Linux. Ele pode ler bancos de outros servidores da rede.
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
