// 타자 레이싱(초성 단어 게임) 멀티플레이 서버
// 실행: npm install && npm start  (기본 포트 3000, Render는 PORT 환경변수 자동 사용)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { loadDictionary, initials } = require('./dict');
const { loadThemes } = require('./themes');
const { CARS, CAR_MAP } = require('./cars');
const { createStore } = require('./store');

// ───────── 설정 ─────────
const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 10;
const TRACK_LEN = 100;       // 결승선까지의 거리
const BASE_STEP = 8;         // 정답 1개당 기본 전진 거리
const PROMPT_COUNT = 24;     // 한 판에 미리 만들어 두는 문제 수
const WRONG_STUN_MS = 1200;  // 오답 시 입력 정지 시간
const RACE_TIMEOUT_MS = 150000;
const POINTS = { 1: 100, 2: 50 };   // 1등, 2등 포인트
const SOLO_POINTS = 20;             // 혼자 플레이(상대 없음) 1등 포인트
const XP_BASE = 20, XP_WIN = 30, XP_SECOND = 15;
const XP_PER_LEVEL = 100;

// ───────── 사전 / 초성 문제 (dict.js) ─────────
// dict/words.txt(표준국어대사전·우리말샘에서 변환한 사전)가 있으면 사전에 있는 단어만 정답으로 인정한다.
// 정답 판정은 항상 사전 기준이다 (초성이 맞아도 사전에 없는 글자 조합은 오답). 개발 중 테스트용으로만 STRICT_DICT=0 으로 끌 수 있다.
// 사전 파일이 없으면 내장 소형 목록(약 250단어)만 정답으로 인정되므로 실서비스에서는 사전을 꼭 넣어야 한다.
// REQUIRE_DICT=1 이면 사전 파일이 없을 때 서버가 시작되지 않는다 (배포에서 사전이 빠지는 사고 방지).
const DICT = loadDictionary();
const STRICT_DICT = process.env.STRICT_DICT !== '0';
if (process.env.REQUIRE_DICT === '1' && !DICT.external) {
  console.error('[dict] REQUIRE_DICT=1 인데 사전 파일(dict/words.txt 또는 DICT_FILE)을 찾지 못했습니다. 종료합니다.');
  process.exit(1);
}
if (STRICT_DICT && !DICT.external) console.warn('[dict] ⚠ 사전 파일이 없어 내장 소형 목록의 단어만 정답으로 인정됩니다. tools/build-dict.js 로 사전을 만들어 dict/ 에 넣으세요.');

const THEMES = loadThemes();
if (THEMES.enabled) console.log(`[themes] ${THEMES.list.length}개 주제: ${THEMES.list.map((t) => t.emoji + t.name + '(' + t.size + ')').join(' ')}`);
else console.log('[themes] 주제 없음 — 일반 사전으로 진행합니다.');
const missLogged = new Set();

// 결과: {ok:true} 또는 {ok:false, reason:'wrong'|'notword'|'offtheme'}
function validate(text, ini, theme) {
  if (text.length !== ini.length || !/^[가-힣]+$/.test(text) || initials(text) !== ini) return { ok: false, reason: 'wrong' };
  if (!STRICT_DICT) return { ok: true };
  if (theme && theme.has(text)) return { ok: true };
  if (DICT.external) {
    if (theme) {
      if (DICT.has(text)) {
        const k = theme.id + ':' + text;
        if (missLogged.size < 5000 && !missLogged.has(k)) { missLogged.add(k); console.log(`[theme-miss] ${theme.name}: ${text}`); }
        return { ok: false, reason: 'offtheme' };
      }
      return { ok: false, reason: 'notword' };
    }
    return DICT.has(text) ? { ok: true } : { ok: false, reason: 'notword' };
  }
  return DICT.has(text) ? { ok: true } : { ok: false, reason: 'wrong' };
}

// ───────── 플레이어 저장소 (store.js: DATABASE_URL 이 있으면 PostgreSQL, 없으면 JSON 파일) ─────────
// 접속(hello) 때 DB에서 불러와 메모리에 두고, 값을 바꾼 뒤 store.touch(id) 로 저장 예약한다.
const store = createStore();
const levelOf = (p) => Math.floor(p.xp / XP_PER_LEVEL) + 1;
const getProfile = (id) => store.get(id);
function applyNick(id, nick) {
  const prof = store.get(id);
  const n = String(nick || '').trim().slice(0, 12);
  if (n) { prof.nick = n; store.touch(id); }
  return prof;
}
const publicProfile = (p) => ({ ...p, level: levelOf(p), nextLevelXp: levelOf(p) * XP_PER_LEVEL });

