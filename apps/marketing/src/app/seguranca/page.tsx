import { PageIntro } from '@/components/PageIntro';
import { PilotCta } from '@/components/PilotCta';
import { pageMetadata } from '@/lib/metadata';

export const metadata = pageMetadata(
  '/seguranca',
  'Segurança',
  'Como o agente e a plataforma protegem o seu ambiente: somente leitura, só conexões de saída, credencial que fica com você e isolamento entre organizações.',
);

const PRINCIPLES = [
  {
    title: 'Somente leitura',
    text: 'O agente usa um usuário de monitoramento com permissões de leitura, criado por um script que o app mostra antes de você executar. O agente não altera dados, configurações nem objetos do banco.',
  },
  {
    title: 'Nenhuma porta de entrada',
    text: 'Toda a comunicação parte do agente para a plataforma, por HTTPS na porta 443. Não é preciso liberar acesso de fora para dentro da sua rede. O suporte a proxy corporativo está previsto.',
  },
  {
    title: 'Credencial do banco fica com você',
    text: 'Por padrão, a senha do usuário de monitoramento é cadastrada localmente, no próprio servidor do agente. O instalador não pede credencial de banco.',
  },
  {
    title: 'O texto das consultas só sai se você ligar',
    text: 'Vem desligado. Só liga, banco por banco, com um comando no seu servidor; a plataforma não consegue ligar sozinha. Mesmo ligado, os valores digitados são trocados por ? antes do envio e, na dúvida, o agente não manda o texto. Desligar pelo app apaga o que foi guardado.',
  },
  {
    title: 'Instalação com token de uso único',
    text: 'O comando de instalação traz um token que expira e só pode ser usado uma vez. Cada agente recebe a sua própria credencial, que pode ser revogada a qualquer momento.',
  },
  {
    title: 'Quem decide e age é a sua equipe',
    text: 'O diagnóstico é feito por regras fixas, e a plataforma não executa correções. A explicação com IA está planejada e vai trabalhar apenas sobre o diagnóstico já calculado, sem conexão com o banco e sem credenciais.',
  },
  {
    title: 'Isolamento entre organizações',
    text: 'Os dados de cada organização são isolados no banco da plataforma com Row-Level Security do PostgreSQL, além das verificações da aplicação.',
  },
];

export default function SegurancaPage() {
  return (
    <>
      <PageIntro title="Segurança" eyebrow="Princípios">
        <p>
          Monitorar um banco de dados exige confiança. Estes são os princípios que orientam a
          construção do agente e da plataforma.
        </p>
      </PageIntro>
      <section className="section" aria-label="Princípios de segurança">
        <div className="container">
          <ul className="grid">
            {PRINCIPLES.map((item) => (
              <li key={item.title} className="card">
                <span className="card-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z" />
                    <path d="M9 12l2 2 4-4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </span>
                <h2>{item.title}</h2>
                <p>{item.text}</p>
              </li>
            ))}
          </ul>
          <p className="section-note">
            A documentação de segurança detalhada será publicada junto com a primeira versão do
            agente.
          </p>
        </div>
      </section>
      <PilotCta />
    </>
  );
}
