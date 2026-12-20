// 단어 사전 로더 + 초성 문제 출제
//  - dict/words.txt (tools/build-dict.js 가 표준국어대사전/우리말샘 데이터에서 만든 파일)가 있으면 그것을 사용하고 정답 판정도 사전 기준(엄격)으로 한다.
//  - 없으면 내장 소형 목록(words.js)으로 동작한다 (정답 판정은 서버가 항상 사전 기준으로 하므로 이 목록의 단어만 정답).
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
const MIN_ANSWERS_BIG = { 2: 40, 3: 12, 4: 5 };      // 외부 사전의 시작 기준 (작은 사전이면 아래 FLOOR 까지 자동으로 낮춤)
const MIN_ANSWERS_SMALL = { 2: 1, 3: 1, 4: 1 };      // 내장 소형 목록(느슨한 모드)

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
  let familiarCount = 0;
  if (external) {   // build-dict.js 가 한국어기초사전의 초급·중급 단어를 familiar.txt 로 따로 저장해 둔 경우 (익숙한 단어)
    try {
      for (const w of fs.readFileSync(path.join(path.dirname(dictFile), 'familiar.txt'), 'utf8').split(/\r?\n/)) {
        const t = w.trim(); if (t && wordSet.has(t)) { common.add(t); familiarCount++; }
      }
    } catch {}
  }

  // 초성 패턴 색인 (2~4글자)
  const byPattern = new Map();
  for (const w of words) {
    if (!LENGTH_WEIGHTS[w.length]) continue;
    const ini = initials(w);
    let a = byPattern.get(ini);
    if (!a) byPattern.set(ini, (a = []));
    a.push(w);
  }
  // 정답이 min 개 이상인 패턴만 문제로 쓴다 (사전 단어만 정답일 때 정답이 1~2개뿐인 문제는 불공평하다).
  //  - 외부 사전: 큰 기준에서 시작해, 출제 가능한 패턴이 MIN_VARIETY 에 못 미치면 기준을 절반씩 낮추되 FLOOR 아래로는 내리지 않는다.
  //  - 내장 소형 목록(약 250단어): 패턴마다 정답이 적을 수밖에 없어 기준을 두지 않는다 (개발·테스트용).
  const MIN_VARIETY = 150, FLOOR = { 2: 8, 3: 4, 4: 4 };
  const buildPools = (m) => {
    const out = { 2: [], 3: [], 4: [] };    // 길이별 출제 가능 패턴 [{ini, words, weight}]
    for (const [ini, ws] of byPattern) {
      const len = ini.length;
      if (ws.length < m[len]) continue;
      // 흔한 패턴을 더 자주, 단 쏠리지 않게(제곱근). 익숙한 단어(초급·중급 등)가 답에 있는 패턴은 더 자주
      const fam = common.size ? ws.reduce((n, w) => n + (common.has(w) ? 1 : 0), 0) : 0;
      out[len].push({ ini, words: ws, weight: Math.sqrt(Math.min(ws.length, 400)) * (fam ? 1 + Math.min(fam, 9) / 9 : 1) });
    }
    return out;
  };
  const countPools = (p) => Object.values(p).reduce((n, a) => n + a.length, 0);
  let min = external ? { ...MIN_ANSWERS_BIG } : { ...MIN_ANSWERS_SMALL };
  let pools = buildPools(min);
  while (external && countPools(pools) < MIN_VARIETY && Object.keys(min).some((l) => min[l] > FLOOR[l])) {
    for (const l of Object.keys(min)) min[l] = Math.max(FLOOR[l], Math.floor(min[l] / 2));
    pools = buildPools(min);
  }
  if (!countPools(pools)) {   // 사전이 아주 작아 하한선으로도 문제를 못 만드는 경우: 마지막 수단으로 기준 없이 출제
    console.warn('[dict] 사전이 작아서 정답이 적은 초성도 문제로 냅니다. 단어를 더 추가하는 것을 권장합니다.');
    min = { ...MIN_ANSWERS_SMALL }; pools = buildPools(min);
  }
  for (const len of Object.keys(pools)) pools[len].total = pools[len].reduce((a, p) => a + p.weight, 0);
  const usable = countPools(pools);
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
    source, external, size: wordSet.size, patterns: usable, familiar: familiarCount, minAnswers: { ...min },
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
