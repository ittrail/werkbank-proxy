/** Einstieg im Container. „--gesund“ fragt nur, ob der laufende Proxy antwortet (HEALTHCHECK). */
import path from 'node:path';
import { config } from './config';
import { startProxy } from './server';
import { PATHS } from '@werkbank/remote/protocol';

const cfg = config(process.env, path.join(__dirname, 'seiten'));
if (process.argv.includes('--gesund')) {
  fetch(`http://127.0.0.1:${cfg.port}${PATHS.health}`, { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
} else {
  startProxy(cfg).then((proxy) => {
    const stop = (): void => { setTimeout(() => process.exit(1), 8000).unref(); proxy.close().then(() => process.exit(0), () => process.exit(1)); };
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
  }, (e) => { console.error(`Start gescheitert: ${(e as Error).message}`); process.exit(1); });
}