// ───────── 방/연결 관리 ─────────
const rooms = new Map();
let roomSeq = 1, aiSeq = 1;
const clients = new Set();

const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const broadcast = (room, msg) => { for (const p of room.players.values()) if (!p.ai) send(p.ws, msg); };

function roomState(room) {
  return {
    id: room.id, name: room.name, host: room.host, max: room.max, state: room.state, private: room.private,
    players: [...room.players.values()].map((p) => ({ id: p.id, nick: p.nick, ai: p.ai, carId: p.carId })),
  };
}
function lobbyList() {
  return [...rooms.values()]
    .filter((r) => r.state === 'waiting' && !r.private)
    .map((r) => ({ id: r.id, name: r.name, count: r.players.size, max: r.max, host: r.players.get(r.host)?.nick }));
}
function pushLobby() {
  const list = lobbyList();
  for (const ws of clients) if (!ws.roomId) send(ws, { type: 'rooms', rooms: list });
}
function pushRoom(room) { broadcast(room, { type: 'room', room: roomState(room) }); }

function createRoom(ws, { name, max, ai, isPrivate }) {
  const prof = getProfile(ws.pid);
  const room = {
    id: String(roomSeq++), name: String(name || `${prof.nick}의 방`).slice(0, 20),
    max: Math.min(MAX_PLAYERS, Math.max(2, parseInt(max) || MAX_PLAYERS)),
    host: ws.pid, state: 'waiting', private: !!isPrivate, players: new Map(), race: null,
  };
  rooms.set(room.id, room);
  addHuman(room, ws);
  const aiCount = Math.min(Math.max(0, parseInt(ai) || 0), room.max - 1);
  for (let i = 0; i < aiCount; i++) addAI(room);
  return room;
}
function addHuman(room, ws) {
  const prof = getProfile(ws.pid);
  room.players.set(ws.pid, { id: ws.pid, nick: prof.nick, ai: false, ws, carId: prof.car });
  ws.roomId = room.id;
}
function addAI(room) {
  if (room.players.size >= room.max) return false;
  const humans = [...room.players.values()].filter((p) => !p.ai);
  const avgTier = humans.length ? Math.round(humans.reduce((a, p) => a + CAR_MAP[p.carId].tier, 0) / humans.length) : 0;
  const tier = Math.max(0, Math.min(8, avgTier + Math.floor(Math.random() * 3) - 1));
  const choices = CARS.filter((c) => c.tier === tier);
  const car = choices[Math.floor(Math.random() * choices.length)];
  const id = `ai-${aiSeq++}`;
  const names = ['번개', '로켓', '질주왕', '터보', '쌩쌩이', '바람돌이', '드리프트', '초성왕', '타자신', '속도광'];
  room.players.set(id, { id, nick: `🤖${names[Math.floor(Math.random() * names.length)]}`, ai: true, carId: car.id });
  return true;
}

function leaveRoom(ws) {
  const room = rooms.get(ws.roomId);
  ws.roomId = null;
  if (!room) return;
  room.players.delete(ws.pid);
  if (room.race) delete room.race.st[ws.pid];
  const humans = [...room.players.values()].filter((p) => !p.ai);
  if (!humans.length) { destroyRoom(room); pushLobby(); return; }
  if (room.host === ws.pid) room.host = humans[0].id;
  if (room.state === 'racing') checkRaceEnd(room);
  if (rooms.has(room.id)) pushRoom(room);
  pushLobby();
}
function destroyRoom(room) {
  clearInterval(room.tick); clearTimeout(room.timeout);
  rooms.delete(room.id);
}

// ───────── 레이스 ─────────
const themeInfo = (t) => (t ? { id: t.id, name: t.name, emoji: t.emoji } : null);

function startRace(room) {
  if (room.state !== 'waiting') return;
  room.state = 'countdown';
  pushRoom(room);
  room.theme = THEMES.pick(room.lastTheme);
  room.lastTheme = room.theme ? room.theme.id : null;
  broadcast(room, { type: 'countdown', seconds: 3, theme: themeInfo(room.theme) });
  setTimeout(() => { if (rooms.has(room.id) && room.state === 'countdown') beginRace(room); }, 3000);
  pushLobby();
}

