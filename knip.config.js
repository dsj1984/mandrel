import { listInvokedClis } from './scripts/lib/knip-entry-sync.js';

// The trailing `!` marks a pattern as production-relevant. `knip --production`
// negates every pattern without it, so test globs deliberately lack it.
export default {
  entry: [
    // Every top-level command something runs. Computed, so adding or deleting
    // one needs no edit here.
    ...listInvokedClis({ repoRoot: import.meta.dirname }).map(
      (cli) => `.agents/scripts/${cli}!`,
    ),
    'bin/*.js!',
    'lib/cli/*.js!',
    'lib/migrations/index.js!',
    // `mandrel init` imports it by a path computed inside the project.
    '.agents/scripts/lib/onboard/init-tail.js!',
    '.agents/scripts/lib/orchestration/single-story-close/runner.js!',
    '.agents/scripts/lib/baselines/duplication-scan-child.js!',
    'scripts/*.js!',
    'tests/**/*.{js,mjs,cjs}',
    '.agents/scripts/**/__tests__/**/*.test.js',
    'lib/**/__tests__/**/*.test.js',
    '.agents/scripts/**/__tests__/fixtures/**/*.js',
    '*.config.{js,mjs,cjs}',
    '.husky/**',
  ],
  project: [
    'bin/**/*.js!',
    'lib/**/*.js!',
    '.agents/scripts/**/*.js!',
    'scripts/**/*.js!',
    'tests/**/*.{js,mjs,cjs}',
  ],
  ignore: [
    // Generated Ajv code: its export shape is the generator's, not ours.
    '.agents/scripts/lib/generated/**',
  ],
  ignoreDependencies: [
    // Required by the complexity metric packages, which do not declare it.
    'babel-runtime',
    // Optional peer, loaded by a computed name in `check-gherkin-corpus.js`.
    '@cucumber/gherkin',
    // Optional peer, loaded through `createRequire` in `duplication-scanner.js`.
    'jscpd',
  ],
  rules: {
    files: 'error',
    duplicates: 'off',
    dependencies: 'error',
    devDependencies: 'error',
    binaries: 'off',
    unlisted: 'off',
    unresolved: 'off',
    exports: 'error',
    types: 'error',
    nsExports: 'off',
    nsTypes: 'off',
    enumMembers: 'error',
  },
};
