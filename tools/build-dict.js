#!/usr/bin/env node
// 표준국어대사전 / 우리말샘 내려받기 파일 → 게임용 사전(dict/words.txt) 변환
//
// 사용법:
//   node tools/build-dict.js <파일 또는 폴더>... [-o dict/words.txt] [--source "표준국어대사전"] [--pos 명사,대명사] [--keep-dialect]
//
// 입력: .json(.jsonl) / .xml / .txt .tsv .csv  (폴더를 주면 안의 파일을 모두 읽음. zip 은 먼저 풀어 주세요)
//   - JSON/XML 은 사전 항목의 word / pos / word_unit / 의미 유형(방언·북한어·옛말) 필드를 읽는다.
//   - TXT/TSV/CSV 는 한 줄에 한 단어(첫 칸), 품사 칸이 있으면 품사로 거른다.
// 걸러내는 것: 명사류가 아닌 것(동사·형용사 등), 구·속담·관용구, 방언/북한어/옛말만 있는 항목, 한글 음절 외 문자가 섞인 것,
//   띄어쓰기가 있는 것, 글자 수 범위 밖(기본 2~6글자). 단어 안의 '-'(음절 구분), '^'(합성 경계), 끝의 동음이의어 번호는 제거한다.

const fs = require('fs');
const path = require('path');

// ── 인자
const args = process.argv.slice(2);
const opt = { out: path.join(__dirname, '..', 'dict', 'words.txt'), source: '', pos: ['명사', '대명사', '수사', '의존 명사'], keepDialect: false, min: 2, max: 6 };
const inputs = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-o' || a === '--out') opt.out = args[++i];
  else if (a === '--source') opt.source = args[++i];
  else if (a === '--pos') opt.pos = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--keep-dialect') opt.keepDialect = true;
  else if (a === '--min') opt.min = +args[++i];
  else if (a === '--max') opt.max = +args[++i];
  else if (a === '-h' || a === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(0); }
  else inputs.push(a);
}
if (!inputs.length) { console.error('입력 파일/폴더를 지정하세요.  예) node tools/build-dict.js ~/Downloads/opendict --source "우리말샘"'); process.exit(1); }

const POS = new Set(opt.pos.map((p) => p.replace(/\s+/g, '')));
const posOk = (p) => POS.has(String(p).replace(/\s+/g, ''));
const SKIP_TYPES = new Set(['방언', '북한어', '옛말']);
const MAX_FILE = 450 * 1024 * 1024;   // V8 문자열 한계 때문에 이보다 큰 파일은 나눠서 받아야 함

// ── 항목 수집/필터
const stats = { scanned: 0, accepted: 0, rejected: {} };
const words = new Set();
const reject = (why) => { stats.rejected[why] = (stats.rejected[why] || 0) + 1; };

// entry = { word, pos: [..]|[], unit: string|null, types: [..] }
function accept(e) {
  if (!e || typeof e.word !== 'string' || !e.word) return;
  stats.scanned++;
  if (e.unit && e.unit !== '단어') return reject(`단어가 아님(${e.unit})`);
  if (e.pos.length && !e.pos.some(posOk)) return reject('명사류가 아님');
  if (!opt.keepDialect && e.types.length && e.types.every((t) => SKIP_TYPES.has(t))) return reject('방언/북한어/옛말');
  let w = e.word.normalize('NFC').trim().replace(/\d+$/, '').replace(/[-^]/g, '');
  if (/\s/.test(w)) return reject('띄어쓰기 있음(구)');
  if (!/^[가-힣]+$/.test(w)) return reject('한글 음절 외 문자');
  if (w.length < opt.min || w.length > opt.max) return reject('글자 수 범위 밖');
  words.add(w); stats.accepted++;
}

