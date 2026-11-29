import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node26',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  skipNodeModulesBundle: true,
  noExternal: [
    /^#/,
    /^livesync(?:\/|$)/,
    /^minimatch$/,
    /^brace-expansion$/,
    /^balanced-match$/,
  ],
})
