import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, unlinkSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = join(root, 'src-tauri', 'target');
const release = join(target, 'release');
const delivery = join(target, 'delivery');
const name = 'code-terminal.exe';
const exe = join(release, name);
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const mib = bytes => (bytes / 1048576).toFixed(2) + ' MiB';
const legacy = /^code-terminal(?:-[a-f0-9]{7,40}-running|-running-[a-f0-9]{32}|\.running-(?:\d+|\d{8}-\d{4})|-before-(?:compact|session-links|wheel-sync)-\d{8}-\d{6})\.exe$/i;
const managed = /^code-terminal-rollback-[a-f0-9]{64}\.exe$/i;

export function obsolete(files, current, running) {
  const seen = new Set([current]);
  return files.filter(f => managed.test(f.name) || legacy.test(f.name))
    .sort((a, b) => b.time - a.time).filter(f => {
      if (running.has(f.path.toLowerCase())) return false;
      if (seen.has(f.hash) || seen.size >= 3) return true;
      seen.add(f.hash);
      return false;
    });
}

// Refuse junctions or symlinks, including redirected parent directories.
function checked(path) {
  if (lstatSync(path).isSymbolicLink() || realpathSync.native(path).toLowerCase() !== resolve(path).toLowerCase()) {
    throw new Error('Unexpected link: ' + path);
  }
  return path;
}

function processes() {
  const data = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-Process | Where-Object { $_.Name -like 'code-terminal*' -or $_.Name -in 'cargo','rustc' } | Select-Object Name,Path | ConvertTo-Json -Compress"],
    { encoding: 'utf8', windowsHide: true });
  return [JSON.parse(data.trim() || '[]')].flat();
}

function staleCaches(now) {
  const dir = join(target, 'debug', 'incremental');
  if (!existsSync(dir)) return [];
  const cutoff = now - 30 * 86400000;
  function cold(path) {
    const stat = lstatSync(checked(path));
    return stat.mtimeMs < cutoff && (stat.isFile() || (stat.isDirectory() &&
      readdirSync(path).every(entry => cold(join(path, entry)))));
  }
  return readdirSync(checked(dir), { withFileTypes: true })
    .filter(e => e.isDirectory() && /^[a-z0-9_]+-[a-z0-9]{8,}$/i.test(e.name))
    .map(e => join(dir, e.name)).filter(cold);
}

function maintain(apply) {
  const live = processes();
  if (live.some(p => !p.Path || ['cargo', 'rustc'].includes(p.Name.toLowerCase()))) {
    console.warn('Cleanup skipped: compiler running or process path unavailable.');
    return;
  }
  const running = new Set(live.map(p => p.Path.toLowerCase()));
  const files = readdirSync(checked(release), { withFileTypes: true })
    .filter(e => e.isFile() && (managed.test(e.name) || legacy.test(e.name)))
    .map(e => {
      const path = checked(join(release, e.name));
      return { name: e.name, path, time: lstatSync(path).mtimeMs, hash: hash(path) };
    });
  const remove = obsolete(files, hash(checked(exe)), running);
  const caches = staleCaches(Date.now());
  console.log('EXE:', mib(lstatSync(exe).size), '| backups:', files.length, '| eligible:', remove.length, '| stale incremental caches:', caches.length);
  for (const file of remove) {
    console.log(apply ? 'Prune' : 'Would prune', file.name);
    if (apply) unlinkSync(checked(file.path));
  }
  for (const dir of caches) {
    console.log(apply ? 'Prune' : 'Would prune', dir);
    if (apply) rmSync(checked(dir), { recursive: true });
  }
}

function build(args) {
  const cli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  const standard = process.platform === 'win32' && !args.length && !process.env.CARGO_TARGET_DIR && !process.env.CARGO_BUILD_TARGET;
  let previous;
  if (standard && existsSync(exe)) {
    const digest = hash(checked(exe));
    const backup = join(release, 'code-terminal-rollback-' + digest + '.exe');
    if (!existsSync(backup)) copyFileSync(exe, backup, constants.COPYFILE_EXCL);
    if (hash(checked(backup)) !== digest) throw new Error('Rollback verification failed');
    const now = new Date();
    utimesSync(backup, now, now);
    previous = { backup, size: lstatSync(exe).size };
  }
  const result = spawnSync(process.execPath, [cli, 'build', '--no-bundle', '--', '--bin', 'code-terminal', ...args],
    { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) {
    if (previous && !existsSync(exe)) copyFileSync(previous.backup, exe, constants.COPYFILE_EXCL);
    throw result.error ?? new Error('Tauri build failed. Delivery unchanged.');
  }
  if (!standard) return;
  const size = lstatSync(checked(exe)).size;
  if (!size) throw new Error('Empty Windows binary');
  checked(target);
  mkdirSync(delivery, { recursive: true });
  const output = join(checked(delivery), name);
  const temp = output + '.' + randomUUID() + '.tmp';
  try {
    copyFileSync(exe, temp, constants.COPYFILE_EXCL);
    if (hash(temp) !== hash(exe)) throw new Error('Delivery verification failed');
    renameSync(temp, output);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
  console.log('Windows delivery:', output, mib(size), previous ? '(delta ' + (size - previous.size) + ' bytes)' : '(first build)');
  try { maintain(true); } catch (error) { console.warn('Cleanup stopped:', error.message); }
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--inspect') {
    if (process.platform !== 'win32') throw new Error('Windows only');
    maintain(false);
  } else build(process.argv.slice(2));
}
