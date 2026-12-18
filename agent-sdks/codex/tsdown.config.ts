import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  deps: { neverBundle: ['@openai/codex-sdk', /^@mastra\/core(\/|$)/, 'yaml'] },
  dts: true,
  clean: true,
  fixedExtension: false,
  sourcemap: false,
});
