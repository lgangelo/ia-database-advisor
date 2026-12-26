import { createCipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  agentStatus,
  AgentsService,
  type AgentsServiceDeps,
  buildInstallCommands,
  CredentialCipher,
  CredentialKeyUnavailableError,
  generateAgentSecret,
  generateEnrollmentToken,
  installerStatus,
  isSecureOrLocalUrl,
  MemoryNonceStore,
  nonceKey,
  secretFingerprint,
  sha256Hex,
  signAgentRequest,
  signaturesMatch,
} from './index';

const require = createRequire(__filename);
const contractsDir = join(require.resolve('@advisor/contracts/package.json'), '..');
const vectors = JSON.parse(
  readFileSync(join(contractsDir, 'fixtures/agent/hmac/v1-vectors.json'), 'utf8'),
) as {
  secret: string;
  vectors: {
    method: string;
    target: string;
    timestamp: string;
    nonce: string;
    bodyBase64: string;
    signature: string;
  }[];
};

describe('assinatura (mesmos vetores do agente Go)', () => {
  for (const v of vectors.vectors) {
    it(`${v.method} ${v.target}`, () => {
      const sig = signAgentRequest(vectors.secret, {
        ...v,
        bodySha256Hex: sha256Hex(Buffer.from(v.bodyBase64, 'base64')),
      });
      expect(sig).toBe(v.signature);
      expect(signaturesMatch(v.signature, sig)).toBe(true);
    });
  }

  it('comparação recusa tamanhos diferentes sem lançar', () => {
    expect(signaturesMatch('abc', 'abcd')).toBe(false);
    expect(signaturesMatch('abc', 'abd')).toBe(false);
  });
});

describe('credencial', () => {
  const key = randomBytes(32).toString('base64');

  it('tokens e segredos têm o formato do contrato e não se repetem', () => {
    expect(generateEnrollmentToken()).toMatch(/^aet_[A-Za-z0-9_-]{43}$/);
    expect(generateAgentSecret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateAgentSecret()).not.toBe(generateAgentSecret());
  });

  const ownerA = {
    organizationId: '0b0e0f50-0000-4000-8000-00000000000a',
    agentId: '0b0e0f50-0000-4000-8000-0000000000a1',
  };
  const ownerB = {
    organizationId: '0b0e0f50-0000-4000-8000-00000000000b',
    agentId: '0b0e0f50-0000-4000-8000-0000000000b1',
  };

  it('cifra e decifra (AES-256-GCM, formato v2); o texto cifrado não contém o segredo', () => {
    const cipher = new CredentialCipher({ 1: key }, 1);
    const secret = generateAgentSecret();
    const { ciphertext, keyVersion } = cipher.encrypt(secret, ownerA);
    expect(keyVersion).toBe(1);
    expect(ciphertext[0]).toBe(0x02);
    expect(ciphertext).toHaveLength(72);
    expect(ciphertext.toString('utf8')).not.toContain(secret);
    expect(cipher.decrypt(ciphertext, 1, ownerA)).toBe(secret);
  });

  it('organização e agente são dado associado: credencial copiada para outra linha não decifra', () => {
    const cipher = new CredentialCipher({ 1: key }, 1);
    const { ciphertext } = cipher.encrypt(generateAgentSecret(), ownerA);
    expect(() => cipher.decrypt(ciphertext, 1, ownerB)).toThrow();
    expect(() => cipher.decrypt(ciphertext, 1, { ...ownerA, agentId: ownerB.agentId })).toThrow();
    expect(() =>
      cipher.decrypt(ciphertext, 1, { ...ownerA, organizationId: ownerB.organizationId }),
    ).toThrow();
  });

  it('compatível: credencial no formato v1 (sem dado associado) ainda decifra', () => {
    const secret = generateAgentSecret();
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv);
    const ct = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
    const legacy = Buffer.concat([iv, c.getAuthTag(), ct]);
    expect(legacy).toHaveLength(71);
    const cipher = new CredentialCipher({ 1: key }, 1);
    expect(cipher.decrypt(legacy, 1, ownerA)).toBe(secret);
  });

  it('texto cifrado adulterado ou de tamanho estranho falha', () => {
    const cipher = new CredentialCipher({ 1: key }, 1);
    const { ciphertext } = cipher.encrypt(generateAgentSecret(), ownerA);
    const tampered = Buffer.from(ciphertext);
    tampered[tampered.length - 1]! ^= 0xff;
    expect(() => cipher.decrypt(tampered, 1, ownerA)).toThrow();
    expect(() => cipher.decrypt(ciphertext.subarray(0, 60), 1, ownerA)).toThrow(/formato/);
  });

  it('chave ausente é erro próprio (operação), não credencial inválida', () => {
    const cipher = new CredentialCipher({ 1: key }, 1);
    const { ciphertext } = cipher.encrypt(generateAgentSecret(), ownerA);
    expect(() => cipher.decrypt(ciphertext, 9, ownerA)).toThrow(CredentialKeyUnavailableError);
  });

  it('rotação: chave nova cifra, a antiga ainda decifra o que já existe', () => {
    const old = new CredentialCipher({ 1: key }, 1);
    const secret = generateAgentSecret();
    const stored = old.encrypt(secret, ownerA);
    const rotated = new CredentialCipher({ 1: key, 2: randomBytes(32).toString('base64') }, 2);
    expect(rotated.encrypt(secret, ownerA).keyVersion).toBe(2);
    expect(rotated.decrypt(stored.ciphertext, 1, ownerA)).toBe(secret);
  });

  it('recusa chave com tamanho errado', () => {
    expect(() => new CredentialCipher({ 1: randomBytes(16).toString('base64') }, 1)).toThrow(/32/);
  });

  it('fingerprint é estável e curto', () => {
    const s = generateAgentSecret();
    expect(secretFingerprint(s)).toBe(secretFingerprint(s));
    expect(secretFingerprint(s)).toMatch(/^[a-f0-9]{16}$/);
  });
});

