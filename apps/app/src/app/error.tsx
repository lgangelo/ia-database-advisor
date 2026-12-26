'use client';

/** Erro inesperado numa tela: em português e com saída. O detalhe técnico não aparece aqui. */
export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <main id="conteudo">
      <h1>Algo deu errado nesta tela</h1>
      <p className="muted">
        A coleta dos seus bancos não depende desta tela. Tente de novo; se continuar, fale com quem
        administra a plataforma.
      </p>
      <p>
        <button type="button" onClick={reset}>
          Tentar de novo
        </button>{' '}
        <a href="/">Voltar ao início</a>
      </p>
    </main>
  );
}
