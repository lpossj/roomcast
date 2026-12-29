import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cwd = path.join(root, 'native/ice-engine');
const output = path.join(root, 'runtime/native-ice');
const go = process.env.ROOMCAST_GO || 'go';
const options = { cwd, encoding: 'utf8', windowsHide: true,
  env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' } };
fs.mkdirSync(output, { recursive: true });
const ice = execFileSync(go, ['list', '-mod=readonly', '-f', '{{.Dir}}', 'github.com/pion/ice/v4'], options).trim();
const scratch = fs.mkdtempSync(path.join(root, 'runtime/ice-build-'));
try {
  const patch = (file, hash, edits) => {
    const original = fs.readFileSync(path.join(ice, file));
    if (createHash('sha256').update(original).digest('hex') !== hash) throw new Error('Review Pion ICE binding hook: ' + file);
    let source = original.toString();
    for (const [part, replacement] of edits) {
      if (source.split(part).length !== 2) throw new Error('Missing unique ICE hook in ' + file);
      source = source.replace(part, replacement);
    }
    const target = path.join(scratch, 'ice', file);
    fs.chmodSync(target, 0o644);
    fs.writeFileSync(target, source);
  };
  fs.cpSync(ice, path.join(scratch, 'ice'), { recursive: true });
  patch('agent.go', '55c170526596da78da4cacbd18ddbec0dc8f9a192780ee7cb7db28b3dab59ea0', [
    ['conn := newActiveTCPConn(', 'conn := newActiveTCPConn(a.net,'],
  ]);
  patch('active_tcp.go', '64ad5630fd438004c30ce61a657cebaa059656b226ff8fd251ba81e714ef0675', [
    ['func newActiveTCPConn(', 'func newActiveTCPConn(network any,'],
    ['conn, err := dialer.DialContext', 'if b, ok := network.(interface{ BindActiveTCP(*net.Dialer) }); ok { b.BindActiveTCP(dialer) }\n\t\tconn, err := dialer.DialContext'],
  ]);
  fs.cpSync(cwd, scratch, { recursive: true });
  fs.appendFileSync(path.join(scratch, 'go.mod'), '\nreplace github.com/pion/ice/v4 => ./ice\n');
  execFileSync(go, ['build', '-mod=readonly', '-buildvcs=false', '-trimpath',
    '-ldflags=-s -w -X main.boundActiveTCP=1', '-o', path.join(output, 'RoomcastNativeIce.exe'), '.'], { ...options, cwd: scratch });
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
const modules = execFileSync(go, ['list', '-mod=readonly', '-deps', '-f', '{{if .Module}}{{.Module.Path}}|{{.Module.Version}}|{{.Module.Dir}}{{end}}', '.'], options);
const goRoot = execFileSync(go, ['env', 'GOROOT'], options).trim();
const notices = ['Go runtime\n' + fs.readFileSync(path.join(goRoot, 'LICENSE'), 'utf8')];
for (const module of new Set(modules.trim().split(/\r?\n/))) {
  if (!module) continue;
  const [name, version, directory] = module.split('|');
  if (!version) continue;
  const files = fs.readdirSync(directory).filter(f => /^(LICENSE|COPYING|NOTICE)(\..*)?$/i.test(f));
  if (!files.length) throw new Error('Missing dependency license for ' + name);
  for (const file of files) notices.push(name + ' ' + version + '\n' + fs.readFileSync(path.join(directory, file), 'utf8'));
}
fs.writeFileSync(path.join(output, 'LICENSES.txt'), notices.join('\n\n'));
console.log('Windows x64 native engine and dependency licenses prepared.');
