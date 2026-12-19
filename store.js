// 플레이어 저장소
//  - DATABASE_URL 이 있으면 PostgreSQL (Render Postgres, Neon, Supabase 등 어디든)
//  - 없으면 로컬 JSON 파일 (개발용. Render 무료 웹 서비스는 디스크가 임시라 재시작 시 사라짐)
//
// 서버 로직은 동기식으로 프로필을 읽고 쓰므로, 접속(hello) 시점에 DB에서 불러와 메모리에 캐시하고
// 변경(touch)이 생기면 잠시 뒤 DB에 upsert 한다. 접속이 모두 끊기면 저장 후 캐시에서 제거한다.
// 단일 서버 인스턴스를 전제로 한다 (인스턴스를 여러 개 띄우면 캐시가 어긋남).

const fs = require('fs');
const path = require('path');

const newProfile = () => ({ nick: '손님', points: 0, xp: 0, owned: ['kickboard'], car: 'kickboard', wins: 0, races: 0 });
const FLUSH_DELAY_MS = 300;
const RETRY_INTERVAL_MS = 5000;

// 캐시/쓰기 대기열 로직은 두 저장소가 공유하고, 실제 읽기/쓰기만 backend 가 담당한다.
function createCachedStore(backend) {
  const cache = new Map();     // id -> { p, refs }
  const loading = new Map();   // id -> Promise (같은 id 동시 로딩 방지)
  const dirty = new Set();
  let timer = null, chain = Promise.resolve();

  function scheduleFlush() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, FLUSH_DELAY_MS);
  }

  // 쓰기는 한 줄로 직렬화한다. dirty 는 쓰기 "전에" 비운다: 쓰는 도중 값이 또 바뀌면 touch 가 다시 dirty 로
  // 만들어 다음 flush 에서 저장되므로 변경이 유실되지 않는다. 실패하면 dirty 로 되돌려 주기적으로 재시도한다.
  function flush() {
    chain = chain.then(async () => {
      if (!dirty.size) return;
      const ids = [...dirty];
      dirty.clear();
      try {
        await backend.saveMany(ids.map((id) => [id, cache.get(id)?.p]).filter(([, p]) => p));
      } catch (e) {
        ids.forEach((id) => dirty.add(id));
        console.error('[db] 저장 실패, 재시도 예정:', e.message);
      }
    });
    return chain;
  }
  const retry = setInterval(() => { if (dirty.size) flush(); }, RETRY_INTERVAL_MS);
  retry.unref();

  return {
    mode: backend.mode,
    init: () => backend.init(),

    // 접속 시 호출: 프로필을 불러오고(없으면 새로 만들고) 참조 수를 올린다.
    async acquire(id) {
      let e = cache.get(id);
      if (!e) {
        if (!loading.has(id)) {
          loading.set(id, backend.load(id).then((row) => {
            const entry = { p: row || newProfile(), refs: 0 };
            cache.set(id, entry);
            if (!row) { dirty.add(id); scheduleFlush(); }
            return entry;
          }).finally(() => loading.delete(id)));
        }
        e = await loading.get(id);
      }
      e.refs++;
      return e.p;
    },
    // 캐시에 있는 프로필 (접속 중인 플레이어는 항상 있음)
    get(id) {
      const e = cache.get(id);
      if (e) return e.p;
      const entry = { p: newProfile(), refs: 0 };   // 방어: 정상 흐름에서는 도달하지 않음
      cache.set(id, entry); dirty.add(id); scheduleFlush();
      return entry.p;
    },
    // 프로필을 바꾼 뒤 호출
    touch(id) { if (cache.has(id)) { dirty.add(id); scheduleFlush(); } },
    // 접속 종료 시 호출: 마지막 접속이면 저장 후 캐시에서 제거
    async release(id) {
      const e = cache.get(id);
      if (!e) return;
      e.refs--;
      if (e.refs > 0) return;
      await flush();
      const cur = cache.get(id);
      if (cur && cur.refs <= 0 && !dirty.has(id)) cache.delete(id);
    },
    flush,
    async close() { clearInterval(retry); clearTimeout(timer); await flush(); await backend.close(); },
    stats: () => ({ cached: cache.size, dirty: dirty.size }),
  };
}

