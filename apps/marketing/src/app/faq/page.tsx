import { PageIntro } from '@/components/PageIntro';
import { PilotCta } from '@/components/PilotCta';
import { pageMetadata } from '@/lib/metadata';
import { PRODUCT_NAME } from '@/lib/site';

export const metadata = pageMetadata(
  '/faq',
  'Perguntas frequentes',
  'Respostas sobre o agente, segurança, bancos suportados, uso de IA e o programa piloto.',
);

const QUESTIONS = [
  {
    q: `O ${PRODUCT_NAME} substitui o DBA ou a consultoria?`,
    a: 'Não. A proposta é tirar o banco da caixa-preta: mostrar o que acontece e ajudar a sua empresa a saber quando e o que pedir a um especialista. A análise e a decisão continuam com pessoas.',
  },
  {
    q: 'O agente altera alguma coisa no meu banco?',
    a: 'Não. O agente usa um usuário de monitoramento com permissão apenas de leitura e não executa correções.',
  },
  {
    q: 'Preciso abrir alguma porta no firewall?',
    a: 'Não. O agente só faz conexões de saída, por HTTPS na porta 443, para a plataforma.',
  },
  {
    q: 'A IA acessa o meu banco de dados?',
    a: 'Não. A IA trabalha somente sobre o diagnóstico já calculado pela plataforma. Ela não se conecta ao banco, não vê credenciais e não executa comandos.',
  },
  {
    q: 'Preciso de licenças adicionais, como o Diagnostics Pack do Oracle?',
    a: 'Não. A coleta não usa AWR, ASH nem outros recursos pagos. No SQL Server, usa apenas o que está disponível nas edições suportadas.',
  },
  {
    q: 'Quais bancos são suportados?',
    a: 'SQL Server, Oracle e PostgreSQL, nessa ordem de desenvolvimento. Nenhum deles está disponível comercialmente ainda; veja o estado atual na página Bancos suportados.',
  },
  {
    q: 'Como o agente é instalado?',
    a: 'Você cadastra o agente no app e recebe um comando pronto para Linux ou Windows, com token de uso único. Para ambientes restritos, haverá também pacotes de instalação.',
  },
  {
    q: 'Quanto custa?',
    a: 'Os planos ainda estão sendo definidos. Por enquanto, estamos trabalhando com empresas piloto.',
  },
  {
    q: 'Como participo do piloto?',
    a: 'Use o botão "Quero ser empresa piloto". A primeira engine do piloto é o SQL Server.',
  },
];

export default function FaqPage() {
  return (
    <>
      <PageIntro title="Perguntas frequentes" eyebrow="FAQ" />
      <section className="section" aria-label="Perguntas e respostas">
        <div className="container prose">
          <dl className="faq">
            {QUESTIONS.map((item) => (
              <div key={item.q}>
                <dt>{item.q}</dt>
                <dd>{item.a}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>
      <PilotCta />
    </>
  );
}
