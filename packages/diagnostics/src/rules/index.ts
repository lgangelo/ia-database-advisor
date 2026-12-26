import type { RuleSet } from '../engine';
import { db001 } from './db-001';
import { db002 } from './db-002';
import { db003 } from './db-003';
import { db004 } from './db-004';
import { db005 } from './db-005';
import { db006 } from './db-006';
import { db007 } from './db-007';
import { db008 } from './db-008';
import { db009 } from './db-009';
import { db010 } from './db-010';
import { db012 } from './db-012';
import { db013 } from './db-013';
import { db014 } from './db-014';
import { db015 } from './db-015';
import { db016 } from './db-016';
import { db017 } from './db-017';
import { db018 } from './db-018';

export {
  db001,
  db002,
  db003,
  db004,
  db005,
  db006,
  db007,
  db008,
  db009,
  db010,
  db012,
  db013,
  db014,
  db015,
  db016,
  db017,
  db018,
};

/**
 * Conjunto padrão. A versão sobe quando uma regra entra, sai ou muda de versão,
 * para o worker saber com que regras um finding foi produzido.
 */
export const DEFAULT_RULE_SET: RuleSet = {
  version: 25,
  rules: [
    db001,
    db002,
    db003,
    db004,
    db005,
    db006,
    db007,
    db008,
    db009,
    db010,
    db012,
    db013,
    db014,
    db015,
    db016,
    db017,
    db018,
  ],
};
