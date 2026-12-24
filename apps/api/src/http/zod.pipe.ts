import type { PipeTransform } from '@nestjs/common';
import type { z } from 'zod';

/** Valida e normaliza o corpo com o schema do @advisor/contracts. ZodError vira 400 no ProblemFilter. */
export class ZodPipe<S extends z.ZodType> implements PipeTransform<unknown, z.infer<S>> {
  /** Público: o gerador do OpenAPI lê daqui o schema de corpo e de query (T-116). */
  constructor(readonly schema: S) {}

  transform(value: unknown): z.infer<S> {
    return this.schema.parse(value);
  }
}
