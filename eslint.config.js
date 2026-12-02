import globals from 'globals';
import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';

export default [
  js.configs.recommended,
  {
    // TypeScript files - backend
    files: ['src/**/*.ts', 'server.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parser: tsparser,
      parserOptions: {
        project: './tsconfig.json'
      },
      globals: {
        ...globals.node
      }
    },
    plugins: {
      '@typescript-eslint': tseslint
    },
    rules: {
      // Disable JS rules that conflict with TS
      'no-unused-vars': 'off',
      'no-undef': 'off', // TypeScript handles this
      
      // TypeScript-specific rules
      '@typescript-eslint/no-unused-vars': ['warn', { 
        'argsIgnorePattern': '^_',
        'varsIgnorePattern': '^_',
        'caughtErrorsIgnorePattern': '^_'
      }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-explicit-any': 'warn',
      
      // Code quality
      'no-unreachable': 'error',
      'no-constant-condition': 'warn',
      'no-console': 'off',
      'prefer-const': 'warn',
      'no-var': 'error',
      'eqeqeq': ['warn', 'always'],
      
      // Style
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { 'avoidEscape': true }]
    }
  },
  {
    // Session overview is read only (spec-session-overview, Invariant 1, O10):
    // the collector and the route may not import or call any write path.
    files: ['src/session-overview-io.ts', 'src/session-overview.ts', 'src/routes/overview.ts', 'src/overview-fanout.ts', 'src/overview-service.ts', 'src/overview-tool.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['**/session-history-rotation*', './session-history-rotation*', '../session-history-rotation*'], message: 'Overview is read only: no history rotation.' },
          { group: ['**/activity-version*', './activity-version*', '../activity-version*'], message: 'Overview is read only: no activityVersion.' },
          { group: ['**/unobserved-tracker*', './unobserved-tracker*', '../unobserved-tracker*'], message: 'Overview is read only: no unobserved tracker.' },
          { group: ['**/wake-runtime*', './wake-runtime*', '../wake-runtime*', '**/wake-manager*', './wake-manager*', '../wake-manager*'], message: 'Overview is read only: read wakes from meta.' },
          { group: ['**/session-messages*', './session-messages*', '../session-messages*', './routes/session-messages*'], message: 'Overview is read only: no dispatch.' },
          { group: ['**/session-auto-repair*', './session-auto-repair*', '../session-auto-repair*'], message: 'Overview is read only: no repair.' },
          {
            group: ['**/peer-store*', './peer-store*', '../peer-store*', '**/storage', './storage.js', '../storage.js'],
            importNames: ['recordPeerIdentity', 'writeStored', 'setPeers', 'mergePeers', 'addPeer', 'removePeer'],
            message: 'Overview is read only: no peer registry writes.',
          },
          {
            group: ['**/storage*', './storage*', '../storage*', '**/session-meta-store*', './session-meta-store*', '../session-meta-store*'],
            importNames: ['updateSessionMeta', 'ensureSessionMeta', 'setSessionMeta', 'markSessionObserved', 'markSessionIdle', 'setSessionIntent', 'setSessionOrder'],
            message: 'Overview is read only: use readSessionMeta/getSessionMeta.',
          },
        ],
      }],
      'no-restricted-syntax': ['error',
        {
          selector: 'MemberExpression[property.name=/^(resume|getHistory|getEvents|dispatchMessage|updateSessionMeta|ensureSessionMeta|setSessionMeta|markIdle|markObserved|bump|send|sendAndWait)$/]',
          message: 'Overview is read only: no resume, history, SDK, dispatch or write calls.',
        },
        {
          selector: 'CallExpression[callee.name=/^(dispatchMessage|updateSessionMeta|ensureSessionMeta|setSessionMeta|repairSessionEvents)$/]',
          message: 'Overview is read only: no dispatch or meta writes.',
        },
      ],
    },
  },
  {
    // TypeScript files - tests
    files: ['tests/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parser: tsparser,
      parserOptions: {
        project: './tsconfig.json'
      },
      globals: {
        ...globals.node,
        // Vitest globals
        describe: 'readonly',
        it: 'readonly',
        expect: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        beforeAll: 'readonly',
        afterAll: 'readonly',
        vi: 'readonly',
        test: 'readonly'
      }
    },
    plugins: {
      '@typescript-eslint': tseslint
    },
    rules: {
      'no-unused-vars': 'off',
      'no-undef': 'off',
      
      '@typescript-eslint/no-unused-vars': ['warn', { 
        'argsIgnorePattern': '^_',
        'varsIgnorePattern': '^_',
        'caughtErrorsIgnorePattern': '^_'
      }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-explicit-any': 'off', // Allow any in tests for mocking
      
      'no-unreachable': 'error',
      'prefer-const': 'warn',
      'no-var': 'error',
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { 'avoidEscape': true }]
    }
  },
  {
    // TypeScript files - frontend
    files: ['public/ts/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parser: tsparser,
      parserOptions: {
        project: './tsconfig.frontend.json'
      },
      globals: {
        ...globals.browser,
        marked: 'readonly',
        DOMPurify: 'readonly',
        hljs: 'readonly',
        mermaid: 'readonly'
      }
    },
    plugins: {
      '@typescript-eslint': tseslint
    },
    rules: {
      'no-unused-vars': 'off',
      'no-undef': 'off',
      
      '@typescript-eslint/no-unused-vars': ['warn', { 
        'argsIgnorePattern': '^_',
        'varsIgnorePattern': '^_',
        'caughtErrorsIgnorePattern': '^_'
      }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-explicit-any': 'warn',
      
      'no-unreachable': 'error',
      'no-constant-condition': 'warn',
      'no-console': 'off',
      'prefer-const': 'warn',
      'no-var': 'error',
      'eqeqeq': ['warn', 'always'],
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { 'avoidEscape': true }]
    }
  },
  {
    // Plain JavaScript files
    files: ['**/*.js', '**/*.mjs'],
    ignores: ['eslint.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser
      }
    },
    rules: {
      'no-unused-vars': ['warn', { 
        'argsIgnorePattern': '^_',
        'varsIgnorePattern': '^_'
      }],
      'no-unreachable': 'error',
      'prefer-const': 'warn',
      'no-var': 'error',
      'semi': ['warn', 'always'],
      'quotes': ['warn', 'single', { 'avoidEscape': true }]
    }
  },
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      // Generated by vitest --coverage. Linting it is pure waste, lets istanbul's
      // vendored assets fail --max-warnings 0 for reasons unrelated to our code,
      // and races the test phase, which rewrites this directory while lint reads it.
      'coverage/**',
      'public/*.min.js',
      'public/bundle.js',
      'public/bundle.js.map',
      'public/portal-pager.js',
      'public/portal-pager.js.map',
      'public/pager-filter.js',
      'public/pager-filter.js.map',
      'public/attention.js',
      'public/attention.js.map',
      'applets/**',
      'tests/api.test.ts' // Integration test using node:test, not vitest
    ]
  }
];
