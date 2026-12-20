#!/usr/bin/env node
// 표준국어대사전 / 우리말샘 / 한국어기초사전 내려받기 파일 → 게임용 사전(dict/words.txt) 변환
//
// 사용법:
//   node tools/build-dict.js <파일 또는 폴더>... [-o dict/words.txt] [--source "한국어기초사전"] [옵션]
//   node tools/build-dict.js --inspect <파일>      ← 파일 구조 요약 출력 (변환이 안 될 때 이 결과를 알려 주세요)
//
// 입력: .json .jsonl .xml .txt .tsv .csv  (폴더를 주면 안의 파일을 모두 읽음. zip 은 먼저 풀어 주세요)
//   - 우리말샘/표준국어대사전: word_info / word + pos / pos_info 구조
//   - 한국어기초사전: LexicalEntry / Lemma / feat(att, val) 구조 (JSON·XML)
//   - TXT/TSV/CSV: 한 줄에 한 단어(첫 칸), 품사 칸이 있으면 품사로 거름
//   - 200MB 넘는 JSON 한 파일은 메모리에 올리지 않고 스트리밍으로 읽음
// 걸러내는 것: 명사류가 아닌 것(동사·형용사 등), 구·속담·관용구, 방언/북한어/옛말만 있는 항목, 한글 음절 외 문자가 섞인 것,
//   띄어쓰기가 있는 것, 글자 수 범위 밖(기본 2~6글자). 단어 안의 '-'(음절 구분), '^'(합성 경계), 끝의 동음이의어 번호는 제거.
// 옵션: -o 출력파일 / --source 출처명 / --pos 명사,대명사 / --keep-dialect / --min N --max N
//       --familiar 초급,중급   등급 정보가 있는 사전(한국어기초사전)에서 이 등급 단어를 dict/familiar.txt 로 따로 저장 (출제·힌트에 우선 사용)

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { StringDecoder } = require('string_decoder');

// ── 인자
const args = process.argv.slice(2);
const opt = {
  out: path.join(__dirname, '..', 'dict', 'words.txt'), source: '', pos: ['명사', '대명사', '수사', '의존 명사'],
  keepDialect: false, min: 2, max: 6, familiar: ['초급', '중급'], inspect: false,
};
const inputs = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-o' || a === '--out') opt.out = args[++i];
  else if (a === '--source') opt.source = args[++i];
  else if (a === '--pos') opt.pos = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--familiar') opt.familiar = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--keep-dialect') opt.keepDialect = true;
  else if (a === '--inspect') opt.inspect = true;
  else if (a === '--min') opt.min = +args[++i];
  else if (a === '--max') opt.max = +args[++i];
  else if (a === '-h' || a === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 20).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(0); }
  else inputs.push(a);
}
if (!inputs.length) { console.error('입력 파일/폴더를 지정하세요.  예) node tools/build-dict.js ~/Downloads/krdict --source "한국어기초사전"'); process.exit(1); }

const STREAM_BYTES = (+process.env.BUILD_DICT_STREAM_MB || 200) * 1024 * 1024;   // 이보다 큰 .json 은 스트리밍
const MAX_FILE = 450 * 1024 * 1024;                                              // 스트리밍하지 않는 형식(xml/txt)의 한계
const POS = new Set(opt.pos.map((p) => p.replace(/\s+/g, '')));
const posOk = (p) => POS.has(String(p).replace(/\s+/g, ''));
const FAM = new Set(opt.familiar);
const SKIP_TYPES = new Set(['방언', '북한어', '옛말']);

// ── 항목 수집/필터
const stats = { scanned: 0, accepted: 0, rejected: {} };
const words = new Set();
const familiar = new Set();
const levels = {};
const reject = (why) => { stats.rejected[why] = (stats.rejected[why] || 0) + 1; };

