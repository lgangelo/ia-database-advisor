import type { Role } from '@advisor/contracts';
import { describe, expect, it } from 'vitest';
import { can, canChangeRole, canRemoveMember, PERMISSIONS } from './permissions';
import { slugify, slugWithSuffix } from './slug';

const ROLES: Role[] = ['owner', 'admin', 'member', 'viewer', 'billing'];

describe('matriz de permissões (DATABASE_MODEL §2.1)', () => {
  // Tabela esperada escrita à parte do código: mudar um papel exige mudar os dois lados.
  const expected: Record<keyof typeof PERMISSIONS, Role[]> = {
    'org.read': ['owner', 'admin', 'member', 'viewer'],
    'org.update': ['owner', 'admin'],
    'org.close': ['owner'],
    'members.read': ['owner', 'admin', 'member', 'viewer'],
    'members.manage': ['owner', 'admin'],
    'instances.manage': ['owner', 'admin', 'member'],
    'query_text.manage': ['owner', 'admin'],
    'findings.update': ['owner', 'admin', 'member'],
    'panels.share': ['owner', 'admin', 'member'],
    'alerts.manage': ['owner', 'admin'],
    'billing.access': ['owner', 'admin', 'member', 'viewer', 'billing'],
    'billing.manage': ['owner', 'billing'],
    'audit.read': ['owner', 'admin'],
  };
  for (const [perm, allowed] of Object.entries(expected)) {
    it(perm, () => {
      for (const role of ROLES) {
        expect(can(role, perm as keyof typeof PERMISSIONS), `${role} → ${perm}`).toBe(
          allowed.includes(role),
        );
      }
    });
  }

  it('billing não vê dados operacionais', () => {
    expect(can('billing', 'org.read')).toBe(false);
  });
});

describe('mudança de papel e remoção', () => {
  it('owner pode tudo', () => {
    expect(canChangeRole('owner', 'admin', 'owner')).toBe(true);
    expect(canChangeRole('owner', 'owner', 'member')).toBe(true);
    expect(canRemoveMember('owner', 'owner')).toBe(true);
  });

  it('admin não promove a owner nem mexe em owner', () => {
    expect(canChangeRole('admin', 'member', 'admin')).toBe(true);
    expect(canChangeRole('admin', 'member', 'owner')).toBe(false);
    expect(canChangeRole('admin', 'owner', 'member')).toBe(false);
    expect(canRemoveMember('admin', 'member')).toBe(true);
    expect(canRemoveMember('admin', 'owner')).toBe(false);
  });

  it('member, viewer e billing não gerenciam membros', () => {
    for (const r of ['member', 'viewer', 'billing'] as Role[]) {
      expect(canChangeRole(r, 'viewer', 'member')).toBe(false);
      expect(canRemoveMember(r, 'viewer')).toBe(false);
    }
  });
});

describe('slug', () => {
  it('remove acentos e caracteres especiais', () => {
    expect(slugify('Ação & Cia. Ltda')).toBe('acao-cia-ltda');
    expect(slugify('  São Paulo  Indústria ')).toBe('sao-paulo-industria');
  });

  it('garante tamanho entre 3 e 40', () => {
    expect(slugify('X').length).toBeGreaterThanOrEqual(3);
    expect(slugify('a'.repeat(100)).length).toBe(40);
    expect(slugify('!!!').length).toBeGreaterThanOrEqual(3);
  });

  it('sufixo respeita o limite e o formato', () => {
    const s = slugWithSuffix('a'.repeat(40), 'ab12');
    expect(s.length).toBeLessThanOrEqual(40);
    expect(s.endsWith('-ab12')).toBe(true);
    expect(s).toMatch(/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/);
  });
});
