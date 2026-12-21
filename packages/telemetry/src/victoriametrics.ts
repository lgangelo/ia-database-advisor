/**
 * Escrita no VictoriaMetrics (API_CONTRACTS §4): `POST /api/v1/import` com uma série por linha
 * (JSON lines). Só o módulo telemetry escreve; ninguém lê o VM sem o `MetricsQueryService` (E10-02).
 */
import { isUuid } from '@advisor/core';
export interface VmSeries {
  metric: Record<string, string>;
  values: number[];
  timestamps: number[];
}

export interface MetricsWriter {
  write(series: VmSeries[]): Promise<void>;
}

export class VictoriaMetricsWriter implements MetricsWriter {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 10_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async write(series: VmSeries[]): Promise<void> {
    if (!series.length) return;
    const body = series.map((s) => JSON.stringify(s)).join('\n') + '\n';
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, '')}/api/v1/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-ndjson' },
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      // Sem a URL na mensagem (pode carregar credencial em ambientes futuros).
      throw new Error(`VictoriaMetrics recusou a importação (HTTP ${res.status})`);
    }
  }
}

/** Testes: guarda o que seria escrito. */
export class MemoryMetricsWriter implements MetricsWriter {
  readonly written: VmSeries[] = [];
  failNext = 0;

  async write(series: VmSeries[]): Promise<void> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('falha simulada');
    }
    this.written.push(...series);
  }
}

/**
 * Expurgo das séries de uma organização apagada (D-12): o PostgreSQL é limpo pela função de
 * expurgo; as séries ficariam no VictoriaMetrics até vencer a retenção. Usa
 * `/api/v1/admin/tsdb/delete_series` com o rótulo injetado na ingestão (`organization_id`).
 */
export class VictoriaMetricsAdmin {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 30_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async deleteOrganizationSeries(orgId: string): Promise<void> {
    // O seletor vai para o VictoriaMetrics: só UUID, nada que mude o casamento de rótulos.
    if (!isUuid(orgId)) throw new Error('organização inválida para expurgo de séries');
    const body = new URLSearchParams({ 'match[]': `{organization_id="${orgId}"}` });
    const res = await this.fetchImpl(
      `${this.baseUrl.replace(/\/+$/, '')}/api/v1/admin/tsdb/delete_series`,
      { method: 'POST', body, signal: AbortSignal.timeout(this.timeoutMs) },
    );
    if (!res.ok) {
      throw new Error(`VictoriaMetrics recusou o expurgo de séries (HTTP ${res.status})`);
    }
  }
}
