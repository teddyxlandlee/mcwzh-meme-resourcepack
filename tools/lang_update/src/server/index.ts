import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildApp } from './app';
import { loadConfig } from './config';
import { openDatabase } from './db/database';
import { migrate } from './db/migrate';
import { ensureDir, resetDir } from './lib/paths';
import { buildServices } from './services';

function openBrowser(url: string): void {
  const platform = process.platform;
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // 无图形环境时静默失败
    });
    child.unref();
  } catch {
    // 忽略
  }
}

async function main(): Promise<void> {
  const config = loadConfig();

  ensureDir(config.dataDir);
  ensureDir(config.cacheDir);
  ensureDir(config.baselinesDir);
  resetDir(config.tmpDir);

  const db = openDatabase(config.dbPath);
  const applied = migrate(db);
  const services = buildServices(db, config);

  const imported = services.glossary.syncSnapshotOnStartup();
  const interrupted = services.runner.recoverInterrupted();

  const app = await buildApp({ db, config, services });
  await app.listen({ host: config.host, port: config.port });

  const url = `http://${config.host}:${config.port}`;
  const lines = [
    '语言更新工作台（里程碑 1）已启动',
    `  地址：${url}`,
    `  仓库根：${config.repoRoot}`,
    `  数据目录：${config.dataDir}`,
    `  术语快照：${config.glossaryFile}`,
  ];
  if (applied.length > 0) lines.push(`  已应用迁移：${applied.join(', ')}`);
  if (imported) lines.push('  已从 glossary.json 导入术语表');
  if (interrupted > 0) lines.push(`  已恢复 ${interrupted} 个中断任务`);
  console.log(lines.join('\n'));

  if (config.openBrowser && !existsSync(join(config.pkgRoot, '.no-open'))) {
    openBrowser(url);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n收到 ${signal}，正在关闭……`);
    try {
      await app.close();
      db.close();
    } catch (error) {
      console.error('关闭时出错：', error);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('启动失败：', error);
  process.exit(1);
});
