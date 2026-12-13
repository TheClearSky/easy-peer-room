import { defineConfig } from 'vitest/config';
import dts from 'vite-plugin-dts';

// Library build, ES + CJS. Declarations are emitted per source file (not
// rolled). Entries: `.` (framework-free core) and `./react` (hooks).
// Everything the package depends on stays external — so a consumer's single
// React / zod is the one used, and Trystero stays a dynamic import that loads
// only when a room is joined.
export default defineConfig({
  plugins: [dts({ tsconfigPath: './tsconfig.json', exclude: ['src/**/*.test.ts', 'src/__tests__/**'] })],
  build: {
    lib: {
      entry: { index: 'src/index.ts', react: 'src/react/index.ts' },
      formats: ['es', 'cjs'],
      fileName: (format, entryName) => `${entryName}.${format === 'es' ? 'js' : 'cjs'}`,
    },
    rollupOptions: {
      external: ['react', 'react/jsx-runtime', 'zod', /^zod\//, 'trystero', /^trystero\//, /^@trystero-p2p\//, /^@noble\//],
    },
    sourcemap: false,
    emptyOutDir: true,
  },
  test: {
    environment: 'node',
  },
});