function beginRace(room) {
  const theme = room.theme || null;
  const prompts = theme ? theme.makePrompts(PROMPT_COUNT) : DICT.makePrompts(PROMPT_COUNT);
  const st = {};
  const now = Date.now();
  for (const p of room.players.values()) {
    const car = CAR_MAP[p.carId];
    st[p.id] = {
      idx: 0, pos: 0, stunUntil: 0, skips: car.skips, hints: car.hints, done: false, finishedAt: 0,
      nextAt: now + 2500 + Math.random() * 2500, // AI용
    };
  }
  room.race = { theme, prompts, st, startedAt: now, finishOrder: [] };
  room.state = 'racing';
  broadcast(room, {
    type: 'race_start', trackLen: TRACK_LEN, theme: themeInfo(theme),
    lanes: [...room.players.values()].map((p) => ({ id: p.id, nick: p.nick, ai: p.ai, carId: p.carId })),
  });
  for (const p of room.players.values()) if (!p.ai) sendPrompt(room, p);
  room.tick = setInterval(() => tick(room), 250);
  room.timeout = setTimeout(() => endRace(room), RACE_TIMEOUT_MS);
  pushRoom(room);
}

function sendPrompt(room, p) {
  const s = room.race.st[p.id];
  const pr = room.race.prompts[s.idx];
  send(p.ws, { type: 'prompt', idx: s.idx, ini: pr.ini, skips: s.skips, hints: s.hints });
}

function advance(room, p, { gain = true } = {}) {
  const r = room.race, s = r.st[p.id], car = CAR_MAP[p.carId];
  let boosted = false;
  if (gain) {
    let step = BASE_STEP * (1 + car.speed);
    if (Math.random() < car.boost) { step *= 1.6; boosted = true; }
    s.pos = Math.min(TRACK_LEN, s.pos + step);
  }
  s.idx = Math.min(s.idx + 1, r.prompts.length - 1);
  if (s.pos >= TRACK_LEN) {
    s.done = true; s.finishedAt = Date.now();
    r.finishOrder.push(p.id);
    broadcast(room, { type: 'finished', id: p.id, nick: p.nick, place: r.finishOrder.length });
    checkRaceEnd(room);
  } else if (!p.ai) {
    if (gain) send(p.ws, { type: 'correct', boosted, pos: s.pos });
    sendPrompt(room, p);
  }
}

function tick(room) {
  if (room.state !== 'racing') return;
  const r = room.race, now = Date.now();
  for (const p of room.players.values()) {
    const s = r.st[p.id];
    if (!p.ai || !s || s.done) continue;
    if (now >= s.nextAt) {
      advance(room, p);
      const car = CAR_MAP[p.carId];
      // AI 입력 간격: 약 2.2~5초, 차가 좋을수록 약간 빨라짐
      s.nextAt = now + (2200 + Math.random() * 2800) * (1 - car.tier * 0.02);
    }
  }
  if (room.state !== 'racing') return;
  broadcast(room, {
    type: 'progress',
    pos: Object.fromEntries(Object.entries(r.st).map(([id, s]) => [id, +s.pos.toFixed(1)])),
  });
}

function checkRaceEnd(room) {
  if (room.state !== 'racing') return;
  const r = room.race;
  const humansLeft = [...room.players.values()].some((p) => !p.ai && r.st[p.id] && !r.st[p.id].done);
  if (!humansLeft) endRace(room);
}

function endRace(room) {
  if (room.state !== 'racing') return;
  clearInterval(room.tick); clearTimeout(room.timeout);
  const r = room.race;
  const entries = [...room.players.values()].filter((p) => r.st[p.id]);
  entries.sort((a, b) => {
    const sa = r.st[a.id], sb = r.st[b.id];
    if (sa.done && sb.done) return r.finishOrder.indexOf(a.id) - r.finishOrder.indexOf(b.id);
    if (sa.done) return -1;
    if (sb.done) return 1;
    return sb.pos - sa.pos;
  });
  const solo = entries.length === 1;
  const ranking = entries.map((p, i) => {
    const rank = i + 1;
    let points = 0, xp = 0;
    if (!p.ai) {
      points = solo ? (rank === 1 ? SOLO_POINTS : 0) : POINTS[rank] || 0;
      xp = XP_BASE + (solo ? 0 : rank === 1 ? XP_WIN : rank === 2 ? XP_SECOND : 0);
      const prof = getProfile(p.id);
      prof.points += points; prof.xp += xp; prof.races += 1;
      if (rank === 1 && !solo) prof.wins += 1;
      store.touch(p.id);
    }
    return { id: p.id, nick: p.nick, ai: p.ai, carId: p.carId, rank, pos: +r.st[p.id].pos.toFixed(1), done: r.st[p.id].done, points, xp };
  });
  const theme = r.theme;
  room.state = 'waiting';
  room.race = null;
  for (const p of room.players.values()) {
    if (!p.ai) send(p.ws, { type: 'result', theme: themeInfo(theme), ranking, profile: publicProfile(getProfile(p.id)) });
  }
  pushRoom(room);
  pushLobby();
}

