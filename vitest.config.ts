import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@parikshahub/contracts': path.resolve(rootDir, 'shared/contracts/src/index.ts'),
      '@parikshahub/config': path.resolve(rootDir, 'shared/config/src/index.ts'),
      '@parikshahub/messaging': path.resolve(rootDir, 'shared/messaging/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    fileParallelism: false,
  },
});
