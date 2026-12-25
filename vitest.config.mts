import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    // package.json の imports は dist/ を指すため、テストでは src/ に解決する
    alias: [
      {
        find: /^#\//,
        replacement: fileURLToPath(new URL('src/', import.meta.url)),
      },
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      include: ['src/**/*.ts'],
      // 配線のみのエントリーポイント (import するとクローラーが起動する)
      exclude: ['src/main.ts'],
      thresholds: { lines: 80, branches: 80, functions: 80, statements: 80 },
    },
  },
})
