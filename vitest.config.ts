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
export default mergeConfig(viteConfig, defineConfig({ test: { css: true } }));
