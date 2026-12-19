// 타자 레이싱 사운드 (Web Audio 합성 — 음원 파일 불필요)
// Sound.sfx('correct'), Sound.theme('lobby'|'race'|null), Sound.toggle('bgm'|'sfx')
const Sound = (() => {
  let ctx = null, master, sfxBus, bgmBus, noiseBuf;
  let wantTheme = null, playing = null, step = 0, nextTime = 0, timer = null;
  const stats = { notes: 0 };
  let pref = { bgm: true, sfx: true };
  try { Object.assign(pref, JSON.parse(localStorage.getItem('typingRaceSound') || '{}')); } catch {}
  const savePref = () => { try { localStorage.setItem('typingRaceSound', JSON.stringify(pref)); } catch {} };

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC();
      master = ctx.createGain(); master.gain.value = 0.9; master.connect(ctx.destination);
      sfxBus = ctx.createGain(); sfxBus.gain.value = pref.sfx ? 0.55 : 0; sfxBus.connect(master);
      bgmBus = ctx.createGain(); bgmBus.gain.value = pref.bgm ? 0.28 : 0; bgmBus.connect(master);
      noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    if (ctx.state === 'suspended') ctx.resume();
    return true;
  }

  const hz = (base, semi) => base * Math.pow(2, semi / 12);

  function tone(freq, t, dur, { type = 'square', vol = 0.2, to = null, dest = sfxBus, attack = 0.005 } = {}) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(dest);
    o.start(t); o.stop(t + dur + 0.05);
    stats.notes++;
  }
  function noise(t, dur, vol, { hp = 4000, dest = sfxBus } = {}) {
    const s = ctx.createBufferSource(); s.buffer = noiseBuf;
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = hp;
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f); f.connect(g); g.connect(dest);
    s.start(t); s.stop(t + dur + 0.05);
    stats.notes++;
  }
  const arp = (notes, t, gap, opts) => notes.forEach((n, i) => tone(n, t + i * gap, gap * 1.8, opts));

  // ── 효과음
  const SFX = {
    key:     (t) => tone(1500, t, 0.03, { type: 'square', vol: 0.05 }),
    click:   (t) => tone(700, t, 0.06, { type: 'square', vol: 0.12 }),
    correct: (t) => { tone(660, t, 0.09, { vol: 0.16 }); tone(990, t + 0.07, 0.14, { vol: 0.16 }); },
    boost:   (t) => { arp([523, 659, 784, 1047, 1319], t, 0.05, { type: 'square', vol: 0.15 }); noise(t, 0.4, 0.25, { hp: 1500 }); },
    wrong:   (t) => { tone(220, t, 0.32, { type: 'sawtooth', vol: 0.2, to: 90 }); noise(t, 0.15, 0.12, { hp: 800 }); },
    tick:    (t) => tone(880, t, 0.12, { type: 'square', vol: 0.18 }),
    go:      (t) => { tone(1320, t, 0.4, { type: 'square', vol: 0.2 }); tone(1760, t, 0.4, { type: 'triangle', vol: 0.15 }); },
    finish:  (t) => arp([523, 659, 784, 1047], t, 0.09, { type: 'square', vol: 0.18 }),
    win:     (t) => { arp([523, 659, 784, 1047, 784, 1047, 1319], t, 0.12, { type: 'square', vol: 0.18 }); tone(262, t, 0.9, { type: 'triangle', vol: 0.2 }); },
    lose:    (t) => arp([392, 349, 330, 262], t, 0.16, { type: 'triangle', vol: 0.22 }),
    buy:     (t) => { tone(988, t, 0.08, { vol: 0.18 }); tone(1319, t + 0.08, 0.3, { vol: 0.18 }); },
    error:   (t) => tone(180, t, 0.15, { type: 'square', vol: 0.12 }),
  };

  // ── BGM (스텝 시퀀서, 1스텝 = 8분음표)
  const THEMES = {
    lobby: { bpm: 104, lead: 261.63, bass: 65.41, wave: 'triangle',
      melody: [0,null,4,null,7,null,4,null, 9,null,7,null,4,null,2,null, 0,null,4,null,7,null,12,null, 11,null,9,null,7,null,null,null],
      roots: [0, -3, -7, -5], perChord: 8, drums: false },
    race: { bpm: 142, lead: 440, bass: 110, wave: 'square',
      melody: [0,null,3,null,7,null,3,null, 5,null,8,null,12,null,8,null, 7,null,10,null,14,null,10,null, 12,null,10,null,7,null,3,null],
      roots: [0, -4, -2, 0], perChord: 8, drums: true },
  };

  function playStep(th, i, t) {
    const len = th.melody.length;
    const m = th.melody[i % len];
    const stepDur = 60 / th.bpm / 2;
    if (m !== null) tone(hz(th.lead, m), t, stepDur * 1.6, { type: th.wave, vol: th.drums ? 0.09 : 0.12, dest: bgmBus });
    const root = th.roots[Math.floor((i % len) / th.perChord) % th.roots.length];
    if (th.drums) {
      tone(hz(th.bass, root + (i % 2 ? 12 : 0)), t, stepDur * 0.9, { type: 'sawtooth', vol: 0.13, dest: bgmBus });
      if (i % 4 === 0) tone(150, t, 0.12, { type: 'sine', vol: 0.5, to: 45, dest: bgmBus });   // 킥
      if (i % 2 === 1) noise(t, 0.04, 0.07, { hp: 7000, dest: bgmBus });                       // 하이햇
    } else if (i % 4 === 0) {
      tone(hz(th.bass, root), t, stepDur * 3.5, { type: 'sine', vol: 0.35, dest: bgmBus });
    }
  }

  function schedule() {
    if (!ctx || !playing) return;
    const th = THEMES[playing], stepDur = 60 / th.bpm / 2;
    while (nextTime < ctx.currentTime + 0.25) { playStep(th, step, nextTime); step++; nextTime += stepDur; }
  }
  function startLoop(name) {
    stopLoop();
    if (!ctx || !THEMES[name]) return;
    playing = name; step = 0; nextTime = ctx.currentTime + 0.08;
    timer = setInterval(schedule, 60); schedule();
  }
  function stopLoop() { clearInterval(timer); timer = null; playing = null; }

  function applyTheme() {
    if (!ctx || ctx.state !== 'running') return;
    if (wantTheme === playing) return;
    if (wantTheme) startLoop(wantTheme); else stopLoop();
  }

  return {
    stats,
    state: () => (ctx ? ctx.state : 'none'),
    pref: () => ({ ...pref }),
    // 첫 사용자 입력 때 호출 (브라우저 자동재생 정책)
    unlock() { if (ensure()) { applyTheme(); } },
    sfx(name) {
      if (!pref.sfx || !SFX[name]) return;
      if (!ensure()) return;
      SFX[name](ctx.currentTime + 0.01);
    },
    theme(name) { wantTheme = name; applyTheme(); },
    toggle(kind) {
      pref[kind] = !pref[kind]; savePref();
      if (ensure()) {
        const bus = kind === 'bgm' ? bgmBus : sfxBus, vol = kind === 'bgm' ? 0.28 : 0.55;
        bus.gain.setTargetAtTime(pref[kind] ? vol : 0, ctx.currentTime, 0.03);
        applyTheme();
      }
      return pref[kind];
    },
  };
})();
