// Prepares desktop/web/ for the desktop app (Tauri): a copy of index.html (unchanged) and the IBM Plex Sans KR font
// (SIL OFL 1.1, from @fontsource/ibm-plex-sans-kr, weights 400/500/600 as index.html asks Google Fonts for).
// desktop/src-tauri/init.js adds /_fonts/fonts.css to the page so the font is the same offline.
// Run automatically by tauri dev / tauri build (beforeDevCommand / beforeBuildCommand).
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(root, 'desktop', 'web');
const fontsOut = path.join(out, '_fonts');
const pkg = path.dirname(require.resolve('@fontsource/ibm-plex-sans-kr/package.json', { paths: [root] }));
const WEIGHTS = [400, 500, 600];

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(fontsOut, 'files'), { recursive: true });
fs.copyFileSync(path.join(root, 'index.html'), path.join(out, 'index.html'));

let css = '/* IBM Plex Sans KR, SIL Open Font License 1.1 (see LICENSE). From @fontsource/ibm-plex-sans-kr. */\n';
const used = new Set();
for (const w of WEIGHTS) {
  // Keep only the woff2 source of each @font-face; every subset keeps its unicode-range.
  const src = fs.readFileSync(path.join(pkg, `${w}.css`), 'utf8')
    .replace(/,\s*url\(\.\/files\/[^)]+\.woff\)\s*format\('woff'\)/g, '');
  for (const m of src.matchAll(/url\(\.\/files\/([^)]+\.woff2)\)/g)) used.add(m[1]);
  css += src + '\n';
}
for (const f of used) fs.copyFileSync(path.join(pkg, 'files', f), path.join(fontsOut, 'files', f));
fs.copyFileSync(path.join(pkg, 'LICENSE'), path.join(fontsOut, 'LICENSE'));
fs.writeFileSync(path.join(fontsOut, 'fonts.css'), css);
console.log(`desktop/web: index.html + ${used.size} font files`);
