/**
 * Component tests (React Testing Library in jsdom). The app's TypeScript is compiled by ts-jest with
 * the JSX transform React 18 uses; Next.js compiles it with SWC for the build.
 *
 * @type {import('jest').Config}
 */
module.exports = {
  testEnvironment: 'jsdom',
  testRegex: 'test/.*\\.test\\.tsx?$',
  moduleFileExtensions: ['ts', 'tsx', 'js', 'json'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: { jsx: 'react-jsx', module: 'commonjs', moduleResolution: 'node' } }],
  },
  setupFiles: ['<rootDir>/test/environment.ts'],
  setupFilesAfterEnv: ['<rootDir>/test/setup.ts'],
  reporters: ['default', ['@fieldsync/test-kit/dist/reporter', { label: 'web' }]],
};
