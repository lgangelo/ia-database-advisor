import { AppHeader } from '@/components/AppHeader';
import { OrgDetail } from './OrgDetail';

export default async function OrgPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  return (
    <>
      <AppHeader />
      <main id="conteudo">
        <OrgDetail orgId={orgId} />
      </main>
    </>
  );
}
