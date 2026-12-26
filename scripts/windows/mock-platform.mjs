// Plataforma falsa para o teste do instalador Windows (scripts/windows/install-e2e.ps1): serve o
// install.ps1 e a árvore de releases do layout, registra o agente e conta os heartbeats. Só escuta em
// 127.0.0.1, não confere assinatura HMAC e não serve para mais nada.
//   node scripts/windows/mock-platform.mjs <saída do layout> <porta>
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve, sep } from 'node:path';

const root = resolve(process.argv[2]);
const port = Number(process.argv[3]);
const state = { enroll: null, heartbeats: 0, lastHeartbeat: null };
const agentId = randomUUID();

createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const file = (p) => {
      const full = resolve(root, `.${p}`);
      if (!full.startsWith(root + sep)) return json(404, {});
      try {
        const body = readFileSync(full);
        res.writeHead(200, {
          'content-type': p.endsWith('.ps1')
            ? 'text/plain; charset=utf-8'
            : 'application/octet-stream',
        });
        res.end(body);
      } catch {
        json(404, {});
      }
    };
    if (path === '/estado') return json(200, state);
    if (path === '/agent/install.ps1') return file('/install.ps1');
    if (path.startsWith('/releases/')) return file(path);
    if (path === '/agent/v1/enroll') {
      state.enroll = JSON.parse(Buffer.concat(chunks).toString()).agent;
      return json(201, {
        schemaVersion: 1,
        agentId,
        credential: { type: 'secret', secret: 'A'.repeat(43) },
        heartbeatIntervalSeconds: 30,
      });
    }
    if (path === '/agent/v1/heartbeat') {
      state.heartbeats += 1;
      state.lastHeartbeat = JSON.parse(Buffer.concat(chunks).toString());
      return json(200, {
        schemaVersion: 1,
        serverTime: new Date().toISOString(),
        configVersion: '1',
        heartbeatIntervalSeconds: 30,
      });
    }
    return json(404, {});
  });
}).listen(port, '127.0.0.1', () => console.log(`plataforma falsa em ${join(root)} porta ${port}`));
