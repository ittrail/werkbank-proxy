// Baut den Proxy zu einer einzigen Datei und legt das Paket für Sitebin und Docker nach paket/. Mit --tests baut er stattdessen die Tests.
// --nach=<Ordner> legt das Paket woanders ab.
// Die Sprache zwischen Proxy und App (protocol.ts, identity.ts) liegt nur einmal, im Repo „werkbank“ daneben: ../werkbank
import { build } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fill } from './zugang.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!fs.existsSync(path.join(here, '../werkbank/src/remote/protocol.ts'))) throw new Error('Das Repo „werkbank“ muss neben diesem Ordner liegen');
if (process.argv.includes('--tests')) {
  const dir = path.join(here, 'dist-test');
  fs.rmSync(dir, { recursive: true, force: true });
  await build({ entryPoints: fs.readdirSync(path.join(here, 'test')).filter((f) => f.endsWith('.test.ts')).map((f) => path.join(here, 'test', f)), outdir: dir, bundle: true, sourcemap: true, platform: 'node', format: 'esm', target: 'node22', outExtension: { '.js': '.mjs' }, logLevel: 'warning' });
  process.exit(0);
}
const out = path.resolve(process.argv.find((a) => a.startsWith('--nach='))?.slice(7) ?? path.join(here, 'paket')), app = path.join(out, 'app'), pages = path.join(here, 'seiten');
const compose = path.join(out, 'sitebin-container-compose.yaml');
for (const old of [app, compose]) fs.rmSync(old, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });
await build({
  entryPoints: [path.join(here, 'src', 'start.ts')], outfile: path.join(app, 'start.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node22', minifySyntax: true, legalComments: 'inline', logLevel: 'warning',
  // Die beiden Beschleuniger von ws sind nicht installiert; ohne diese Zeilen suchte der Proxy bei jedem Start danach
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
});
if (fs.existsSync(pages)) fs.cpSync(pages, path.join(app, 'seiten'), { recursive: true, filter: (f) => !f.endsWith('webpruefung.json') });
else console.warn('seiten/ fehlt: Der Proxy vermittelt, aber /koppeln gibt es nicht.');
fs.writeFileSync(path.join(app, 'LIZENZEN.txt'), [['Werkbank-Proxy', path.join(here, 'LICENSE')], ['ws (https://github.com/websockets/ws)', path.join(here, 'node_modules/ws/LICENSE')]].map(([name, file]) => `${name}\n\n${fs.readFileSync(file, 'utf8').trim()}\n`).join(`\n${'='.repeat(80)}\n\n`));
// Der öffentliche Zugangscode steht nur einmal, in der Werkbank. Eigener Code und Kennwort stehen nie im Repo, sondern in Dateien im Benutzerordner
const code = await build({ stdin: { contents: `export { PUBLIC_CODE } from '../werkbank/src/remote/types'`, resolveDir: here }, bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'warning' });
const { PUBLIC_CODE } = await import('data:text/javascript;base64,' + Buffer.from(code.outputFiles[0].contents).toString('base64'));
if (!PUBLIC_CODE) throw new Error('Die Werkbank daneben kennt keinen PUBLIC_CODE');
const secret = (env, name) => { const file = process.env[env] ?? path.join(os.homedir(), '.config/werkbank', name); return { file, text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' }; };
const own = secret('ZUGANGSCODE_DATEI', 'proxy-zugangscode.txt'), password = secret('STATISTIK_DATEI', 'proxy-statistik.txt');
let text, says;
try {
  ({ text, says } = fill(fs.readFileSync(path.join(here, 'sitebin-container-compose.yaml'), 'utf8'), { shared: PUBLIC_CODE, own: own.text, password: password.text, files: { own: own.file, password: password.file } }));
} catch (e) { console.error(`Abgebrochen: ${e.message}. Es gibt hier KEINE Compose-Datei.`); process.exit(1); }
if (text) fs.writeFileSync(compose, text);

let sum = 0;
for (const f of fs.readdirSync(app, { recursive: true, withFileTypes: true })) if (f.isFile()) sum += fs.statSync(path.join(f.parentPath, f.name)).size;
console.log(`${path.basename(out)}: start.cjs ${Math.round(fs.statSync(path.join(app, 'start.cjs')).size / 1024)} KB, alles zusammen ${Math.round(sum / 1024)} KB`);
console.log(text ? says : `${says} (${own.file}). Darum gibt es hier KEINE Compose-Datei für Sitebin, app/ ist fertig.`);
