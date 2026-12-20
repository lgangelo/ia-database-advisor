import Link from 'next/link';
import { DraftNotice } from '@/components/DraftNotice';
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

export default function HomePage() {
  return (
    <>
      <section className="hero">
        <div className="container">
          <h1>{TAGLINE}</h1>
          <p className="lead">
            O {PRODUCT_NAME} mostra, com evidências, o que está acontecendo no seu SQL Server,
            Oracle ou PostgreSQL. Sua empresa passa a entender o próprio ambiente e a saber quando —
            e o que — pedir a um especialista.
          </p>
          <p className="actions">
            <a href={pilotUrl()} className="button button-primary">
              {PILOT_CTA_LABEL}
            </a>
            <Link href="/plataforma" className="button button-secondary">
              Conheça a plataforma
            </Link>
          </p>
          <DraftNotice>
            <strong>Produto em desenvolvimento.</strong> Este site é uma versão inicial e o produto
            ainda não está disponível comercialmente. Estamos formando o grupo de empresas piloto.
          </DraftNotice>
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="caixa-preta">
        <div className="container prose">
          <h2 id="caixa-preta">Banco de dados não precisa ser uma caixa-preta</h2>
          <p>
            Lentidão, travamentos e crescimento de disco costumam aparecer sem explicação clara. Sem
            visibilidade, fica difícil saber se o problema é do banco, da aplicação ou da
            infraestrutura — e mais difícil ainda descrever o problema para quem vai resolvê-lo.
          </p>
          <p>
            A proposta é dar clareza: mostrar o que acontece, por que acontece e qual tipo de ajuda
            faz sentido. DBAs e consultorias continuam essenciais; com um diagnóstico claro, a
            conversa com eles fica mais objetiva.
          </p>
        </div>
      </section>

      <section className="section" aria-labelledby="destaques">
        <div className="container">
          <h2 id="destaques">Como a plataforma foi pensada</h2>
          <ul className="grid">
            {HIGHLIGHTS.map((item) => (
              <li key={item.title} className="card">
                <h3>{item.title}</h3>
                <p>{item.text}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="como-funciona">
        <div className="container prose">
          <h2 id="como-funciona">Como funciona</h2>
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
