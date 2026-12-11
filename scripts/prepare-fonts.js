// Copies IBM Plex Sans KR (SIL OFL 1.1, from @fontsource/ibm-plex-sans-kr) into electron/fonts/ so the desktop app
// shows the same font offline. index.html asks Google Fonts for weights 400, 500 and 600; the app answers that
// request with fonts.css from here (see electron/main.js). Run by npm start and npm run dist.
const fs = require('fs');
const path = require('path');

const pkg = path.dirname(require.resolve('@fontsource/ibm-plex-sans-kr/package.json'));
const out = path.join(__dirname, '..', 'electron', 'fonts');
const WEIGHTS = [400, 500, 600];

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'files'), { recursive: true });

let css = '/* IBM Plex Sans KR, SIL Open Font License 1.1 (see LICENSE). From @fontsource/ibm-plex-sans-kr. */\n';
const used = new Set();
for (const w of WEIGHTS) {
  // Keep only the woff2 source of each @font-face; every subset keeps its unicode-range.
  const src = fs.readFileSync(path.join(pkg, `${w}.css`), 'utf8')
    .replace(/,\s*url\(\.\/files\/[^)]+\.woff\)\s*format\('woff'\)/g, '');
  for (const m of src.matchAll(/url\(\.\/files\/([^)]+\.woff2)\)/g)) used.add(m[1]);
  css += src + '\n';
}
for (const f of used) fs.copyFileSync(path.join(pkg, 'files', f), path.join(out, 'files', f));
fs.copyFileSync(path.join(pkg, 'LICENSE'), path.join(out, 'LICENSE'));
fs.writeFileSync(path.join(out, 'fonts.css'), css);
console.log(`fonts: ${used.size} woff2 files for weights ${WEIGHTS.join(', ')} -> electron/fonts/`);