// entry = { word, pos: [..]|[], unit: string|null, types: [..], level: string|null }
function accept(e) {
  if (!e || typeof e.word !== 'string' || !e.word) return;
  stats.scanned++;
  if (e.unit && e.unit !== '단어') return reject(`단어가 아님(${e.unit})`);
  if (e.pos.length && !e.pos.some(posOk)) return reject('명사류가 아님');
  if (!opt.keepDialect && e.types.length && e.types.every((t) => SKIP_TYPES.has(t))) return reject('방언/북한어/옛말');
  const w = e.word.normalize('NFC').trim().replace(/\d+$/, '').replace(/[-^]/g, '');
  if (/\s/.test(w)) return reject('띄어쓰기 있음(구)');
  if (!/^[가-힣]+$/.test(w)) return reject('한글 음절 외 문자');
  if (w.length < opt.min || w.length > opt.max) return reject('글자 수 범위 밖');
  words.add(w); stats.accepted++;
  if (e.level) { levels[e.level] = (levels[e.level] || 0) + 1; if (FAM.has(e.level)) familiar.add(w); }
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
const jsonEntry = (o) => ({ word: o.word, unit: typeof o.word_unit === 'string' ? o.word_unit : null, pos: posList(o), types: senseTypes(o), level: null });

// 한국어기초사전: { feat:[{att:'partOfSpeech', val:'명사'}, ...], Lemma:{ feat:{att:'writtenForm', val:'가게'} } }
// XML→JSON 변환 방식에 따라 att/val 이 @att/@val, _att/_val 로 쓰이거나 {"partOfSpeech":"명사"} 꼴일 수 있어 모두 받는다.
const ATT = ['att', '@att', '_att', '$att', '@_att'], VAL = ['val', '@val', '_val', '$val', '@_val'];
function featMap(node) {
  const out = {};
  if (!node || typeof node !== 'object') return out;
  for (const f of arr(node.feat ?? node.Feat)) {
    if (!f || typeof f !== 'object') continue;
    const k = ATT.map((a) => f[a]).find((x) => typeof x === 'string');
    const v = VAL.map((a) => f[a]).find((x) => x != null);
    if (k && v != null) out[k] = String(v);
    else for (const [kk, vv] of Object.entries(f)) if (typeof vv === 'string' && !ATT.includes(kk) && !VAL.includes(kk)) out[kk] = vv;
  }
  return out;
}
function krEntry(o) {
  const lemma = o.Lemma ?? o.lemma;
  const lf = featMap(arr(lemma)[0]), ef = featMap(o);
  const word = lf.writtenForm ?? ef.writtenForm;
  if (typeof word !== 'string' || !word) return null;
  return { word, unit: ef.lexicalUnit ?? lf.lexicalUnit ?? null, pos: [ef.partOfSpeech, lf.partOfSpeech].filter(Boolean), types: [], level: ef.vocabularyLevel ?? null };
}
function walkJson(node) {
  if (Array.isArray(node)) { node.forEach(walkJson); return; }
  if (!node || typeof node !== 'object') return;
  if (node.word_info && typeof node.word_info === 'object') { arr(node.word_info).forEach((w) => accept(jsonEntry(w))); return; }
  if (node.Lemma || node.lemma) { const e = krEntry(node); if (e) { accept(e); return; } }
  if (typeof node.word === 'string' && ('pos' in node || 'pos_info' in node || 'word_unit' in node)) { accept(jsonEntry(node)); return; }
  for (const v of Object.values(node)) if (v && typeof v === 'object') walkJson(v);
}
function parseJson(text) {
  let whole;
  try { whole = JSON.parse(text); } catch {}
  if (whole !== undefined) return walkJson(whole);
  for (const line of text.split(/\r?\n/)) { if (line.trim()) walkJson(JSON.parse(line)); }   // JSON Lines
}

// 큰 JSON 을 통째로 올리지 않고, 항목 배열(LexicalEntry·item 등, 또는 최상위 배열)의 원소 객체를 하나씩 꺼내 처리한다.
const EMIT_KEYS = new Set(['LexicalEntry', 'item', 'items', 'entry', 'entries', 'data', 'words', 'result', 'results', 'list']);
async function streamJson(file) {
  const dec = new StringDecoder('utf8');
  const stack = [];   // { t:'{'|'[', key }
  let inStr = false, esc = false, strBuf = null, lastStr = null, pendingKey = null, cap = null, emitted = 0;
  for await (const buf of fs.createReadStream(file, { highWaterMark: 16 * 1024 * 1024 })) {
    const s = dec.write(buf);
    let capFrom = cap ? 0 : -1;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (inStr) {
        if (esc) { esc = false; if (strBuf !== null) strBuf += s[i]; continue; }
        if (c === 92) { esc = true; continue; }
        if (c === 34) { inStr = false; lastStr = strBuf; strBuf = null; continue; }
        if (strBuf !== null) { if (strBuf.length < 64) strBuf += s[i]; else strBuf = null; }   // 키는 짧으므로 긴 문자열은 모으지 않음
        continue;
      }
      if (c === 34) { inStr = true; strBuf = ''; }
      else if (c === 58) pendingKey = lastStr;
      else if (c === 44) pendingKey = null;
      else if (c === 123 || c === 91) {
        const parent = stack[stack.length - 1];
        const emitHere = c === 123 && !cap && parent && parent.t === '[' && (EMIT_KEYS.has(parent.key) || stack.length === 1);
        stack.push({ t: c === 123 ? '{' : '[', key: pendingKey }); pendingKey = null;
        if (emitHere) { cap = { parts: [], depth: stack.length }; capFrom = i; }
      } else if (c === 125 || c === 93) {
        if (cap && c === 125 && stack.length === cap.depth) {
          cap.parts.push(s.slice(capFrom, i + 1));
          const txt = cap.parts.join(''); cap = null; capFrom = -1;
          walkJson(JSON.parse(txt)); emitted++;
        }
        stack.pop();
      }
    }
    if (cap) cap.parts.push(s.slice(capFrom < 0 ? 0 : capFrom));
  }
  return emitted;
}

