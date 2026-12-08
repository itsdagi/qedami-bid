import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', '**/.turbo/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.jest },
      parserOptions: { ecmaVersion: 2023, sourceType: 'module' },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/explicit-member-accessibility': 'off',
      'no-console': ['warn', { allow: ['error', 'warn'] }],
    },
  },
  {
    // Entry points and scripts talk to the operator through the console on purpose.
    files: ['**/main.ts', '**/cron.ts', '**/openapi.ts', '**/prisma/seed.ts', '**/*.spec.ts'],
    rules: { 'no-console': 'off', '@typescript-eslint/no-unused-vars': 'off' },
  },
);
