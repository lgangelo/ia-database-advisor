import Link from 'next/link';

export default function NotFound() {
  return (
    <main id="conteudo">
      <h1>Página não encontrada</h1>
      <p className="muted">O endereço mudou ou o item foi removido.</p>
      <p>
        <Link href="/">Voltar ao início</Link>
      </p>
    </main>
  );
}
