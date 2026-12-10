import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

/**
 * Tests run against the app's own Vite config, so JSX and the classic-bundle
 * plugin behave the same way they do in a build.
 *
 * `css: true` is here for one test: the shell's colour rule reads its
 * stylesheets and components as text. Vitest answers a CSS import with an empty
 * string unless CSS is processed, and an empty stylesheet would make that rule
 * pass without looking at anything.
 */
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      css: true,
      // Without this, Vitest's default glob also collects the locally
      // installed agent skills and their own suites.
      include: ['src/**/*.test.{ts,tsx}', 'service/**/*.test.mjs', 'tests/**/*.test.ts'],
      exclude: ['**/node_modules/**', '.agents/**', '.claude/**', '.hermes/**', 'dist/**'],
      // The service suite boots a real HTTP server and a temp database per
      // test. Five seconds is enough on an idle machine and is a coin flip
      // when another build is running, which showed up as unrelated assertion
      // failures. A slow test is a slow test; it is not a wrong answer.
      testTimeout: 30_000,
      hookTimeout: 30_000,
      // Bound the parallel file runners so the suite cannot starve itself on
      // a busy host. Four keeps the wall time near half a minute on this box.
      maxWorkers: 4,
    },
  }),
);
