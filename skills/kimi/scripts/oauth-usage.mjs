// One-shot helper, started inside its own write fence. Its deadline and the
// stdin pipe are independent of the supervisor's signal/exit handlers.
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const controller = new AbortController();
const { signal } = controller;
const stop = () => controller.abort();
process.stdin.once('end', stop).resume();
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, stop);
const deadline = setTimeout(stop, 30000);
const service = spawn(process.argv[2], ['web', '--json', '--host', '127.0.0.1', '--port', '0'], {
  stdio: ['ignore', 'pipe', 'ignore'],
});
const closed = new Promise(resolve => {
  service.once('error', resolve);
  service.once('close', resolve);
});
try {
  let line = '';
  service.stdout.setEncoding('utf8');
  while (!line.includes('\n')) {
    const chunk = await Promise.race([once(service.stdout, 'data', { signal }), closed.then(() => null)]);
    if (!chunk || line.length + chunk[0].length > 16384) throw Error();
    line += chunk[0];
  }
  const { origin, token } = JSON.parse(line.split('\n')[0]);
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !token) throw Error();
  const res = await fetch(origin + '/api/v1/oauth/usage', {
    signal, redirect: 'error', headers: { Authorization: 'Bearer ' + token },
  });
  const body = await res.json();
  // Usage is queried after ensureFresh. A 5xx from that optional second
  // request is safe only if the supervisor also confirms atomic rotation.
  const status = body.data?.status;
  const unavailable = body.data?.kind === 'error' && Number.isInteger(status) && status >= 500 && status < 600;
  if (!res.ok || body.code || (body.data?.kind !== 'ok' && !unavailable)) throw Error();
} catch {
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  process.stdin.destroy();
  if (service.exitCode === null && !service.signalCode) service.kill('SIGTERM');
  const force = setTimeout(() => service.kill('SIGKILL'), 1500);
  await closed;
  clearTimeout(force);
}
