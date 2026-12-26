import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ConfirmBody, type ConfirmRequest } from '@/components/ConfirmDialog';

const request: ConfirmRequest = {
  title: 'Remover o banco "ERP"?',
  effect: 'Ele some das listas.',
  undo: 'Não por esta tela.',
  affected: 'Toda a organização.',
  action: 'Remover banco',
};
const render = (r: ConfirmRequest) =>
  renderToStaticMarkup(<ConfirmBody request={r} titleId="t" onAnswer={() => undefined} />);

describe('confirmação de ação perigosa (T-166)', () => {
  it('diz o que acontece, se dá para desfazer e quem é afetado', () => {
    const html = render(request);
    for (const text of [
      'O que acontece',
      request.effect,
      'Dá para desfazer?',
      request.undo,
      'Quem é afetado',
      request.affected,
      'Voltar',
      request.action,
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('disabled');
  });

  it('com texto a digitar, o botão começa bloqueado', () => {
    const html = render({ ...request, typeToConfirm: 'Acme' });
    expect(html).toContain('Digite &quot;Acme&quot; para confirmar');
    expect(html).toMatch(/<button type="submit"[^>]*disabled/);
  });

  it('nenhuma tela usa a caixa de confirmação do navegador', () => {
    // Avisos é de outra entrega em andamento e troca depois.
    const pending = ['Alerts.tsx'];
    const files = readdirSync(__dirname, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx') && !pending.some((p) => f.endsWith(p)),
    );
    const using = files.filter((f) =>
      readFileSync(join(__dirname, f), 'utf8').includes('window.confirm'),
    );
    expect(using).toEqual([]);
  });
});
