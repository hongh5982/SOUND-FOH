// Release helper for the desktop app (used by .github/workflows/desktop-release.yml).
//
//   node scripts/desktop-release.js version <x.y.z>
//       Sets the app version in desktop/src-tauri/tauri.conf.json.
//   node scripts/desktop-release.js updater-key <public key>
//       Turns on updates: the public half of the update signing key, and update packages (.sig) in the build.
//   node scripts/desktop-release.js config <json>
//       Merges extra settings (signing) into tauri.conf.json.
//   node scripts/desktop-release.js collect <rust target> <label> <out dir>
//       Copies the build output to <out dir> with release names:
//         SoundFOH-Setup-<version>-x64.exe / -arm64.exe     Windows installers
//         SoundFOH-<version>-universal.dmg                  Mac (Apple chip + Intel)
//         SoundFOH-<version>-universal.app.tar.gz           Mac update package
//       and each update package's .sig.
//   node scripts/desktop-release.js latest-json <dir> <tag> <owner/repo>
//       Writes <dir>/latest.json, which installed apps read to find and verify a new version.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const confFile = path.join(root, 'desktop', 'src-tauri', 'tauri.conf.json');
const readConf = () => JSON.parse(fs.readFileSync(confFile, 'utf8'));
const writeConf = (c) => fs.writeFileSync(confFile, JSON.stringify(c, null, 2) + '\n');

function merge(a, b) {
  for (const [k, v] of Object.entries(b)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object') merge(a[k], v);
    else a[k] = v;
  }
  return a;
}

function findOne(dir, test) {
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).find(test);
  return f ? path.join(dir, f) : null;
}

function copyWithSig(src, dest) {
  fs.copyFileSync(src, dest);
  console.log(`${path.basename(dest)}  ${fs.statSync(dest).size} bytes`);
  if (fs.existsSync(src + '.sig')) fs.copyFileSync(src + '.sig', dest + '.sig');
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'version') {
  const v = args[0];
  if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`not a version: ${v}`);
  writeConf(merge(readConf(), { version: v }));
} else if (cmd === 'updater-key') {
  writeConf(merge(readConf(), { bundle: { createUpdaterArtifacts: true }, plugins: { updater: { pubkey: args[0].trim() } } }));
} else if (cmd === 'config') {
  writeConf(merge(readConf(), JSON.parse(args[0])));
} else if (cmd === 'collect') {
  const [target, label, out] = args;
  const version = readConf().version;
  const bundle = path.join(root, 'desktop', 'src-tauri', 'target', target, 'release', 'bundle');
  fs.mkdirSync(out, { recursive: true });
  if (target.includes('windows')) {
    const exe = findOne(path.join(bundle, 'nsis'), (f) => f.endsWith('-setup.exe'));
    if (!exe) throw new Error('no NSIS installer found');
    copyWithSig(exe, path.join(out, `SoundFOH-Setup-${version}-${label}.exe`));
  } else {
    const dmg = findOne(path.join(bundle, 'dmg'), (f) => f.endsWith('.dmg'));
    if (!dmg) throw new Error('no dmg found');
    copyWithSig(dmg, path.join(out, `SoundFOH-${version}-${label}.dmg`));
    const tgz = findOne(path.join(bundle, 'macos'), (f) => f.endsWith('.app.tar.gz'));
    if (tgz) copyWithSig(tgz, path.join(out, `SoundFOH-${version}-${label}.app.tar.gz`));
  }
} else if (cmd === 'latest-json') {
  const [dir, tag, repo] = args;
  const version = tag.replace(/^v/, '');
  const url = (f) => `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(f)}`;
  const sig = (f) => fs.readFileSync(path.join(dir, f + '.sig'), 'utf8').trim();
  const has = (f) => fs.existsSync(path.join(dir, f)) && fs.existsSync(path.join(dir, f + '.sig'));
  const platforms = {};
  for (const [arch, label] of [['x86_64', 'x64'], ['aarch64', 'arm64']]) {
    const f = `SoundFOH-Setup-${version}-${label}.exe`;
    if (has(f)) platforms[`windows-${arch}`] = platforms[`windows-${arch}-nsis`] = { signature: sig(f), url: url(f) };
  }
  const mac = `SoundFOH-${version}-universal.app.tar.gz`;
  if (has(mac)) {
    for (const k of ['darwin-aarch64', 'darwin-x86_64', 'darwin-aarch64-app', 'darwin-x86_64-app']) {
      platforms[k] = { signature: sig(mac), url: url(mac) };
    }
  }
  if (!Object.keys(platforms).length) {
    console.log('no signed update packages: latest.json not written (updates are off for this release)');
  } else {
    const json = { version, notes: `SOUND FOH ${version}`, pub_date: new Date().toISOString(), platforms };
    fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(json, null, 2) + '\n');
    console.log(`latest.json: ${Object.keys(platforms).join(', ')}`);
  }
} else {
  console.error('usage: see the top of this file');
  process.exit(1);
}