// ── JSON
const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
function senseTypes(node, out = []) {
  if (Array.isArray(node)) { node.forEach((n) => senseTypes(n, out)); return out; }
  if (!node || typeof node !== 'object') return out;
  for (const [k, v] of Object.entries(node)) {
    if ((k === 'sense_info' || k === 'sense') && v) arr(v).forEach((s) => { if (s && typeof s.type === 'string') out.push(s.type); });
    if (v && typeof v === 'object') senseTypes(v, out);
  }
  return out;
}
function posList(o) {
  const out = [];
  if (typeof o.pos === 'string') out.push(o.pos);
  arr(o.pos_info).forEach((p) => { if (p && typeof p.pos === 'string') out.push(p.pos); });
  return out;
}
function jsonEntry(o) {
  return { word: o.word, unit: typeof o.word_unit === 'string' ? o.word_unit : null, pos: posList(o), types: senseTypes(o) };
}
function walkJson(node) {
  if (Array.isArray(node)) { node.forEach(walkJson); return; }
  if (!node || typeof node !== 'object') return;
  if (node.word_info && typeof node.word_info === 'object') { arr(node.word_info).forEach((w) => accept(jsonEntry(w))); return; }
  if (typeof node.word === 'string' && ('pos' in node || 'pos_info' in node || 'word_unit' in node)) { accept(jsonEntry(node)); return; }
  for (const v of Object.values(node)) if (v && typeof v === 'object') walkJson(v);
}
function parseJson(text) {
  let whole;
  try { whole = JSON.parse(text); } catch {}
  if (whole !== undefined) return walkJson(whole);
  // 통째로 파싱이 안 되면 JSON Lines 로 시도 (줄마다 JSON 하나)
  for (const line of text.split(/\r?\n/)) { if (line.trim()) walkJson(JSON.parse(line)); }
}

// ── XML (태그 깊이를 추적해서 related/관계어 속의 <word> 를 표제어로 착각하지 않도록 함)
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
const unesc = (s) => s.replace(/&(amp|lt|gt|quot|apos);/g, (m) => ENT[m]);
function parseXml(text) {
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w:.-]*)[^>]*?(\/?)>|([^<]+)/g;
  const BOUND = new Set(['word_info', 'item']);
  const stack = []; let cur = null, m, leaf = null;
  const flush = () => { if (cur && cur.word) accept(cur); cur = null; };
  while ((m = re.exec(text))) {
    if (m[1] !== undefined) { if (leaf) leaf.text += m[1]; continue; }              // CDATA
    if (m[3] === undefined) { if (m[5] !== undefined && leaf) leaf.text += m[5]; continue; }   // 텍스트
    const closing = m[2] === '/', tag = m[3], selfClose = m[4] === '/';
    if (!closing) {
      if (BOUND.has(tag)) { flush(); cur = { word: null, unit: null, pos: [], types: [] }; }
      if (!selfClose) { stack.push(tag); leaf = { tag, text: '', parent: stack[stack.length - 2] }; }
    } else {
      if (leaf && leaf.tag === tag && cur) {
        const t = unesc(leaf.text).trim();
        if (tag === 'word' && !cur.word && BOUND.has(leaf.parent)) cur.word = t;
        else if (tag === 'word_unit' && BOUND.has(leaf.parent)) cur.unit = t;
        else if (tag === 'pos' && t) cur.pos.push(t);
        else if (tag === 'type' && t && (leaf.parent === 'sense_info' || leaf.parent === 'sense')) cur.types.push(t);   // relation_info 안의 type(비슷한말 등)은 제외
      }
      leaf = null;
      stack.pop();
    }
  }
  flush();
}

// ── 텍스트
function parseText(text) {
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(/[\t,]/).map((s) => s.trim());
    if (!f[0] || f[0].startsWith('#')) continue;
    const pos = f.slice(1).filter((x) => /^(명사|대명사|수사|의존\s*명사|동사|형용사|부사|관형사|감탄사|조사|접사|어미|보조\s*동사|보조\s*형용사)$/.test(x));
    accept({ word: f[0], unit: null, pos, types: [] });
  }
}

