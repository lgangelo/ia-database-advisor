import { redirect } from 'next/navigation';

/** A página se chamava "Avisos": links e favoritos antigos continuam funcionando. */
export default async function Page({ params }: { params: Promise<{ orgId: string }> }) {
  redirect(`/orgs/${encodeURIComponent((await params).orgId)}/alertas`);
}