// ── XML (태그 깊이를 추적해서 관계어 속의 <word> 를 표제어로 착각하지 않도록 함)
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
const unesc = (s) => s.replace(/&(amp|lt|gt|quot|apos);/g, (m) => ENT[m]);
function parseXml(text) {
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w:.-]*)[^>]*?(\/?)>|([^<]+)/g;
  const BOUND = new Set(['word_info', 'item', 'LexicalEntry']);
  const stack = []; let cur = null, m, leaf = null;
  const flush = () => { if (cur && cur.word) accept(cur); cur = null; };
  while ((m = re.exec(text))) {
    if (m[1] !== undefined) { if (leaf) leaf.text += m[1]; continue; }              // CDATA
    if (m[3] === undefined) { if (m[5] !== undefined && leaf) leaf.text += m[5]; continue; }   // 텍스트
    const closing = m[2] === '/', tag = m[3], selfClose = m[4] === '/';
    if (!closing) {
      if (BOUND.has(tag)) { flush(); cur = { word: null, unit: null, pos: [], types: [], level: null }; }
      if (tag === 'feat' && cur) {   // 한국어기초사전: <feat att="partOfSpeech" val="명사"/>
        const att = /\batt="([^"]*)"/.exec(m[0]), val = /\bval="([^"]*)"/.exec(m[0]);
        if (att && val) {
          const parent = stack[stack.length - 1], v = unesc(val[1]);
          if (parent === 'Lemma' && att[1] === 'writtenForm' && !cur.word) cur.word = v;
          else if (parent === 'LexicalEntry') {
            if (att[1] === 'partOfSpeech') cur.pos.push(v);
            else if (att[1] === 'lexicalUnit') cur.unit = v;
            else if (att[1] === 'vocabularyLevel') cur.level = v;
          }
        }
      }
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
    accept({ word: f[0], unit: null, pos, types: [], level: null });
  }
}
async function parseJsonl(file) {
  for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) if (line.trim()) walkJson(JSON.parse(line));
}

