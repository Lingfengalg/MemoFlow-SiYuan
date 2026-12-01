import { cpSync, createWriteStream, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import * as esbuild from 'esbuild';
import archiver from 'archiver';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');
const repoRoot = resolve(pkgRoot, '../..');
const distDir = join(pkgRoot, 'dist');

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// 1. Bundle SiYuan plugin as CommonJS2 with external 'siyuan' (exact official SiYuan contract)
await esbuild.build({
  entryPoints: [join(pkgRoot, 'src/index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  external: ['siyuan'],
  outfile: join(distDir, 'index.js'),
  loader: {
    '.woff': 'dataurl',
    '.woff2': 'dataurl',
    '.ttf': 'dataurl',
  },
  minify: true,
  sourcemap: false,
});

// 2. Copy manifest, i18n, pdf.js worker, and READMEs
cpSync(join(pkgRoot, 'plugin.json'), join(distDir, 'plugin.json'));
cpSync(join(pkgRoot, 'src/i18n'), join(distDir, 'i18n'), { recursive: true });
const pdfWorkerSrc = join(repoRoot, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs');
if (existsSync(pdfWorkerSrc)) {
  cpSync(pdfWorkerSrc, join(distDir, 'pdf.worker.min.mjs'));
}
// Copy pdf.js WASM decoders (JBIG2/OpenJPEG/QCMS), CJK CMaps, standard fonts & ICC profiles
// so scanned & Chinese PDFs render crisply offline inside SiYuan!
for (const sub of ['wasm', 'cmaps', 'standard_fonts', 'iccs']) {
  const srcSub = join(repoRoot, 'node_modules/pdfjs-dist', sub);
  if (existsSync(srcSub)) {
    cpSync(srcSub, join(distDir, 'pdfjs', sub), { recursive: true });
  }
}
if (existsSync(join(repoRoot, 'README.md'))) {
  cpSync(join(repoRoot, 'README.md'), join(distDir, 'README.md'));
  cpSync(join(repoRoot, 'README.md'), join(distDir, 'README.zh-CN.md'));
}

// 3. Generate crisp Paper + Forest Emerald PNG icons (zero native image deps)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function createSolidEmblemPng(width, height) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 4;
      const nx = x / width;
      const ny = y / height;
      const inCard = nx >= 0.14 && nx <= 0.86 && ny >= 0.14 && ny <= 0.86;
      const inLeftStem = nx >= 0.28 && nx <= 0.36 && ny >= 0.3 && ny <= 0.72;
      const inRightStem = nx >= 0.64 && nx <= 0.72 && ny >= 0.3 && ny <= 0.72;
      const inDiagL = nx >= 0.34 && nx <= 0.52 && Math.abs((ny - 0.3) - (nx - 0.34) * 1.35) < 0.055 && ny <= 0.56;
      const inDiagR = nx >= 0.48 && nx <= 0.66 && Math.abs((ny - 0.3) - (0.66 - nx) * 1.35) < 0.055 && ny <= 0.56;
      const isLetter = inLeftStem || inRightStem || inDiagL || inDiagR;
      if (inCard && !isLetter) {
        // Luogu Forest Emerald #1b7a43
        raw[idx] = 0x1b;
        raw[idx + 1] = 0x7a;
        raw[idx + 2] = 0x43;
        raw[idx + 3] = 0xff;
      } else {
        // Gallery Paper #f6f7f4
        raw[idx] = 0xf6;
        raw[idx + 1] = 0xf7;
        raw[idx + 2] = 0xf4;
        raw[idx + 3] = 0xff;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

writeFileSync(join(distDir, 'icon.png'), createSolidEmblemPng(160, 160));
writeFileSync(join(distDir, 'preview.png'), createSolidEmblemPng(640, 400));

// 4. Pack official SiYuan Bazaar package.zip
const zipPath = join(pkgRoot, 'package.zip');
await new Promise((resolvePromise, rejectPromise) => {
  const output = createWriteStream(zipPath);
  const archive = archiver('zip', { zlib: { level: 9 } });
  output.on('close', resolvePromise);
  archive.on('error', rejectPromise);
  archive.pipe(output);
  archive.directory(distDir, false);
  archive.finalize();
});

console.log(`Built SiYuan plugin cleanly at ${distDir} and ${zipPath}`);
