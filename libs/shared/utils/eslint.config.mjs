import nx from '@nx/eslint-plugin'
import baseConfig, {
  reactHooksRuleLevels,
  reactJsxRules,
  reactVersionSettings,
  unusedVarsRule,
} from '../../../eslint.config.mjs'

export default [
  ...baseConfig,
  ...nx.configs['flat/react'],
  reactJsxRules,
  reactVersionSettings,
  reactHooksRuleLevels,
  unusedVarsRule,
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    // Override or add rules here
    rules: {},
  },
]