// ───────── PostgreSQL ─────────
const SCHEMA = `
CREATE TABLE IF NOT EXISTS players (
  id         text PRIMARY KEY,
  nick       text        NOT NULL DEFAULT '손님',
  points     integer     NOT NULL DEFAULT 0,
  xp         integer     NOT NULL DEFAULT 0,
  owned      text[]      NOT NULL DEFAULT ARRAY['kickboard'],
  car        text        NOT NULL DEFAULT 'kickboard',
  wins       integer     NOT NULL DEFAULT 0,
  races      integer     NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);`;
const UPSERT = `
INSERT INTO players (id, nick, points, xp, owned, car, wins, races)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (id) DO UPDATE SET
  nick = EXCLUDED.nick, points = EXCLUDED.points, xp = EXCLUDED.xp, owned = EXCLUDED.owned,
  car = EXCLUDED.car, wins = EXCLUDED.wins, races = EXCLUDED.races, updated_at = now();`;

function pgBackend(rawUrl) {
  const { Pool } = require('pg');

  // sslmode 는 URL 에서 읽어 직접 해석한다 (URL 의 sslmode 가 ssl 옵션을 덮어써서 인증서 검증이 의도치 않게 켜지는 것을 방지)
  const u = new URL(rawUrl);
  const mode = (u.searchParams.get('sslmode') || '').toLowerCase();
  u.searchParams.delete('sslmode');
  const isLocal = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  const isRenderInternal = /^dpg-[a-z0-9-]+$/.test(u.hostname);   // Render 내부 주소는 도메인이 없음 (외부 주소는 .render.com 이 붙음)
  let ssl;
  if (process.env.PGSSL === 'disable' || mode === 'disable') ssl = false;
  else if (mode === 'verify-full' || mode === 'verify-ca') ssl = true;
  else if (mode) ssl = { rejectUnauthorized: false };                          // require / prefer / allow
  else ssl = isLocal || isRenderInternal ? false : { rejectUnauthorized: false }; // sslmode 가 없으면 로컬·내부망만 평문

  const pool = new Pool({ connectionString: u.toString(), ssl, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 15000 });
  // Neon 등은 유휴 연결을 서버 쪽에서 끊는다. 풀이 이 에러로 프로세스를 죽이지 않도록 처리 (다음 쿼리 때 새 연결을 만든다)
  pool.on('error', (e) => console.error('[db] 유휴 연결 오류(무시, 자동 재연결):', e.message));

  const toRow = (r) => ({ nick: r.nick, points: r.points, xp: r.xp, owned: r.owned, car: r.car, wins: r.wins, races: r.races });
  return {
    mode: `PostgreSQL (${u.hostname}${u.port ? ':' + u.port : ''}${u.pathname})`,
    async init() {
      // Neon 이 잠들어 있으면 첫 연결이 느리거나 실패할 수 있어 몇 번 재시도
      let lastErr;
      for (let i = 1; i <= 5; i++) {
        try { await pool.query(SCHEMA); return; } catch (e) { lastErr = e; console.error(`[db] 연결 실패 (${i}/5): ${e.message}`); await new Promise((r) => setTimeout(r, 2000 * i)); }
      }
      throw lastErr;
    },
    async load(id) {
      const { rows } = await pool.query('SELECT nick, points, xp, owned, car, wins, races FROM players WHERE id = $1', [id]);
      return rows[0] ? toRow(rows[0]) : null;
    },
    // 한 트랜잭션으로 묶어 저장 (일부만 저장되는 일 없음)
    async saveMany(items) {
      if (!items.length) return;
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        for (const [id, p] of items) await c.query(UPSERT, [id, p.nick, p.points, p.xp, p.owned, p.car, p.wins, p.races]);
        await c.query('COMMIT');
      } catch (e) {
        try { await c.query('ROLLBACK'); } catch {}
        throw e;
      } finally { c.release(); }
    },
    close: () => pool.end(),
  };
}

// ───────── JSON 파일 (개발용 폴백) ─────────
function fileBackend(file) {
  let data = {};
  return {
    mode: `JSON 파일 (${file}) — 재시작 시 사라질 수 있음, 서비스에는 DATABASE_URL 을 설정하세요`,
    async init() { try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; } },
    async load(id) { return data[id] ? { ...newProfile(), ...data[id] } : null; },
    async saveMany(items) {
      for (const [id, p] of items) data[id] = p;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, file);   // 쓰는 도중 종료돼도 파일이 깨지지 않게
    },
    async close() {},
  };
}

function createStore() {
  const url = process.env.DATABASE_URL;
  const backend = url ? pgBackend(url) : fileBackend(process.env.DATA_FILE || path.join(__dirname, 'data', 'players.json'));
  return createCachedStore(backend);
}

module.exports = { createStore };
