// Matriz de dependências permitidas entre pacotes internos (ARCHITECTURE.md §3.1).
// Um pacote novo só passa no lint depois de entrar aqui: a decisão de fronteira é explícita.
export const ALLOWED = {
  core: [],
  monitoring: ['core'],
  config: [],
  contracts: [],
  database: ['core', 'config'],
  audit: ['core', 'database'],
  auth: ['core', 'config', 'database', 'audit', 'contracts', 'notifications'],
  organizations: ['core', 'database', 'audit', 'auth', 'contracts', 'notifications'],
  entitlements: ['core', 'database', 'billing', 'contracts'],
  instances: ['core', 'database', 'audit', 'organizations', 'entitlements', 'contracts'],
  agents: [
    'core',
    'config',
    'database',
    'audit',
    'organizations',
    'instances',
    'entitlements',
    'contracts',
  ],
  telemetry: ['core', 'config', 'database', 'agents', 'instances', 'entitlements', 'contracts'],
  diagnostics: ['core', 'database', 'instances', 'telemetry', 'audit', 'contracts'],
  intelligence: ['core', 'database', 'diagnostics', 'telemetry', 'contracts'],
  'ai-advisor': ['core', 'config', 'database', 'diagnostics', 'entitlements', 'audit', 'contracts'],
  payments: ['core', 'config', 'database', 'audit', 'contracts'],
  billing: ['core', 'database', 'audit', 'payments', 'contracts'],
  onboarding: [
    'core',
    'database',
    'organizations',
    'agents',
    'instances',
    'telemetry',
    'contracts',
  ],
  notifications: ['core', 'config', 'database', 'contracts', 'audit', 'entitlements'],
  panels: ['core', 'database', 'entitlements', 'audit', 'contracts'],
  ui: ['contracts'],
};

export const SCOPE = '@advisor/';
