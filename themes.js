'use strict';
// 주제(테마) 단어 목록 로더.  themes/*.txt  (첫 줄 "# 이름 이모지", 나머지는 공백/줄바꿈으로 구분된 단어)
const fs = require('fs');
const path = require('path');
const { initials } = require('./dict');

const LEN_WEIGHTS = [[2, 0.45], [3, 0.45], [4, 0.10]];
const MIN_PATTERNS = 30; // 한 판(24문제)을 겹침 없이 내려면 초성 패턴이 이만큼은 있어야 한다

function parseTheme(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  const head = (lines.find((l) => l.startsWith('#')) || '').replace(/^#\s*/, '').trim();
  const m = head.match(/^(.*?)\s*(\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u200D]*)?$/u);
  const id = path.basename(file, '.txt').replace(/^\d+_/, '');
  const name = (m && m[1]) || id;
  const emoji = (m && m[2]) || '🎯';
  const words = [...new Set(lines.filter((l) => !l.startsWith('#')).join(' ').split(/\s+/).filter((w) => /^[가-힣]{2,6}$/.test(w)))];
  return { id, name, emoji, words };
}

function buildTheme(t) {
  const set = new Set(t.words);
  const byLen = { 2: new Map(), 3: new Map(), 4: new Map() };
  for (const w of t.words) {
    const pools = byLen[w.length];
    if (!pools) continue;
    const ini = initials(w);
    if (!pools.has(ini)) pools.set(ini, []);
    pools.get(ini).push(w);
  }
  const patterns = Object.values(byLen).reduce((a, m) => a + m.size, 0);
  const lens = LEN_WEIGHTS.filter(([l]) => byLen[l].size > 0);
  return {
    id: t.id, name: t.name, emoji: t.emoji, size: set.size, patterns,
    has: (w) => set.has(w),
    makePrompts(n) {
      const used = new Set(), out = [];
      const draw = (allowRepeat) => {
        const total = lens.reduce((a, [, w]) => a + w, 0);
        let r = Math.random() * total, len = lens[0][0];
        for (const [l, w] of lens) { if ((r -= w) <= 0) { len = l; break; } }
        const keys = [...byLen[len].keys()].filter((k) => allowRepeat || !used.has(k));
        if (!keys.length) return null;
        const ini = keys[Math.floor(Math.random() * keys.length)];
        const list = byLen[len].get(ini);
        used.add(ini);
        return { ini, sample: list[Math.floor(Math.random() * list.length)], answers: list.length };
      };
      while (out.length < n) {
        const p = draw(false) || draw(true);
        if (!p) break;
        out.push(p);
      }
      return out;
    },
  };
}

function loadThemes(dir) {
  if (process.env.THEMES === '0') return { enabled: false, list: [], pick: () => null };
  dir = dir || process.env.THEMES_DIR || path.join(__dirname, 'themes');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.txt')).sort(); } catch { /* 폴더 없음 */ }
  const list = [];
  for (const f of files) {
    try {
      const th = buildTheme(parseTheme(path.join(dir, f)));
      if (th.patterns < MIN_PATTERNS) { console.warn(`[themes] ${f}: 초성 패턴 ${th.patterns}개(<${MIN_PATTERNS}) — 건너뜀`); continue; }
      list.push(th);
    } catch (e) { console.warn(`[themes] ${f} 읽기 실패: ${e.message}`); }
  }
  return {
    enabled: list.length > 0,
    list,
    // 직전 주제와 같은 것이 연달아 나오지 않게 한다
    pick(excludeId) {
      const c = list.length > 1 ? list.filter((t) => t.id !== excludeId) : list;
      return c.length ? c[Math.floor(Math.random() * c.length)] : null;
    },
  };
}

module.exports = { loadThemes };
