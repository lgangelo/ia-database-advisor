'use client';

import { usePathname } from 'next/navigation';

/** Falha numa tela da organização: o menu continua no lugar para a pessoa seguir em outra tela. */
export default function OrgError({ reset }: { error: Error; reset: () => void }) {
  const org = usePathname().split('/').slice(0, 3).join('/');
  return (
    <>
      <h1>Algo deu errado nesta tela</h1>
      <p className="muted">
        A coleta dos seus bancos não depende desta tela. Tente de novo ou siga pelo menu.
      </p>
      <div className="row">
        <button type="button" onClick={reset}>
          Tentar de novo
        </button>
        <a className="button-link secondary" href={org}>
          Ir para a Visão geral
        </a>
      </div>
    </>
  );
}