// ── 구조 진단: 변환이 안 될 때 파일이 어떻게 생겼는지 요약한다
function inspect(f) {
  const size = fs.statSync(f).size, n = Math.min(size, 2 * 1024 * 1024), buf = Buffer.alloc(n), fd = fs.openSync(f, 'r');
  fs.readSync(fd, buf, 0, n, 0); fs.closeSync(fd);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const top = (re, k = 1, lim = 25) => { const c = {}; let m; while ((m = re.exec(text))) c[m[k]] = (c[m[k]] || 0) + 1; return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, lim).map(([x, v]) => `${x}(${v})`).join(' '); };
  console.log(`파일: ${f}  크기 ${(size / 1e6).toFixed(1)}MB  (앞 ${(n / 1e6).toFixed(1)}MB 분석)`);
  console.log('\n[앞부분 600자]\n' + text.slice(0, 600).replace(/\s+/g, ' '));
  console.log('\n[JSON 키]', top(/"([^"\\]{1,40})"\s*:/g) || '(없음)');
  console.log('[XML 태그]', top(/<([A-Za-z_][\w:.-]*)/g) || '(없음)');
  console.log('[att 값]', top(/\b@?_?att"?\s*[:=]\s*"([^"]{1,40})"/g, 1, 30) || '(없음)');
  console.log('[partOfSpeech/pos 값]', top(/(?:partOfSpeech|"pos")["\s]*(?:val)?["\s:=]*"([^"]{1,12})"/g, 1, 15) || '(없음)');
}

// ── 파일 순회
function* files(p) {
  const st = fs.statSync(p);
  if (st.isDirectory()) { for (const n of fs.readdirSync(p).sort()) if (!n.startsWith('.')) yield* files(path.join(p, n)); }
  else yield p;
}

(async () => {
  for (const input of inputs) if (!fs.existsSync(input)) { console.error(`없는 경로: ${input}`); process.exit(1); }
  if (opt.inspect) { for (const input of inputs) for (const f of files(input)) { inspect(f); break; } return; }

  const perFile = [];
  for (const input of inputs) {
    for (const f of files(input)) {
      const ext = path.extname(f).toLowerCase();
      if (ext === '.zip' || ext === '.gz') { console.error(`압축 파일은 먼저 풀어 주세요: ${f}`); process.exit(1); }
      if (!['.json', '.jsonl', '.xml', '.txt', '.tsv', '.csv'].includes(ext)) continue;
      const size = fs.statSync(f).size, before = stats.scanned, wBefore = words.size;
      let head = '';
      try {
        if (ext === '.jsonl') await parseJsonl(f);
        else if (ext === '.json' && size > STREAM_BYTES) {
          console.log(`큰 파일을 스트리밍으로 읽는 중: ${path.basename(f)} (${(size / 1e6) | 0}MB)`);
          const n = await streamJson(f);
          head = `스트리밍으로 항목 객체 ${n}개를 찾음`;
          if (!n) { const fd = fs.openSync(f, 'r'), b = Buffer.alloc(300); fs.readSync(fd, b, 0, 300, 0); fs.closeSync(fd); head = b.toString('utf8').replace(/\s+/g, ' '); }
        } else {
          if (size > MAX_FILE) { console.error(`파일이 너무 큽니다(${(size / 1e6) | 0}MB): ${f}  (.json 이면 자동으로 스트리밍하지만 ${ext} 는 나누어 받아야 합니다)`); process.exit(1); }
          const text = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
          head = text.slice(0, 200).replace(/\s+/g, ' ');
          if (ext === '.json') parseJson(text); else if (ext === '.xml') parseXml(text); else parseText(text);
        }
      } catch (e) { console.error(`읽기 실패: ${f}: ${e.message}`); process.exit(1); }
      perFile.push({ f, scanned: stats.scanned - before, added: words.size - wBefore, head });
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
    console.error('   다음 명령의 출력을 알려 주시면 파서를 맞추겠습니다:');
    console.error(`   node tools/build-dict.js --inspect "${perFile[0] ? perFile[0].f : '<파일>'}"`);
    for (const p of perFile.slice(0, 3)) console.error(`   - ${path.basename(p.f)}: ${p.head}`);
    process.exit(1);
  }

  const lens = {}; for (const w of words) lens[w.length] = (lens[w.length] || 0) + 1;
  console.log('글자 수별:', Object.entries(lens).map(([l, n]) => `${l}글자 ${n.toLocaleString()}`).join(' / '));
  if (Object.keys(levels).length) console.log('등급별 항목:', Object.entries(levels).map(([l, n]) => `${l} ${n.toLocaleString()}`).join(' / '), `→ ${[...FAM].join('·')} 단어 ${familiar.size.toLocaleString()}개`);
  const sorted = [...words].sort();
  console.log('예시:', Array.from({ length: 12 }, (_, i) => sorted[Math.floor((i * sorted.length) / 12)]).join(' '));

  fs.mkdirSync(path.dirname(opt.out), { recursive: true });
  fs.writeFileSync(opt.out, sorted.join('\n') + '\n');
  const famFile = path.join(path.dirname(opt.out), 'familiar.txt');
  if (familiar.size) fs.writeFileSync(famFile, [...familiar].sort().join('\n') + '\n');
  else if (fs.existsSync(famFile)) fs.unlinkSync(famFile);   // 이전 빌드의 낡은 familiar 목록이 남지 않게
  fs.writeFileSync(opt.out.replace(/\.txt$/, '') + '.meta.json', JSON.stringify({
    source: opt.source || '(출처 미기재)', built_at: new Date().toISOString(), words: sorted.length, familiar: familiar.size,
    inputs: perFile.map((p) => path.basename(p.f)), pos: opt.pos, familiar_levels: [...FAM], keep_dialect: opt.keepDialect,
  }, null, 2) + '\n');
  console.log(`\n✅ ${opt.out} 저장 (${(fs.statSync(opt.out).size / 1e6).toFixed(1)}MB)${familiar.size ? `, ${famFile} (${familiar.size.toLocaleString()}단어)` : ''}`);
})().catch((e) => { console.error(e); process.exit(1); });
