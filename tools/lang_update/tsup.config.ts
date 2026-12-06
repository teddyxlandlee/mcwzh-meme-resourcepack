import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/server/index.ts' },
  outDir: 'dist/server',
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  bundle: true,
  splitting: false,
  clean: true,
  sourcemap: true,
  dts: false,
  // 保留 node: 前缀，否则 node:sqlite 会被改写成不存在的裸包名 sqlite。
  removeNodeProtocol: false,
});