// ── 파일 순회
function* files(p) {
  const st = fs.statSync(p);
  if (st.isDirectory()) { for (const n of fs.readdirSync(p).sort()) if (!n.startsWith('.')) yield* files(path.join(p, n)); }
  else yield p;
}
const perFile = [];
for (const input of inputs) {
  if (!fs.existsSync(input)) { console.error(`없는 경로: ${input}`); process.exit(1); }
  for (const f of files(input)) {
    const ext = path.extname(f).toLowerCase();
    if (ext === '.zip' || ext === '.gz') { console.error(`압축 파일은 먼저 풀어 주세요: ${f}`); process.exit(1); }
    if (!['.json', '.jsonl', '.xml', '.txt', '.tsv', '.csv'].includes(ext)) continue;
    if (fs.statSync(f).size > MAX_FILE) { console.error(`파일이 너무 큽니다(${(fs.statSync(f).size / 1e6) | 0}MB). 나누어 받은 파일을 쓰거나 분할하세요: ${f}`); process.exit(1); }
    const before = stats.scanned, wBefore = words.size;
    const text = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
    try {
      if (ext === '.json' || ext === '.jsonl') parseJson(text);
      else if (ext === '.xml') parseXml(text);
      else parseText(text);
    } catch (e) { console.error(`읽기 실패: ${f}: ${e.message}`); process.exit(1); }
    perFile.push({ f, scanned: stats.scanned - before, added: words.size - wBefore, head: text.slice(0, 200).replace(/\s+/g, ' ') });
  }
}

// ── 결과
console.log(`\n읽은 파일 ${perFile.length}개`);
for (const p of perFile.slice(0, 20)) console.log(`  ${path.basename(p.f)}: 항목 ${p.scanned.toLocaleString()}개 → 단어 +${p.added.toLocaleString()}`);
if (perFile.length > 20) console.log(`  … 외 ${perFile.length - 20}개`);
console.log(`\n항목 ${stats.scanned.toLocaleString()}개 중 채택 ${stats.accepted.toLocaleString()}개 → 중복 제거 후 ${words.size.toLocaleString()}단어`);
const rj = Object.entries(stats.rejected).sort((a, b) => b[1] - a[1]);
if (rj.length) { console.log('제외 사유:'); for (const [k, v] of rj) console.log(`  ${k}: ${v.toLocaleString()}`); }

if (!words.size) {
  console.error('\n❌ 단어를 하나도 얻지 못했습니다. 파일 형식을 인식하지 못했을 수 있습니다.');
  console.error('   각 파일 앞부분:'); for (const p of perFile.slice(0, 3)) console.error(`   - ${path.basename(p.f)}: ${p.head}`);
  console.error('   → 위 내용을 알려 주시면 파서를 맞추겠습니다. 단어 목록(한 줄에 하나)을 .txt 로 만들어 넣어도 됩니다.');
  process.exit(1);
}

const lens = {}; for (const w of words) lens[w.length] = (lens[w.length] || 0) + 1;
console.log('글자 수별:', Object.entries(lens).map(([l, n]) => `${l}글자 ${n.toLocaleString()}`).join(' / '));
const sorted = [...words].sort();
console.log('예시:', Array.from({ length: 12 }, (_, i) => sorted[Math.floor((i * sorted.length) / 12)]).join(' '));

fs.mkdirSync(path.dirname(opt.out), { recursive: true });
fs.writeFileSync(opt.out, sorted.join('\n') + '\n');
fs.writeFileSync(opt.out.replace(/\.txt$/, '') + '.meta.json', JSON.stringify({
  source: opt.source || '(출처 미기재)', built_at: new Date().toISOString(), words: sorted.length,
  inputs: perFile.map((p) => path.basename(p.f)), pos: opt.pos, keep_dialect: opt.keepDialect,
}, null, 2) + '\n');
console.log(`\n✅ ${opt.out} 저장 (${(fs.statSync(opt.out).size / 1e6).toFixed(1)}MB)`);
