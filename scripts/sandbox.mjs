#!/usr/bin/env node
/**
 * U66 P0 本地聊天沙盒 · 命令行入口
 * =================================
 *
 * 用法：npm run sandbox [-- --port 0] [--open] [--keep-data]
 *
 * 只监听 127.0.0.1；启动后 stdout 打印一次性入口：
 *   http://127.0.0.1:<port>/#token=<一次性口令>
 * 口令只在 URL fragment 里，不进 HTTP 请求行、日志或 Referer。
 * 默认不打开浏览器（--open 才显式调用系统浏览器）；默认退出时删除临时目录
 * （--keep-data 保留并在 stderr 打印路径）。
 */
import { spawn } from 'node:child_process';
import { createSandboxServer } from './sandbox-server.mjs';

const USAGE = `用法：npm run sandbox -- [选项]

本地聊天沙盒（假入站 + 假模型流式回显），只监听 127.0.0.1，不联网、不落盘、不接 QQ/DSH。

选项：
  --port <n>    监听端口（默认 0，由系统分配；只允许 0-65535 的整数）
  --open        启动后用系统浏览器打开入口（默认不打开）
  --keep-data   退出时保留本次临时目录（默认删除）
  --help, -h    显示本帮助并退出

不接受 --host：沙盒只允许绑定 127.0.0.1。
`;

function fail(message, code = 2) {
  console.error(message);
  process.exit(code);
}

function parseArgs(argv) {
  const out = { port: 0, open: false, keepData: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--open') {
      out.open = true;
    } else if (arg === '--keep-data') {
      out.keepData = true;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const value = arg === '--port' ? argv[++i] : arg.slice('--port='.length);
      if (value === undefined || !/^\d+$/.test(String(value))) {
        fail(`--port 需要 0-65535 的整数（收到：${value ?? '空'}）`);
      }
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        fail(`--port 超出范围：${value}`);
      }
      out.port = port;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      fail('拒绝 --host：本地沙盒只允许绑定 127.0.0.1，不能改监听地址。');
    } else {
      fail(`未知参数：${arg}\n\n${USAGE}`);
    }
  }
  return out;
}

function openBrowser(url) {
  let cmd;
  let args;
  if (process.platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* 打不开浏览器不影响服务 */
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

let sandbox;
try {
  sandbox = await createSandboxServer({
    port: args.port,
    keepData: args.keepData,
    log: (msg) => console.error(msg),
  });
} catch (err) {
  console.error(`启动沙盒失败：${err?.message ?? err}`);
  process.exit(1);
}

const url = `http://127.0.0.1:${sandbox.port}/#token=${sandbox.token}`;
process.stdout.write(`${url}\n`);
if (args.keepData) console.error(`临时目录保留：${sandbox.tmpDir}`);
if (args.open) openBrowser(url);

let stopping = false;
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  try {
    await sandbox.close();
  } catch {
    /* ignore */
  }
  process.exit(code);
}

process.on('SIGINT', () => {
  void shutdown(0);
});
process.on('SIGTERM', () => {
  void shutdown(0);
});
sandbox.server.on('close', () => {
  if (!stopping) {
    stopping = true;
    process.exit(0);
  }
});
