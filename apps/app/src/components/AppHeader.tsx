'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { PRODUCT_NAME } from '@/lib/product';
import { BrandMark } from './Brand';

export function AppHeader() {
  const [leaving, setLeaving] = useState(false);
  async function logout() {
    setLeaving(true);
    try {
      await api.post('/auth/logout');
    } catch {
      // Sessão já inválida: segue para a tela de entrada de qualquer forma.
    }
    window.location.assign('/entrar');
  }
  return (
    <header className="app-header">
      <a className="brand" href="/">
        <BrandMark />
        {PRODUCT_NAME}
      </a>
      <nav className="app-header-actions" aria-label="Conta">
        <a href="/conta/sessoes">Sessões</a>
        <button className="secondary" onClick={logout} disabled={leaving}>
          Sair
        </button>
      </nav>
    </header>
  );
}
