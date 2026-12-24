import nx from '@nx/eslint-plugin'
import { createRequire } from 'node:module'
import jsxA11yPlugin from 'eslint-plugin-jsx-a11y'
import reactPlugin from 'eslint-plugin-react'
import reactHooksPlugin from 'eslint-plugin-react-hooks'

// Unused code is an error, not a warning: a warning never fails `nx run-many -t lint`, so unused
// imports, locals and dead destructures reached CI (and Sonar) instead of failing at the desk.
// Prefix a name with `_` to keep it deliberately (a required callback parameter, a caught error you
// do not read, a skipped tuple element); a property dropped with a rest sibling
// (`const { password, ...safe } = user`) is allowed. `nx.configs['flat/react']` sets its own,
// looser level for this rule, so every React lint config spreads this after it.
export const unusedVarsRule = {
  files: [
    '**/*.ts',
    '**/*.cts',
    '**/*.mts',
    '**/*.tsx',
    '**/*.js',
    '**/*.cjs',
    '**/*.mjs',
    '**/*.jsx',
  ],
  rules: {
    '@typescript-eslint/no-unused-vars': [
      'error',
      {
        args: 'after-used',
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'all',
        caughtErrorsIgnorePattern: '^_',
        destructuredArrayIgnorePattern: '^_',
        ignoreRestSiblings: true,
      },
    ],
  },
}

// Browser storage only through `safeLocalStorage` / `safeSessionStorage` (@nestled-template/shared/utils).
// Where storage is blocked (Safari with "Block All Cookies", some in-app browsers), merely reading
// `localStorage` or `sessionStorage` throws "SecurityError: The operation is insecure.", and
// `typeof localStorage` does not protect, because the property getter itself throws. One unguarded
// read in code that runs on every page takes the page down to the root error boundary.
// The helper itself, and tests that stub or inspect storage, are exempt. The data-browser library is
// published on its own and cannot import the helper; its one storage module guards every access.
// `nx.configs['flat/react']` sets its own `no-restricted-globals` list, which replaces this one, so every
// React lint config spreads `reactBrowserStorageRule` after it: the same rule, with Nx's list kept.
const browserStorageMessage =
  'Use safeLocalStorage / safeSessionStorage from @nestled-template/shared/utils: reading browser storage throws where it is blocked.'
const restrictedStorageGlobals = [
  { name: 'localStorage', message: browserStorageMessage },
  { name: 'sessionStorage', message: browserStorageMessage },
]
export const browserStorageRule = {
  files: [
    '**/*.ts',
    '**/*.cts',
    '**/*.mts',
    '**/*.tsx',
    '**/*.js',
    '**/*.cjs',
    '**/*.mjs',
    '**/*.jsx',
  ],
  ignores: [
    '**/safe-storage.ts',
    '**/*.spec.{ts,tsx,js,jsx,mts,cts}',
    '**/*.test.{ts,tsx,js,jsx,mts,cts}',
    '**/test-setup.{ts,tsx}',
    '**/tests/**',
    '**/src/lib/utils/secure-storage.ts',
  ],
  rules: {
    'no-restricted-globals': ['error', ...restrictedStorageGlobals],
    'no-restricted-properties': [
      'error',
      ...['window', 'globalThis', 'self', 'parent', 'top', 'frames'].flatMap(object => [
        { object, property: 'localStorage', message: browserStorageMessage },
        { object, property: 'sessionStorage', message: browserStorageMessage },
      ]),
    ],
  },
}

const nxReactRestrictedGlobals =
  nx.configs['flat/react']
    .map(config => config.rules?.['no-restricted-globals'])
    .find(Boolean)
    ?.slice(1) ?? []
