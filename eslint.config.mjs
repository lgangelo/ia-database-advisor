// Configuração ESLint compartilhada (flat config).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/.next/**', '**/coverage/**', '**/node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      // Pacotes se importam pelo nome (@advisor/x), nunca por caminho relativo entre pastas.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/packages/*', '**/apps/*', '../../*'],
              message: 'Importe outros pacotes pelo nome (@advisor/...), não por caminho relativo.',
            },
          ],
        },
      ],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-console': 'error',
    },
  },
);
