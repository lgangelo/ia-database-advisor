import type { RuleSet } from '../engine';
import { db010 } from './db-010';

export { db010 };

/**
 * Conjunto padrão. A versão sobe quando uma regra entra, sai ou muda de versão,
 * para o worker saber com que regras um finding foi produzido.
 */
export const DEFAULT_RULE_SET: RuleSet = {
  version: 1,
  rules: [db010],
};
