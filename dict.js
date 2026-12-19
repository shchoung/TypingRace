// 단어 사전 로더 + 초성 문제 출제
//  - dict/words.txt (tools/build-dict.js 가 표준국어대사전/우리말샘 데이터에서 만든 파일)가 있으면 그것을 사용하고 정답 판정도 사전 기준(엄격)으로 한다.
//  - 없으면 내장 소형 목록(words.js)으로 동작한다 (이때는 초성만 맞으면 정답).
//
// 문제 출제: 사전에서 "정답이 충분히 많은 초성 패턴"만 문제로 낸다.
//   (사전 단어를 무작위로 뽑으면 아무도 모르는 낱말이 문제가 되므로, 답할 수 있는 단어가 많은 패턴만 쓴다.)

const fs = require('fs');
const path = require('path');
const BUILTIN = require('./words');

const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const initials = (w) =>
  [...w].map((ch) => {
    const c = ch.charCodeAt(0);
    return c >= 0xac00 && c <= 0xd7a3 ? CHO[Math.floor((c - 0xac00) / 588)] : ch;
  }).join('');

// 글자 수별 출제 비율, 그리고 패턴이 문제로 쓰이기 위한 최소 정답 수 (사전이 클수록 의미 있음)
const LENGTH_WEIGHTS = { 2: 0.45, 3: 0.45, 4: 0.10 };
const MIN_ANSWERS_BIG = { 2: 40, 3: 12, 4: 5 };      // 큰 사전(수만 단어 이상)
const MIN_ANSWERS_SMALL = { 2: 1, 3: 1, 4: 1 };      // 내장 소형 목록
const BIG_DICT_THRESHOLD = 20000;

function loadDictionary({ file, strict } = {}) {
  const dictFile = file || process.env.DICT_FILE || path.join(__dirname, 'dict', 'words.txt');
  let words, source, external = false;
  try {
    const text = fs.readFileSync(dictFile, 'utf8');
    words = [...new Set(text.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^[가-힣]{2,8}$/.test(s)))];
    if (!words.length) throw new Error('유효한 단어가 없음');
    source = dictFile; external = true;
    try {   // build-dict.js 가 적어 둔 출처(예: 우리말샘)를 로그에 표시
      const meta = JSON.parse(fs.readFileSync(dictFile.replace(/\.txt$/, '') + '.meta.json', 'utf8'));
      if (meta.source) source = `${meta.source} · ${dictFile}`;
    } catch {}
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[dict] ${dictFile} 을(를) 읽을 수 없어 내장 목록을 사용합니다: ${e.message}`);
    words = BUILTIN; source = '내장 소형 목록 (words.js)';
  }

  const wordSet = new Set(words);
  const common = new Set(BUILTIN);   // 힌트용 단어는 익숙한 단어를 우선

  // 초성 패턴 색인 (2~4글자)
  const byPattern = new Map();
  for (const w of words) {
    if (!LENGTH_WEIGHTS[w.length]) continue;
    const ini = initials(w);
    let a = byPattern.get(ini);
    if (!a) byPattern.set(ini, (a = []));
    a.push(w);
  }
  const min = words.length >= BIG_DICT_THRESHOLD ? MIN_ANSWERS_BIG : MIN_ANSWERS_SMALL;
  const pools = { 2: [], 3: [], 4: [] };    // 길이별 출제 가능 패턴 [{ini, words, weight}]
  for (const [ini, ws] of byPattern) {
    const len = ini.length;
    if (ws.length < min[len]) continue;
    pools[len].push({ ini, words: ws, weight: Math.sqrt(Math.min(ws.length, 400)) });   // 흔한 패턴을 더 자주, 단 쏠리지 않게
  }
  for (const len of Object.keys(pools)) pools[len].forEach((p, i, arr) => { if (i === 0) arr.total = 0; arr.total += p.weight; });
  const usable = Object.values(pools).reduce((n, p) => n + p.length, 0);
  if (!usable) throw new Error('출제 가능한 초성 패턴이 없습니다. 사전 파일을 확인하세요.');

  const pickPattern = (len) => {
    const pool = pools[len];
    let r = Math.random() * pool.total;
    for (const p of pool) { if ((r -= p.weight) <= 0) return p; }
    return pool[pool.length - 1];
  };
  const lengths = Object.keys(LENGTH_WEIGHTS).map(Number).filter((l) => pools[l].length);
  const pickLength = () => {
    const total = lengths.reduce((a, l) => a + LENGTH_WEIGHTS[l], 0);
    let r = Math.random() * total;
    for (const l of lengths) { if ((r -= LENGTH_WEIGHTS[l]) <= 0) return l; }
    return lengths[lengths.length - 1];
  };

  return {
    source, external, size: wordSet.size, patterns: usable,
    // 사전 기준 정답 판정 (외부 사전이 있을 때 서버가 STRICT 로 사용)
    has: (w) => wordSet.has(w),
    makePrompts(n) {
      const out = [], used = new Set();
      let guard = 0;
      while (out.length < n && guard++ < n * 50) {
        const p = pickPattern(pickLength());
        if (used.has(p.ini)) continue;
        used.add(p.ini);
        const familiar = p.words.filter((w) => common.has(w));
        const pool = familiar.length ? familiar : p.words;
        out.push({ ini: p.ini, sample: pool[Math.floor(Math.random() * pool.length)], answers: p.words.length });
      }
      // 사전이 아주 작아 서로 다른 패턴이 n개에 못 미치면, 이미 만든 문제를 돌려 쓴다
      for (let i = 0; out.length < n; i++) out.push(out[i % out.length]);
      return out;
    },
  };
}

module.exports = { loadDictionary, initials };