function onAnswer(ws, text) {
  const room = rooms.get(ws.roomId);
  if (!room || room.state !== 'racing') return;
  const p = room.players.get(ws.pid), s = room.race.st[ws.pid];
  if (!p || !s || s.done) return;
  const now = Date.now();
  if (now < s.stunUntil) return send(ws, { type: 'wrong', stunMs: s.stunUntil - now });
  text = String(text || '').trim().slice(0, 20);
  const pr = room.race.prompts[s.idx];
  const v = validate(text, pr.ini, room.race.theme);
  if (v.ok) return advance(room, p);
  const car = CAR_MAP[p.carId];
  const stun = Math.round(WRONG_STUN_MS * (1 - car.shield));
  s.stunUntil = now + stun;
  send(ws, { type: 'wrong', stunMs: stun, reason: v.reason });
}

// ───────── 메시지 처리 ─────────
const handlers = {
  async hello(ws, m) {
    if (ws.pid || ws.helloing) return;   // 접속당 hello 는 한 번만
    const id = String(m.playerId || '');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return send(ws, { type: 'error', message: '잘못된 플레이어 ID' });
    ws.helloing = true;
    try {
      await store.acquire(id);                  // DB에서 프로필 로드 (없으면 새로 생성)
    } catch (e) {
      ws.helloing = false;
      console.error('[db] 프로필 로드 실패:', e.message);
      return send(ws, { type: 'error', message: '서버 데이터베이스에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.' });
    }
    ws.helloing = false;
    if (ws.readyState !== 1) { store.release(id); return; }   // 로딩 중에 접속이 끊긴 경우
    ws.pid = id;
    const prof = applyNick(id, m.nick);
    send(ws, { type: 'welcome', profile: publicProfile(prof), cars: CARS, config: { maxPlayers: MAX_PLAYERS, points: POINTS } });
    send(ws, { type: 'rooms', rooms: lobbyList() });
  },
  set_nick(ws, m) {
    const prof = applyNick(ws.pid, m.nick);
    send(ws, { type: 'profile', profile: publicProfile(prof) });
  },
  list_rooms(ws) { send(ws, { type: 'rooms', rooms: lobbyList() }); },
  create_room(ws, m) {
    if (ws.roomId) return;
    const room = createRoom(ws, { name: m.name, max: m.max, ai: m.ai });
    pushRoom(room); pushLobby();
  },
  join_room(ws, m) {
    if (ws.roomId) return;
    const room = rooms.get(String(m.roomId));
    if (!room || room.state !== 'waiting') return send(ws, { type: 'error', message: '입장할 수 없는 방입니다.' });
    if (room.players.size >= room.max) return send(ws, { type: 'error', message: '방이 가득 찼습니다.' });
    addHuman(room, ws);
    pushRoom(room); pushLobby();
  },
  // 혼자 플레이: ai=true면 AI 3명과 대결, false면 완전 혼자
  solo(ws, m) {
    if (ws.roomId) return;
    const room = createRoom(ws, { name: m.ai ? 'AI 대결' : '혼자 연습', max: m.ai ? 4 : 2, ai: m.ai ? 3 : 0, isPrivate: true });
    pushRoom(room);
    startRace(room);
  },
  // 빠른 입장: 대기 중인 방이 있으면 입장, 없으면 혼자 플레이
  quick(ws, m) {
    if (ws.roomId) return;
    const open = [...rooms.values()].find((r) => r.state === 'waiting' && !r.private && r.players.size < r.max);
    if (open) return handlers.join_room(ws, { roomId: open.id });
    handlers.solo(ws, { ai: !!m.ai });
  },
  leave_room(ws) { leaveRoom(ws); send(ws, { type: 'left' }); send(ws, { type: 'rooms', rooms: lobbyList() }); },
  add_ai(ws) {
    const room = rooms.get(ws.roomId);
    if (!room || room.host !== ws.pid || room.state !== 'waiting') return;
    if (addAI(room)) { pushRoom(room); pushLobby(); }
  },
  remove_ai(ws) {
    const room = rooms.get(ws.roomId);
    if (!room || room.host !== ws.pid || room.state !== 'waiting') return;
    const ai = [...room.players.values()].reverse().find((p) => p.ai);
    if (ai) { room.players.delete(ai.id); pushRoom(room); pushLobby(); }
  },
  start(ws) {
    const room = rooms.get(ws.roomId);
    if (!room || room.host !== ws.pid) return;
    startRace(room);
  },
  answer(ws, m) { onAnswer(ws, m.text); },
  skip(ws) {
    const room = rooms.get(ws.roomId);
    if (!room || room.state !== 'racing') return;
    const p = room.players.get(ws.pid), s = room.race.st[ws.pid];
    if (!p || !s || s.done || s.skips <= 0 || Date.now() < s.stunUntil) return;
    s.skips -= 1;
    advance(room, p, { gain: false });
  },
  hint(ws) {
    const room = rooms.get(ws.roomId);
    if (!room || room.state !== 'racing') return;
    const s = room.race.st[ws.pid];
    if (!s || s.done || s.hints <= 0) return;
    s.hints -= 1;
    const sample = room.race.prompts[s.idx].sample;
    send(ws, { type: 'hint', idx: s.idx, text: sample[0] + '○'.repeat(sample.length - 1), hints: s.hints });
  },
  select_car(ws, m) {
    const prof = getProfile(ws.pid);
    if (!prof.owned.includes(m.carId)) return send(ws, { type: 'error', message: '보유하지 않은 차입니다.' });
    prof.car = m.carId; store.touch(ws.pid);
    const room = rooms.get(ws.roomId);
    if (room && room.state === 'waiting') { room.players.get(ws.pid).carId = m.carId; pushRoom(room); }
    send(ws, { type: 'profile', profile: publicProfile(prof) });
  },
  buy_car(ws, m) {
    const prof = getProfile(ws.pid), car = CAR_MAP[m.carId];
    if (!car) return send(ws, { type: 'error', message: '없는 차입니다.' });
    if (prof.owned.includes(car.id)) return send(ws, { type: 'error', message: '이미 보유 중입니다.' });
    if (levelOf(prof) < car.levelReq) return send(ws, { type: 'error', message: `레벨 ${car.levelReq} 이상이 필요합니다.` });
    if (prof.points < car.price) return send(ws, { type: 'error', message: '포인트가 부족합니다.' });
    prof.points -= car.price; prof.owned.push(car.id); store.touch(ws.pid);
    send(ws, { type: 'profile', profile: publicProfile(prof), notice: `${car.name} 구매 완료!` });
  },
};