describe('disponibilidade do instalador por sistema', () => {
  it('nada publicado: os dois indisponíveis, com o motivo', () => {
    const st = installerStatus({ linux: false, windows: false });
    expect(st.available).toBe(false);
    expect(st.platforms.linux.available).toBe(false);
    expect(st.platforms.windows.available).toBe(false);
    expect(st.message).toMatch(/versão assinada do agente ainda não foi publicada/);
  });

  it('release só Linux: Linux disponível, Windows ainda não publicado', () => {
    const st = installerStatus({ linux: true, windows: false });
    expect(st.available).toBe(true);
    expect(st.platforms.linux).toEqual({ available: true, message: expect.stringMatching(/root/) });
    expect(st.platforms.windows.available).toBe(false);
    expect(st.platforms.windows.message).toMatch(/Windows ainda não foi publicado.*Authenticode/);
    expect(st.message).toMatch(/Disponível para Linux/);
  });

  it('Windows de teste (D-24): disponível, marcado como teste e com o aviso', () => {
    const st = installerStatus({ linux: true, windows: true, windowsTest: true });
    expect(st.platforms.windows).toEqual({
      available: true,
      test: true,
      message: expect.stringMatching(/Versão de teste.*bloquear.*servidor de teste/),
    });
    expect(st.platforms.linux).not.toHaveProperty('test');
  });

  it('release completa: os dois disponíveis', () => {
    const st = installerStatus({ linux: true, windows: true });
    expect(st.available).toBe(true);
    expect(st.platforms.windows).toEqual({
      available: true,
      message: expect.stringMatching(/PowerShell/),
    });
  });
});

