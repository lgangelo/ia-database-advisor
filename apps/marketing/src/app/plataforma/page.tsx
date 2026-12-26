import { PageIntro } from '@/components/PageIntro';
import { PilotCta } from '@/components/PilotCta';
import { pageMetadata } from '@/lib/metadata';
import { PRODUCT_NAME } from '@/lib/site';

export const metadata = pageMetadata(
  '/plataforma',
  'Plataforma',
  'Agente local somente leitura, análise por regras com evidências e explicações em linguagem comum para entender o seu banco de dados.',
);

const PARTS = [
  {
    title: 'Agente local',
    text: 'Programa leve instalado em um servidor da sua rede. Conecta-se ao banco com um usuário de monitoramento somente leitura, coleta métricas em intervalos regulares e envia os dados para a plataforma por HTTPS, sempre de dentro para fora.',
  },
  {
    title: 'Coleta sem recursos pagos',
    text: 'Os scripts de coleta são escritos e revisados pela nossa equipe e usam apenas o que está disponível nas edições suportadas de cada engine, sem exigir licenças adicionais.',
  },
  {
    title: 'Diagnóstico com evidências',
    text: 'Regras de análise identificam situações como sessões bloqueadas, deadlocks recorrentes, esperas elevadas, consultas que pioraram e crescimento acelerado. Cada achado traz as evidências que o justificam.',
  },
  {
    title: 'Explicações em linguagem comum',
    text: 'Cada achado diz o que está acontecendo e o que fazer, com textos escritos pela nossa equipe. A explicação com IA está planejada: vai receber apenas o diagnóstico já calculado, sem se conectar ao banco nem ver credenciais.',
  },
  {
    title: 'Saber o que pedir a um especialista',
    text: 'Os achados indicam o que verificar e que tipo de profissional procurar, para que a sua equipe chegue à conversa com DBAs ou consultorias com o problema bem descrito.',
  },
  {
    title: 'Organizações e equipes',
    text: 'Cada empresa tem a sua organização, com membros e papéis. Os dados de uma organização ficam isolados dos dados das demais.',
  },
];

export default function PlataformaPage() {
  return (
    <>
      <PageIntro title="Plataforma" eyebrow="Como funciona por dentro">
        <p>
          O {PRODUCT_NAME} combina um agente local, uma análise baseada em regras e explicações em
          linguagem comum para mostrar o que acontece no seu banco de dados.
        </p>
      </PageIntro>
      <section className="section" aria-label="Componentes da plataforma">
        <div className="container">
          <ul className="grid">
            {PARTS.map((part, index) => (
              <li key={part.title} className="card">
                <span className="card-index" aria-hidden="true">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <h2>{part.title}</h2>
                <p>{part.text}</p>
              </li>
            ))}
          </ul>
          <p className="section-note">
            A plataforma está em desenvolvimento. As funcionalidades acima estão sendo construídas e
            validadas com as empresas piloto.
          </p>
        </div>
      </section>
      <PilotCta />
    </>
  );
}
