// 자동차 데이터. 등급(tier)이 오를수록 레벨 제한이 높아지고 옵션 효과가 좋아집니다.
// 옵션: speed(전진 거리 보너스), shield(오답 페널티 감소), boost(부스트 확률), skips(문제 건너뛰기 횟수), hints(첫 글자 힌트 횟수)

const TIER_STATS = [
  { speed: 0.0,  shield: 0.0,  boost: 0.0,  skips: 0, hints: 0 },
  { speed: 0.03, shield: 0.0,  boost: 0.0,  skips: 0, hints: 0 },
  { speed: 0.06, shield: 0.1,  boost: 0.0,  skips: 0, hints: 0 },
  { speed: 0.09, shield: 0.15, boost: 0.05, skips: 1, hints: 0 },
  { speed: 0.12, shield: 0.2,  boost: 0.08, skips: 1, hints: 1 },
  { speed: 0.16, shield: 0.25, boost: 0.12, skips: 2, hints: 1 },
  { speed: 0.2,  shield: 0.3,  boost: 0.15, skips: 2, hints: 2 },
  { speed: 0.25, shield: 0.35, boost: 0.2,  skips: 3, hints: 2 },
  { speed: 0.3,  shield: 0.4,  boost: 0.25, skips: 3, hints: 3 },
];

// [id, 이름, 이모지, 가격, 등급]
const RAW = [
  ['kickboard', '킥보드', '🛴', 0, 0],
  ['bicycle', '자전거', '🚲', 100, 1],
  ['ray', '레이', '🚐', 150, 1],
  ['morning', '모닝', '🚗', 250, 2],
  ['avante', '아반떼', '🚙', 300, 2],
  ['k3', 'K3', '🚗', 450, 3],
  ['sorento', '쏘렌토', '🚙', 550, 3],
  ['santafe', '싼타페', '🚙', 800, 4],
  ['grandeur', '그랜저', '🚘', 900, 4],
  ['k9', 'K9', '🚘', 1300, 5],
  ['x5', 'BMW X5', '🚙', 1400, 5],
  ['benz_e', '벤츠 E', '🚘', 2000, 6],
  ['taycan', '포르쉐 타이칸', '🏎️', 2300, 6],
  ['tesla_s', '테슬라 S', '🏎️', 3000, 7],
  ['aventador', '람보르기니 아벤타도르', '🏎️', 3800, 7],
  ['f8', '페라리 F8', '🏎️', 5000, 8],
];

const CARS = RAW.map(([id, name, emoji, price, tier], i) => {
  const s = { ...TIER_STATS[tier] };
  // 같은 등급 안에서 첫 번째 차는 속도형, 두 번째 차는 보조형
  const pairFirst = RAW.findIndex((r) => r[4] === tier) === i;
  const pairSize = RAW.filter((r) => r[4] === tier).length;
  if (pairSize === 2) {
    if (pairFirst) s.speed = +(s.speed + 0.02).toFixed(2);
    else { s.shield = +(s.shield + 0.1).toFixed(2); s.hints += 1; }
  }
  return { id, name, emoji, price, tier, levelReq: tier + 1, ...s };
});

const CAR_MAP = Object.fromEntries(CARS.map((c) => [c.id, c]));

module.exports = { CARS, CAR_MAP };
