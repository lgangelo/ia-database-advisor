'use client';

import type { DashboardFilterOption } from '@advisor/contracts';
import { useState } from 'react';
import { byName } from '@/lib/fleet';
import { ENVIRONMENT_LABELS } from '@/lib/onboarding';

/** Até aqui, uma lista simples resolve; acima, a pessoa digita parte do nome. */
const SEARCH_FROM = 16;

type Option = Pick<DashboardFilterOption, 'id' | 'name' | 'environment'>;

/** Rótulos únicos: dois bancos com o mesmo nome e ambiente ganham um número. */
export function bankLabels(options: readonly Option[]): { id: string; label: string }[] {
  const seen = new Map<string, number>();
  return [...options]
    .sort((a, b) => byName(a.name, b.name) || a.id.localeCompare(b.id))
    .map((o) => {
      const label = `${o.name} · ${ENVIRONMENT_LABELS[o.environment]}`;
      const n = (seen.get(label) ?? 0) + 1;
      seen.set(label, n);
      return { id: o.id, label: n > 1 ? `${label} (${n})` : label };
    });
}

/** Escolha de um banco: lista quando são poucos, campo com busca quando são muitos (T-153). */
export function BankPicker(props: {
  id: string;
  options: readonly Option[];
  value: string | null;
  onChange: (id: string | null) => void;
  /** Texto de "nenhum escolhido"; null = é preciso escolher um. */
  none: string | null;
}) {
  const { id, value, onChange, none } = props;
  const [draft, setDraft] = useState<string | null>(null);
  const options = bankLabels(props.options);
  const current = value
    ? (options.find((o) => o.id === value)?.label ?? 'Banco não encontrado')
    : (none ?? 'Nenhum banco');

  if (options.length < SEARCH_FROM) {
    return (
      <select id={id} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        {none !== null && <option value="">{none}</option>}
        {none === null && !value && <option value="">Nenhum banco</option>}
        {value && !options.some((o) => o.id === value) && (
          <option value={value}>Banco não encontrado</option>
        )}
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    );
  }
  return (
    <>
      <input
        id={id}
        type="text"
        list={`${id}-opcoes`}
        autoComplete="off"
        placeholder={current}
        value={draft ?? current}
        // Vazio ao entrar: o navegador só sugere o que combina com o texto do campo.
        onFocus={() => setDraft('')}
        onBlur={() => setDraft(null)}
        onChange={(e) => {
          const text = e.target.value;
          const hit = options.find((o) => o.label === text);
          if (hit || (none !== null && text === none)) {
            setDraft(null);
            onChange(hit?.id ?? null);
          } else setDraft(text);
        }}
      />
      <datalist id={`${id}-opcoes`}>
        {none !== null && <option value={none} />}
        {options.map((o) => (
          <option key={o.id} value={o.label} />
        ))}
      </datalist>
    </>
  );
}
