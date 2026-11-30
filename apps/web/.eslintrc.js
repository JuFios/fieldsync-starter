/**
 * Next.js rules for the web app. The repository's lint also runs from the repository root, so the
 * app's directory is named explicitly (Next.js "ESLint", "Specifying a root directory within a
 * monorepo"); otherwise the plugin looks for the app's pages in the working directory.
 */
module.exports = {
  extends: 'next/core-web-vitals',
  settings: { next: { rootDir: `${__dirname}/` } },
};
