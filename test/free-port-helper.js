/**
 * 测试辅助：拿一个系统分配的空闲回环端口。
 *
 * 给会真的 `host.apply()` 起固定回环服务的 wiring 测试用：并行跑多份测试时
 * 固定端口会撞 EADDRINUSE，而产品侧 `createInboundServer` 的重试是
 * `setTimeout(0)` 链；若测试 cleanup 赶在重试前 `close()`，server 会在
 * cleanup 之后重新 listen 成孤儿句柄，把 node --test 进程永久吊住。
 */
import net from 'node:net';

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}