export const reactBrowserStorageRule = {
  ...browserStorageRule,
  rules: {
    ...browserStorageRule.rules,
    'no-restricted-globals': ['error', ...nxReactRestrictedGlobals, ...restrictedStorageGlobals],
  },
}

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    ignores: [
      '**/dist',
      // Coverage reports (lcov-report/ ships its own JS), wherever a project writes them.
      '**/coverage',
      '**/vite.config.*.timestamp*',
      '**/vitest.config.*.timestamp*',
      '**/build',
      '**/.react-router',
    ],
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allowCircularSelfDependency: true,
          allow: [String.raw`^.*/eslint(\.base)?\.config\.[cm]?[jt]s$`],
          depConstraints: [
            {
              sourceTag: '*',
              onlyDependOnLibsWithTags: ['*'],
            },
          ],
        },
      ],
    },
  },
  {
    files: ['libs/api/**/*.ts', 'apps/api/src/**/*.ts'],
    ignores: ['libs/api/generated-crud/**/*.ts', 'apps/api/src/app.module.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/api/generated-crud/**'],
              message:
                'Handwritten APIs must never compose generated CRUD. Define an explicit input and Prisma query instead.',
            },
            {
              group: ['**/api/core/helpers', '**/api/core/helpers/**'],
              message:
                'The legacy recursive selection compiler was removed. Build an explicit Prisma select instead.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      '**/*.ts',
      '**/*.tsx',
      '**/*.cts',
      '**/*.mts',
      '**/*.js',
      '**/*.jsx',
      '**/*.cjs',
      '**/*.mjs',
    ],
    // Override or add rules here
    rules: {},
  },
  unusedVarsRule,
  browserStorageRule,
  {
    files: ['apps/web/tests/**/*.spec.ts', 'apps/web/tests/**/*.spec.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
]

// The React, React hooks and accessibility rules nx.configs['flat/react'] applied before Nx 24.1. From 24.1 the
// preset applies them only on ESLint 9 or older, since eslint-plugin-react and eslint-plugin-jsx-a11y
// have no ESLint 10 release; both still lint correctly here. The same rules and levels as Nx 24.0.
// Every React lint config spreads this after `nx.configs['flat/react']`, before `reactVersionSettings`.
export const reactJsxRules = {
  files: [
    '**/*.ts',
    '**/*.cts',
    '**/*.mts',
    '**/*.tsx',
    '**/*.js',
    '**/*.cjs',
    '**/*.mjs',
    '**/*.jsx',
  ],
  plugins: { 'jsx-a11y': jsxA11yPlugin, react: reactPlugin },
  rules: {
    // Nx 24.0 applied react-hooks' whole recommended set, React Compiler rules included.
    ...reactHooksPlugin.configs.recommended.rules,
    'react/forbid-foreign-prop-types': ['warn', { allowInPropTypes: true }],
    'react/jsx-no-comment-textnodes': 'warn',
    'react/jsx-no-duplicate-props': 'warn',
    'react/jsx-no-target-blank': 'warn',
    'react/jsx-no-undef': 'error',
    'react/jsx-pascal-case': ['warn', { allowAllCaps: true, ignore: [] }],
    'react/jsx-uses-vars': 'warn',
    'react/no-danger-with-children': 'warn',
    'react/no-direct-mutation-state': 'warn',
    'react/no-is-mounted': 'warn',
    'react/no-typos': 'error',
    'react/jsx-uses-react': 'off',
    'react/react-in-jsx-scope': 'off',
    'react/require-render-return': 'error',
    'react/style-prop-object': 'warn',
    'react/jsx-no-useless-fragment': 'warn',
    'jsx-a11y/accessible-emoji': 'warn',
    'jsx-a11y/alt-text': 'warn',
    'jsx-a11y/anchor-has-content': 'warn',
    'jsx-a11y/anchor-is-valid': ['warn', { aspects: ['noHref', 'invalidHref'] }],
    'jsx-a11y/aria-activedescendant-has-tabindex': 'warn',
    'jsx-a11y/aria-props': 'warn',
    'jsx-a11y/aria-proptypes': 'warn',
    'jsx-a11y/aria-role': 'warn',
    'jsx-a11y/aria-unsupported-elements': 'warn',
    'jsx-a11y/heading-has-content': 'warn',
    'jsx-a11y/iframe-has-title': 'warn',
    'jsx-a11y/img-redundant-alt': 'warn',
    'jsx-a11y/no-access-key': 'warn',
    'jsx-a11y/no-distracting-elements': 'warn',
    'jsx-a11y/no-redundant-roles': 'warn',
    'jsx-a11y/role-has-required-aria-props': 'warn',
    'jsx-a11y/role-supports-aria-props': 'warn',
    'jsx-a11y/scope': 'warn',
  },
}

// eslint-plugin-react (through `nx.configs['flat/react']`) sets `react.version: 'detect'`, and its
// detection calls `context.getFilename()`, which ESLint 10 removed: every React lint crashes with
// "contextOrFilename.getFilename is not a function". Naming the installed version skips detection.
// Spread this after `nx.configs['flat/react']`. Remove it once eslint-plugin-react supports ESLint 10.
export const reactVersionSettings = {
  settings: { react: { version: createRequire(import.meta.url)('react/package.json').version } },
}

// eslint-plugin-react-hooks v7's `recommended` set (through `nx.configs['flat/react']`) leaves
// `incompatible-library` and `unsupported-syntax` at warn. Every react-hooks v7 rule is an error in
// this workspace (`exhaustive-deps` stays a warning), so this raises those two. Spread it after
// `reactVersionSettings` in every React lint config. The files match the ones the plugin is
// registered for in `flat/react`.
export const reactHooksRuleLevels = {
  files: [
    '**/*.ts',
    '**/*.cts',
    '**/*.mts',
    '**/*.tsx',
    '**/*.js',
    '**/*.cjs',
    '**/*.mjs',
    '**/*.jsx',
  ],
  rules: {
    'react-hooks/incompatible-library': 'error',
    'react-hooks/unsupported-syntax': 'error',
  },
}
