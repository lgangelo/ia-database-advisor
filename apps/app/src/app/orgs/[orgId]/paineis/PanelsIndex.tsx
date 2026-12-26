'use client';

import {
  type ListPanelsResponse,
  type Panel,
  PANEL_LAYOUT_VERSION,
  type PanelSummary,
} from '@advisor/contracts';
import { type FormEvent, useEffect, useState } from 'react';
import { useWorkspace } from '@/components/AppShell';
import { Field, Notice } from '@/components/ui';
import { timeAgo } from '@/lib/agents';
import { api } from '@/lib/api';
import { panelErrorMessage } from '@/lib/panel-edit';
import { ROLE_PANELS, rolePanel } from '@/lib/panels';

/** Lista de painéis: os prontos por papel (E10-07) e os personalizados (E10-08). */
export function PanelsIndex() {
  const { org } = useWorkspace();
  const orgId = org?.id;
  const [list, setList] = useState<ListPanelsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!orgId) return;
    api
      .get<ListPanelsResponse>(`/orgs/${encodeURIComponent(orgId)}/panels`)
      .then(setList, (err: unknown) => setError(panelErrorMessage(err)));
  }, [orgId]);
  if (!org) return null;
  const root = `/orgs/${encodeURIComponent(org.id)}`;
  const base = `${root}/paineis`;

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving) return;
    const f = new FormData(e.currentTarget);
    setSaving(true);
    setError(null);
    try {
      const p = await api.post<Panel>(`${root}/panels`, {
        name: String(f.get('nome')).trim(),
        layout: rolePanel(String(f.get('modelo')))?.layout ?? {
          version: PANEL_LAYOUT_VERSION,
          widgets: [],
        },
      });
      window.location.assign(`${base}/${p.id}?editar=1`);
    } catch (err) {
      setError(panelErrorMessage(err));
      setSaving(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{org.name}</p>
          <h1>Painéis</h1>
          <p className="muted">
            Visões prontas para acompanhar os bancos e os painéis que você monta.
          </p>
        </div>
      </div>
      <h2 id="prontos">Prontos</h2>
      <ul className="cards" aria-labelledby="prontos">
        <PanelCard
          href={`${root}/painel`}
          title="Todos os bancos"
          description="Estado, problemas abertos e uso de conexões de cada banco, numa tela."
        />
        {ROLE_PANELS.map((p) => (
          <PanelCard
            key={p.key}
            href={`${base}/${p.key}`}
            title={p.title}
            description={p.description}
          />
        ))}
      </ul>
      <div className="section-head">
        <h2 id="personalizados">Personalizados</h2>
        <button
          type="button"
          className={creating ? 'secondary' : undefined}
          aria-expanded={creating}
          aria-controls="novo-painel"
          onClick={() => setCreating((v) => !v)}
        >
          {creating ? 'Fechar' : 'Novo painel'}
        </button>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {creating && (
        <form id="novo-painel" className="filter-bar" onSubmit={(e) => void create(e)}>
          <Field label="Nome" name="nome" maxLength={80} required autoFocus />
          <div className="field">
            <label htmlFor="modelo">Começar de</label>
            <select id="modelo" name="modelo">
              <option value="">Em branco</option>
              {ROLE_PANELS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.title}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <button type="submit" disabled={saving}>
              {saving ? 'Criando…' : 'Criar'}
            </button>
          </div>
        </form>
      )}
      {!list ? (
        !error && <p className="loading">Carregando…</p>
      ) : list.items.length === 0 ? (
        <p className="muted empty">
          Nenhum painel personalizado ainda. Use “Novo painel” para montar o seu.
        </p>
      ) : (
        <ul className="cards" aria-labelledby="personalizados">
          {list.items.map((p) => (
            <PanelCard
              key={p.id}
              href={`${base}/${p.id}`}
              title={p.name}
              description={customDescription(p)}
            />
          ))}
        </ul>
      )}
    </>
  );
}

function customDescription(p: PanelSummary): string {
  const who = p.mine
    ? p.visibility === 'organization'
      ? 'Seu, compartilhado na organização'
      : 'Só seu'
    : `De ${p.owner.name}`;
  return `${who} · ${p.widgets} ${p.widgets === 1 ? 'widget' : 'widgets'} · alterado ${timeAgo(p.updatedAt)}`;
}

function PanelCard(props: { href: string; title: string; description: string }) {
  return (
    <li>
      <a href={props.href}>
        <span className="card-title">
          {props.title}
          <span className="card-arrow" aria-hidden="true">
            →
          </span>
        </span>
        <span className="muted">{props.description}</span>
      </a>
    </li>
  );
}