// ───────── HTTP + WebSocket ─────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200); return res.end('ok'); }
  const urlPath = req.url.split('?')[0];
  const file = path.join(__dirname, 'public', urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 2048 });
wss.on('connection', (ws) => {
  clients.add(ws);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.type !== 'string') return;
    if (m.type !== 'hello' && !ws.pid) return;
    if (!Object.hasOwn(handlers, m.type)) return;
    try {
      const r = handlers[m.type](ws, m);
      if (r && r.catch) r.catch((e) => console.error(e));   // async 핸들러(hello)의 에러 처리
    } catch (e) { console.error(e); }
  });
  ws.on('close', () => {
    clients.delete(ws);
    if (ws.roomId) leaveRoom(ws);
    if (ws.pid) store.release(ws.pid).catch((e) => console.error('[db] release 실패:', e.message));   // 마지막 접속이면 저장 후 캐시 정리
  });
});
// 끊긴 연결 정리 + Render 무료 플랜 유휴 연결 유지
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 25000);

// ───────── 시작 / 종료 ─────────
// DB 준비(테이블 생성 포함)가 끝난 뒤에 접속을 받는다.
store.init().then(() => {
  server.listen(PORT, () => console.log(
    `타자 레이싱 서버 실행 중: http://localhost:${PORT}\n저장소: ${store.mode}\n` +
    `사전: ${DICT.source} (${DICT.size.toLocaleString()}단어${DICT.familiar ? `, 익숙한 단어 ${DICT.familiar.toLocaleString()}` : ''}, 출제 패턴 ${DICT.patterns.toLocaleString()}개) — 정답 판정: ${STRICT_DICT ? '사전 단어만 인정' : '초성만 맞으면 인정'}`));
}).catch((e) => { console.error('[db] 초기화 실패, 종료합니다:', e.message); process.exit(1); });

// Render 는 재배포/재시작 때 SIGTERM 을 보낸다 → 아직 저장 안 된 변경을 DB에 쓰고 종료
let closing = false;
async function shutdown(sig) {
  if (closing) return; closing = true;
  console.log(`${sig} 수신, 저장 후 종료합니다…`);
  setTimeout(() => process.exit(1), 8000).unref();   // 저장이 멈춰도 무한 대기하지 않음
  try { await store.close(); } catch (e) { console.error('[db] 종료 중 오류:', e.message); }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