describe('comando de instalação (E09-18)', () => {
  const token = `aet_${'a'.repeat(43)}`;

  it('Linux e Windows com token e URL da plataforma', () => {
    const c = buildInstallCommands({
      installBaseUrl: 'https://get.exemplo.com.br/',
      apiUrl: 'https://app.exemplo.com.br',
      token,
    });
    expect(c.linux).toBe(
      `curl -fsSL https://get.exemplo.com.br/install.sh | sudo bash -s -- --token ${token} --url https://app.exemplo.com.br`,
    );
    expect(c.windows).toBe(
      `& ([scriptblock]::Create((irm https://get.exemplo.com.br/install.ps1))) -Token ${token} -Url https://app.exemplo.com.br`,
    );
  });

  it('recusa valores que poderiam injetar comando no terminal', () => {
    const ok = { installBaseUrl: 'https://get.x.com', apiUrl: 'https://app.x.com', token };
    expect(() => buildInstallCommands({ ...ok, token: 'aet_x; rm -rf /' })).toThrow();
    expect(() => buildInstallCommands({ ...ok, apiUrl: 'https://x.com/$(id)' })).toThrow();
    expect(() => buildInstallCommands({ ...ok, installBaseUrl: "https://x.com' |" })).toThrow();
  });

  it('http só para localhost e *.localhost (por rede, um intermediário trocaria o script)', () => {
    const ok = { installBaseUrl: 'https://get.x.com', apiUrl: 'https://app.x.com', token };
    expect(() => buildInstallCommands({ ...ok, installBaseUrl: 'http://get.x.com' })).toThrow(
      /https/,
    );
    expect(() => buildInstallCommands({ ...ok, apiUrl: 'http://app.x.com' })).toThrow(/https/);
    expect(() =>
      buildInstallCommands({ ...ok, installBaseUrl: 'http://evil.com#.localhost' }),
    ).toThrow();
    expect(
      buildInstallCommands({
        installBaseUrl: 'http://app.localhost',
        apiUrl: 'http://localhost:3000',
        token,
      }).linux,
    ).toContain('curl -fsSL http://app.localhost/install.sh');
  });
});

describe('isSecureOrLocalUrl', () => {
  it('https sempre; http só com host localhost ou *.localhost de verdade', () => {
    for (const u of ['https://a.com', 'http://localhost:3000', 'http://app.localhost/x'])
      expect(isSecureOrLocalUrl(u), u).toBe(true);
    for (const u of [
      'http://a.com',
      'http://evil.com?.localhost',
      'http://localhost.evil.com',
      'http://x.localhost@evil.com',
      'ftp://localhost',
      'nao é url',
    ])
      expect(isSecureOrLocalUrl(u), u).toBe(false);
  });
});

describe('status do agente', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const ago = (s: number) => new Date(now.getTime() - s * 1000);

  it('pendente, online, offline e revogado', () => {
    const base = { revoked_at: null, enrolled_at: null, last_heartbeat_at: null };
    expect(agentStatus(base, now, 30)).toBe('pending_install');
    expect(agentStatus({ ...base, enrolled_at: ago(10) }, now, 30)).toBe('online');
    expect(
      agentStatus({ ...base, enrolled_at: ago(600), last_heartbeat_at: ago(90) }, now, 30),
    ).toBe('online');
    expect(
      agentStatus({ ...base, enrolled_at: ago(600), last_heartbeat_at: ago(91) }, now, 30),
    ).toBe('offline');
    expect(agentStatus({ ...base, enrolled_at: ago(10), revoked_at: ago(1) }, now, 30)).toBe(
      'revoked',
    );
  });
});

describe('nonces', () => {
  it('o mesmo nonce só vale uma vez dentro do TTL; a chave tem o prefixo da organização', async () => {
    let t = 0;
    const store = new MemoryNonceStore(() => t);
    const key = nonceKey('org', 'agente', 'nonce-123');
    expect(key).toBe('adv:org:agent-nonce:agente:nonce-123');
    expect(await store.claim(key, 600)).toBe(true);
    expect(await store.claim(key, 600)).toBe(false);
    t = 601_000;
    expect(await store.claim(key, 600)).toBe(true);
  });
});

describe('listagem com filtro explícito de organização', () => {
  it('a consulta filtra organization_id além do RLS', async () => {
    const sql: { text: string; params: unknown[] }[] = [];
    const client = {
      query: async (text: string, params: unknown[] = []) => {
        sql.push({ text, params });
        return { rows: [] };
      },
      release: () => undefined,
    };
    const ORG = '0193f6c2-0000-7000-8000-00000000000a';
    const service = new AgentsService({
      pool: { connect: async () => client },
      clock: { now: () => new Date('2026-12-21T12:00:00Z') },
    } as unknown as AgentsServiceDeps);
    await expect(service.list(ORG)).resolves.toEqual([]);
    const q = sql.find((s) => s.text.includes('FROM agents a'))!;
    expect(q.text).toMatch(/a\.organization_id = \$2/);
    expect(q.params[1]).toBe(ORG);
  });
});
