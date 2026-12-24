import js from '@eslint/js'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      // stdout is the MCP STDIO channel: all diagnostics must go through the logger (stderr).
      'no-console': 'error',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['assets/**/*.js'],
    languageOptions: { globals: Object.fromEntries(['document', 'location', 'fetch', 'addEventListener', 'setInterval', 'innerWidth', 'URLSearchParams', 'alert', 'scrollTo', 'localStorage', 'ResizeObserver', 'Blob', 'URL', 'clearTimeout', 'setTimeout', 'window', 'history'].map((g) => [g, 'readonly'])) },
  },
  {
    files: ['test/**/*.ts', 'scripts/**/*.ts', 'src/auth/auth-cli.ts'],
    rules: { 'no-console': 'off', '@typescript-eslint/no-explicit-any': 'off' },
  },
)
