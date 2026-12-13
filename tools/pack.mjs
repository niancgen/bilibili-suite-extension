import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

/* 打包扩展为 zip（不依赖外部工具，用 node 内置 zlib 手写 zip）
   用法：node tools/pack.mjs [输出目录] */

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = dirname(HERE);                                    // 仓库根目录
const OUT_DIR = process.argv[2] || join(SRC, 'dist');

const manifest = JSON.parse(readFileSync(join(SRC, 'manifest.json'), 'utf8'));
const NAME = `bilibili-suite-extension-v${manifest.version}.zip`;

mkdirSync(OUT_DIR, { recursive: true });
const outPath = join(OUT_DIR, NAME);
if (existsSync(outPath)) rmSync(outPath);

// 只打包扩展运行必需的文件；说明文档、开发工具不进包
const EXCLUDE_DIRS = new Set(['.git', 'node_modules', 'docs', 'tools', 'dist', '.vscode', '.idea']);
const EXCLUDE_ROOT_FILES = new Set([
  '.gitignore', '.gitattributes', 'README.md', 'LICENSE', 'TESTING.md',
]);

function walk(dir, base, acc) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (EXCLUDE_DIRS.has(name)) continue;
      walk(full, base, acc);
    } else {
      if (dir === base && EXCLUDE_ROOT_FILES.has(name)) continue;
      acc.push({ full, rel: relative(base, full).split('\\').join('/') });
    }
  }
  return acc;
}

const files = walk(SRC, SRC, []);
console.log(`打包 ${files.length} 个文件（版本 ${manifest.version}）`);
for (const f of files) console.log('  ', f.rel, statSync(f.full).size + 'B');

// ---- 手写 ZIP ----
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xFF];
  return (crc ^ -1) >>> 0;
}

const entries = [];
const localParts = [];
let offset = 0;

for (const f of files) {
  const data = readFileSync(f.full);
  const nameBuf = Buffer.from(f.rel, 'utf8');
  const crc = crc32(data);
  const compressed = deflateRawSync(data);
  const useDeflate = compressed.length < data.length;
  const payload = useDeflate ? compressed : data;
  const method = useDeflate ? 8 : 0;

  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0x21, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);

  localParts.push(local, payload);
  entries.push({ nameBuf, crc, compSize: payload.length, size: data.length, method, offset });
  offset += local.length + payload.length;
}

const centralParts = [];
let centralSize = 0;
for (const e of entries) {
  const cd = Buffer.alloc(46 + e.nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(e.method, 10);
  cd.writeUInt16LE(0, 12);
  cd.writeUInt16LE(0x21, 14);
  cd.writeUInt32LE(e.crc, 16);
  cd.writeUInt32LE(e.compSize, 20);
  cd.writeUInt32LE(e.size, 24);
  cd.writeUInt16LE(e.nameBuf.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34);
  cd.writeUInt16LE(0, 36);
  cd.writeUInt32LE(0, 38);
  cd.writeUInt32LE(e.offset, 42);
  e.nameBuf.copy(cd, 46);
  centralParts.push(cd);
  centralSize += cd.length;
}

const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(entries.length, 8);
end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(centralSize, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);

const zip = Buffer.concat([...localParts, ...centralParts, end]);
writeFileSync(outPath, zip);
console.log(`\n✅ 已生成: ${outPath} (${(zip.length / 1024).toFixed(1)} KB)`);
