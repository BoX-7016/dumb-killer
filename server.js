/* 《笨蛋杀手》8 人好友房 · 游戏服务器
 * 纯 Node.js 零依赖：http + SSE（Server-Sent Events）实时推送 + POST 操作。
 * 局域网真多人 + AI 机器人补位，支持断线重连（60 秒宽限）。
 *
 * 运行：node server.js            （默认端口 3456，可用 PORT 环境变量修改）
 * 测试：DUMB_KILLER_TIMESCALE=30 node server.js   （整体加速 30 倍）
 *       DUMB_KILLER_DEBUG=1                        （公开状态附带 debugRoles，仅测试）
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3456;
const SCALE = process.env.DUMB_KILLER_TIMESCALE ? parseFloat(process.env.DUMB_KILLER_TIMESCALE) : 1;
const DEBUG = process.env.DUMB_KILLER_DEBUG === '1';

/* ---------------- 游戏常量（数值均为真实毫秒，加速模式下整体缩放） ---------------- */
const C = {
  SEATS_MAX: 10,
  SEATS: 8,                       // 默认人数
  ACTION_TIME: 5 * 60 * 1000,     // 默认 5 分钟行动时间
  ROUND: 20 * 1000,               // 采收轮 20 秒
  SWEEP_AT: 5 * 1000,             // 轮内第 5 秒开始扫条
  SWEEP_DUR: 4 * 1000,            // 扫条持续 4 秒
  GREEN_A: 0.55,                  // 绿色区起点（扫条进度 55%）
  GREEN_B: 0.80,                  // 绿色区终点（80%）
  CORN_GOAL: 48,
  MAX_MEET: 2,
  PET_AFTER: 30 * 1000,           // 开局 30 秒后才能发起会议
  MEET_GAP: 30 * 1000,            // 两次会议之间至少 30 秒行动时间
  PET_WIN: 10 * 1000,             // 会议申请 10 秒响应窗口
  PET_NEED: 2,                    // 需要 2 名额外响应者
  DISCUSS: 20 * 1000,             // 会议讨论 20 秒
  VOTE: 10 * 1000,                // 投票 10 秒
  SHOT_CD: 15 * 1000,             // 开枪冷却 15 秒
  BULLETS: 4,
  KILLS: 3,
  DANCE_DUR: 3 * 1000,            // 蹦迪模式：每轮开头 3 秒齐舞
  ACT_CD: 1200,                   // 动作防刷 1.2 秒
  ICON_CD: 2500,                  // 图标/气泡防刷 2.5 秒
  CHAT_CD: 1000,                  // 会议发言防刷 1 秒
  DC_GRACE: 60 * 1000,            // 掉线宽限 60 秒
  REVEAL_TO: 15 * 1000,           // 身份查看超时 15 秒
};

const HATS = ['红帽', '黄帽', '蓝帽', '绿帽'];
const PROPS = ['铃铛', '雨伞', '星星'];
const ACTIONS = ['拍手', '转圈', '挥手', '鞠躬', '跳舞', '蹲下', '比心', '学猫叫', '吹口哨', '敬礼'];
const WORDS = ['走你', '拿下', '拜拜', '闭嘴'];
const PRESET_SAYS = ['嘿嘿', '???', '收到', '嘘🤫', '就这？', '老板急了', '有内鬼', '稳了'];
const AVATARS = ['🐮', '🐷', '🐔', '🐸', '🐵', '🐰', '🐱', '🐶', '🦊', '🐼'];
const BOT_NAMES = ['小明', '小红', '阿强', '翠花', '大壮', '二丫', '铁蛋', '狗剩', '阿福', '小美'];
const GOOD_SIDES = new Set(['good', 'messenger', 'guard', 'mole']); // 好人阵营（含扩展身份）

/* 扩展身份包组合（按人数）：信使 N≥6、保安 N≥7、卧底 N≥9 */
function advancedRoles(N) {
  const roles = ['killer', 'boss'];
  if (N >= 6) roles.push('messenger');
  if (N >= 7) roles.push('guard');
  if (N >= 9) roles.push('mole');
  return roles;
}

/* 人数缩放：6-10 人时自动调整击杀/子弹/苞米目标 */
function scaleFor(seats) {
  const goods = seats - 2;
  let kills = 3, bullets = 4;
  if (seats <= 6) { kills = 2; bullets = 3; }
  else if (seats >= 9) { bullets = 5; }
  return { kills, bullets, cornGoal: goods * 8 };
}

function defaultCfg() {
  return { seats: 8, actionTime: C.ACTION_TIME, maxMeetings: 2, botLevel: 'normal', rolesMode: 'classic', password: null };
}

/* ---------------- 小工具 ---------------- */
const wall = (ms) => Math.round(ms / SCALE);           // 真实墙钟时长（测试加速用）
const rid = () => crypto.randomBytes(4).toString('hex');
const mkToken = () => crypto.randomBytes(12).toString('hex');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/* ---------------- 数据结构 ---------------- */
function mkSeat(i) {
  return {
    seat: i, name: null, bot: false, id: null, token: null,
    conn: null, connected: false, dcTimer: null,
    ready: false, revealReady: false,
    role: null, alive: true, hat: -1, prop: -1,
    lastAction: null, lastIcon: null, lastSay: null, pressed: false,
    harvestMine: null, vote: null, actAt: -Infinity, iconAt: -Infinity, chatAt: 0,
    guardUsed: false, guarded: -1, guess: -2,
    ai: null,
    stats: { icons: 0, actions: 0, says: 0, petitions: 0, wrongShots: 0, hits: 0, cornTries: 0, votesRight: 0, blocked: 0 },
  };
}

function mkRoom(code, mode) {
  return {
    code, mode: mode || 'normal', phase: 'lobby', hostSeat: 0, createdAt: Date.now(),
    revealDeadline: 0, dirty: false, lastSync: 0, tickWall: Date.now(),
    cfg: defaultCfg(),
    scores: {},                       // seat -> 连续局累计积分
    seats: Array.from({ length: C.SEATS_MAX }, (_, i) => mkSeat(i)),
    game: null,
  };
}

/* 连续精确时钟：tick 之间按墙钟插值，用于绿区/冷却等时间敏感校验 */
function preciseClock(room, g) {
  if (room.phase === 'playing' && (g.phase === 'action' || g.phase === 'petition')) {
    return g.clock + (Date.now() - room.tickWall) * SCALE;
  }
  return g.clock;
}

function mkGame(code, set) {
  return {
    code, bullets: set.bullets, kills: 0, corn: 0,
    set,
    targets: [], currentTarget: -1,
    clock: 0, startClock: 0, mclock: 0,
    phase: 'action', petition: null, meeting: null,
    meetingsHeld: 0, meetCdUntil: -Infinity,
    round: { n: 1, start: 0, gain: 0, pressed: [] },
    shotCdUntil: -Infinity,
    shotsFired: 0, shots: [], harvestLog: [], voteLog: [], logs: [], timeline: [], scoreBefore: {},
    win: null, winReason: null,
    dance: { round: -1, action: null, active: false, at: [] },
  };
}

function mkAI() {
  return {
    nextAct: rnd(3000, 9000), nextIcon: rnd(15000, 35000),
    pressRound: -1, pressAt: 0,
    codeDone: false, codeStep: 0, codeAt: 0, watchFrom: 0, retries: 0,
    killerSeat: -1, bossSeat: -1, confirmed: false, iconScan: -1,
    sawCode0: {}, lastScan: 0,
    hat: null, prop: null, hatAt: 0, propAt: 0,
    nextClue: rnd(4000, 8000), clueStage: 0,
    pendingShot: -1, shootAt: 0,
    nextPetTry: rnd(40000, 90000),
    voteSeat: -2, voteAt: 0, voteDecided: false,
    respondDone: false,
  };
}

const rooms = new Map();

/* ---------------- 持久化（玩家积分/称号墙/总局数，落盘 JSON） ---------------- */
const fsx = require('fs');
const pathx = require('path');
const STORE_FILE = process.env.DUMB_KILLER_STORE_FILE || pathx.join(__dirname, 'data', 'store.json');
let store = { players: Object.create(null), stats: { games: 0 } };
let saveTimer = null;
try {
  if (fsx.existsSync(STORE_FILE)) {
    const loaded = JSON.parse(fsx.readFileSync(STORE_FILE, 'utf8'));
    if (loaded && loaded.players && typeof loaded.players === 'object' && !Array.isArray(loaded.players)) {
      store.players = Object.assign(Object.create(null), loaded.players);
      store.stats.games = Number.isSafeInteger(loaded.stats && loaded.stats.games) ? loaded.stats.games : 0;
    }
  }
} catch (e) { /* 忽略损坏的存档 */ }

function saveStore() {
  try {
    fsx.mkdirSync(pathx.dirname(STORE_FILE), { recursive: true });
    const temporary = STORE_FILE + '.tmp';
    fsx.writeFileSync(temporary, JSON.stringify(store));
    fsx.renameSync(temporary, STORE_FILE);
  } catch (e) { /* 忽略写入失败 */ }
}

function persistGame(room) {
  store.stats.games++;
  const g = room.game;
  const awards = awardsFor(room);
  for (const s of room.seats) {
    if (!s.name) continue;
    const p = store.players[s.name] || (store.players[s.name] = { pts: 0, games: 0, titles: {} });
    p.games++;
    p.pts += (room.scores[s.seat] || 0) - (g.scoreBefore[s.seat] || 0);
    for (const a of awards) if (a.seat === s.seat) p.titles[a.title] = (p.titles[a.title] || 0) + 1;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveStore, 2000);
}

/* ---------------- 日志与广播 ---------------- */
function log(room, text, kind) {
  const g = room.game;
  if (!g) return;
  const event = { at: g.clock, text, kind };
  g.logs.push(event);
  g.timeline.push(event);
  if (g.logs.length > 400) g.logs.shift();
  room.dirty = true;
}

function broadcast(room) {
  for (const s of room.seats) {
    if (!s.name || s.bot || !s.conn) continue;
    const payload = { type: 'state', state: pub(room), priv: privFor(room, s) };
    try { s.conn.write(`data: ${JSON.stringify(payload)}\n\n`); } catch (e) { /* 忽略 */ }
  }
}

/* ---------------- 公开快照（所有玩家一致） ---------------- */
function pub(room) {
  const end = room.phase === 'ended' || room.phase === 'aborted';
  const N = room.game ? room.game.set.seats : room.cfg.seats;
  const seats = room.seats.slice(0, N).map((s) => ({
    seat: s.seat, nickname: s.name, bot: s.bot, avatar: AVATARS[s.seat],
    hat: s.hat, prop: s.prop, alive: s.alive, connected: s.connected,
    ready: s.ready, revealReady: s.revealReady,
    voted: (room.game && room.game.meeting && room.game.meeting.votes[s.seat] !== undefined) || false,
    lastAction: s.lastAction, lastIcon: (s.lastIcon && !s.lastIcon.anon) ? s.lastIcon : null, lastSay: s.lastSay, pressed: s.pressed,
  }));
  let game = null;
  if (room.game) {
    const g = room.game;
    const published = g.harvestLog.length ? g.harvestLog[g.harvestLog.length - 1].total : 0;
    game = {
      cfg: {
        actionTime: g.set.actionTime, round: C.ROUND, sweepAt: C.SWEEP_AT, sweepDur: C.SWEEP_DUR,
        greenA: C.GREEN_A, greenB: C.GREEN_B, cornGoal: g.set.cornGoal, maxMeetings: g.set.maxMeetings,
        petitionAfter: C.PET_AFTER, meetingGap: C.MEET_GAP, petitionWin: C.PET_WIN, petitionNeed: C.PET_NEED,
        discuss: C.DISCUSS, vote: C.VOTE, shotCd: C.SHOT_CD, bullets: g.set.bullets, killsNeeded: g.set.kills,
        danceDur: C.DANCE_DUR, seats: g.set.seats, botLevel: g.set.botLevel,
        actions: ACTIONS, words: WORDS, hats: HATS, props: PROPS, says: PRESET_SAYS,
      },
      clock: g.clock, startClock: g.startClock,
      running: room.phase === 'playing' && (g.phase === 'action' || g.phase === 'petition'),
      phase: g.phase, mclock: g.mclock,
      petition: g.petition,
      meeting: g.meeting ? {
        n: g.meeting.n, discuss: g.meeting.discuss, mclock: g.mclock,
        chat: g.meeting.chat.slice(-60),
        events: g.logs.filter((l) => l.kind === 'act' || l.kind === 'icon' || l.kind === 'say').slice(-80),
        votesCount: Object.keys(g.meeting.votes).length,
        aliveCount: g.meeting.aliveCount,
      } : null,
      meetingsHeld: g.meetingsHeld, meetingCdUntil: g.meetCdUntil,
      round: { n: g.round.n, start: g.round.start, pressed: g.round.pressed },
      corn: end ? g.corn : published,
      kills: g.kills, shotsFired: g.shotsFired,
      shots: g.shots,
      harvestLog: g.harvestLog,
      logs: g.logs.slice(-80),
      dance: g.dance,
      win: g.win, winReason: g.winReason,
      revealDeadline: room.phase === 'reveal' ? room.revealDeadline : null,
    };
    if (end) {
      game.targets = g.targets;
      game.voteLog = g.voteLog;
      game.identities = room.seats.slice(0, N).map((s) => ({ seat: s.seat, nickname: s.name, role: s.role, bot: s.bot }));
      game.timeline = g.timeline;
      game.awards = awardsFor(room);
      game.scores = room.seats.slice(0, N).filter((s) => s.name).map((s) => ({ seat: s.seat, nickname: s.name, pts: room.scores[s.seat] || 0 }));
      game.guesses = room.seats.slice(0, N).filter((s) => s.name && !s.alive && s.guess >= 0).map((s) => ({ seat: s.seat, nickname: s.name, guessed: room.seats[s.guess].name, right: room.seats[s.guess].role === 'boss' }));
    }
    if (DEBUG) game.debugRoles = Object.fromEntries(room.seats.filter((s) => s.name).map((s) => [s.seat, s.role]));
  }
  const running = room.phase === 'playing' && room.game && (room.game.phase === 'action' || room.game.phase === 'petition');
  return {
    type: 'state', room: room.code, mode: room.mode, phase: room.phase, hostSeat: room.hostSeat,
    settings: { seats: room.cfg.seats, actionTime: room.cfg.actionTime, maxMeetings: room.cfg.maxMeetings, botLevel: room.cfg.botLevel, rolesMode: room.cfg.rolesMode, hasPassword: !!room.cfg.password },
    lobbyScores: room.seats.slice(0, room.cfg.seats).filter((s) => s.name).map((s) => ({ seat: s.seat, nickname: s.name, pts: room.scores[s.seat] || 0 })),
    seats, game,
    clockAnchor: room.game ? { wall: Date.now(), clock: preciseClock(room, room.game), running, scale: SCALE } : null,
  };
}

/* ---------------- 私人信息（按座位下发） ---------------- */
function privFor(room, seat) {
  const p = {
    seat: seat.seat, host: seat.seat === room.hostSeat, role: null,
    code: null, target: null, bullets: null, shotCdUntil: null,
    guardLeft: null, guardedSeat: null, myGuess: null,
    harvestMine: null, myVote: null,
    canPetition: false, canRespond: false, revealDeadline: null,
    spectator: !seat.alive,
  };
  if (room.game) {
    const g = room.game;
    p.role = seat.role;
    p.code = (seat.role === 'boss' || seat.role === 'killer') ? g.code : null;
    if (seat.role === 'boss' && g.currentTarget >= 0) {
      const t = room.seats[g.currentTarget];
      p.target = { seat: t.seat, nickname: t.name, avatar: AVATARS[t.seat], hat: t.hat, prop: t.prop };
    }
    if (seat.role === 'killer') { p.bullets = g.bullets; p.shotCdUntil = g.shotCdUntil; }
    if (seat.role === 'guard') { p.guardLeft = seat.guardUsed ? 0 : 1; p.guardedSeat = seat.guarded >= 0 ? seat.guarded : null; }
    if (!seat.alive) { p.myGuess = seat.guess >= 0 ? seat.guess : null; }
    p.harvestMine = seat.harvestMine;
    p.myVote = seat.vote;
    if (room.phase === 'playing' && g.phase === 'action' && seat.alive &&
        g.meetingsHeld < g.set.maxMeetings && g.clock - g.startClock >= C.PET_AFTER &&
        g.clock >= g.meetCdUntil && !g.petition) p.canPetition = true;
    if (room.phase === 'playing' && g.petition && preciseClock(room, g) < g.petition.ends && seat.alive && seat.seat !== g.petition.seat &&
        !g.petition.responders.includes(seat.seat)) p.canRespond = true;
    p.revealDeadline = room.phase === 'reveal' ? room.revealDeadline : null;
  }
  return p;
}

/* ---------------- 胜负 ---------------- */
function win(room, side, reason) {
  const g = room.game;
  if (g.win) return;
  g.win = side; g.winReason = reason; g.phase = 'over';
  room.phase = 'ended';
  // 连续局积分：获胜方得分（卧底跟随老板杀手阵营）
  for (const s of room.seats) {
    if (!s.name || !s.role) continue;
    if (side === 'good' && GOOD_SIDES.has(s.role) && s.role !== 'mole') room.scores[s.seat] = (room.scores[s.seat] || 0) + 2;
    if (side === 'good' && s.role === 'mole') room.scores[s.seat] = (room.scores[s.seat] || 0) + 1;
    if (side === 'killers' && (s.role === 'boss' || s.role === 'killer' || s.role === 'mole')) room.scores[s.seat] = (room.scores[s.seat] || 0) + 3;
  }
  // 旁观席竞猜结算
  for (const s of room.seats) {
    if (!s.name || s.alive || s.guess < 0) continue;
    if (s.guess >= 0 && room.seats[s.guess] && room.seats[s.guess].role === 'boss') {
      room.scores[s.seat] = (room.scores[s.seat] || 0) + 1;
    }
  }
  // 持久化：玩家累计积分/称号/总局数
  try { persistGame(room); } catch (e) {}
  // 若在轮中结束（如苞米收满），补记最后一轮
  if (g.round && g.round.gain > 0) {
    const last = g.harvestLog[g.harvestLog.length - 1];
    if (!last || last.n !== g.round.n) g.harvestLog.push({ n: g.round.n, gain: g.round.gain, total: g.corn });
  }
  log(room, reason, 'sys');
  broadcast(room);
}

/* 结算称号（全部基于公开行为统计） */
function awardsFor(room) {
  const g = room.game;
  const out = [];
  const seats = room.seats.slice(0, g.set.seats);
  for (const s of seats) {
    if (!s.name) continue;
    const st = s.stats;
    if (s.role === 'killer' && st.hits >= 2) out.push({ seat: s.seat, title: '神枪手' });
    if (s.role === 'killer' && g.win === 'killers') out.push({ seat: s.seat, title: '冷血杀手' });
    if (s.role === 'boss' && g.win === 'killers') out.push({ seat: s.seat, title: '隐形老板' });
    if (s.role === 'mole' && g.win === 'killers') out.push({ seat: s.seat, title: '双面卧底' });
    if (s.role === 'guard' && st.blocked >= 1) out.push({ seat: s.seat, title: '守护神' });
    if (s.role === 'messenger' && g.win === 'good') out.push({ seat: s.seat, title: '隐形信使' });
    if (st.votesRight >= 1) out.push({ seat: s.seat, title: '铁好人' });
    if (st.petitions >= 1) out.push({ seat: s.seat, title: '开会王' });
    if (s.guess >= 0 && room.seats[s.guess] && room.seats[s.guess].role === 'boss') out.push({ seat: s.seat, title: '预言家' });
  }
  const mostWrong = Math.max(0, ...seats.filter((s) => s.name).map((s) => s.stats.wrongShots));
  const mostSocial = Math.max(0, ...seats.filter((s) => s.name).map((s) => s.stats.icons + s.stats.actions + s.stats.says));
  for (const s of seats) {
    if (!s.name) continue;
    if (s.stats.wrongShots >= 2 && s.stats.wrongShots === mostWrong) out.push({ seat: s.seat, title: '本局笨蛋' });
    if (s.stats.icons + s.stats.actions + s.stats.says >= 5 && s.stats.icons + s.stats.actions + s.stats.says === mostSocial && !out.some((a) => a.seat === s.seat && a.title === '本局笨蛋')) out.push({ seat: s.seat, title: '社交达人' });
  }
  return out;
}

/* ---------------- 目标 ---------------- */
function drawTarget(room, why) {
  const g = room.game;
  const goods = room.seats.filter((s) => s.alive && GOOD_SIDES.has(s.role));
  if (!goods.length) return;
  const t = pick(goods);
  g.currentTarget = t.seat;
  g.targets.push({ n: g.targets.length + 1, seat: t.seat, nickname: t.name, hat: t.hat, prop: t.prop, hit: false });
  log(room, `🎯 第 ${g.targets.length} 个目标已暗中发给老板（${why}）`, 'sys');
}

/* ---------------- 身份与开局 ---------------- */
function startGame(room) {
  const seats = room.seats;
  const N = room.cfg.seats;
  const scaled = scaleFor(N);
  const set = {
    seats: N, actionTime: room.cfg.actionTime, maxMeetings: room.cfg.maxMeetings,
    botLevel: room.cfg.botLevel, kills: scaled.kills, bullets: scaled.bullets, cornGoal: scaled.cornGoal,
  };
  // 空位用机器人补齐（仅前 N 个座位）
  const used = new Set(seats.filter((s) => s.name).map((s) => s.name));
  seats.forEach((s, i) => {
    if (i >= N) { s.name = null; s.bot = false; return; }
    if (!s.name) {
      s.bot = true;
      let n = null;
      for (const b of BOT_NAMES) { if (!used.has(b)) { n = b; break; } }
      if (!n) n = '机器人' + (i + 1);
      used.add(n); s.name = n; s.id = rid();
    }
  });
  // 6-8 人保留原装扮；9-10 人加入星星道具，保证线索组合唯一。
  const combos = [];
  const propCount = N > 8 ? PROPS.length : 2;
  for (let h = 0; h < HATS.length; h++) for (let p = 0; p < propCount; p++) combos.push([h, p]);
  shuffle(combos);
  for (let i = 0; i < N; i++) { seats[i].hat = combos[i][0]; seats[i].prop = combos[i][1]; }
  // 身份：杀手、老板、好人（扩展包：信使/保安/卧底）
  const idx = shuffle(Array.from({ length: N }, (_, i) => i));
  const advanced = room.cfg.rolesMode === 'advanced';
  const special = advanced ? advancedRoles(N) : ['killer', 'boss'];
  special.forEach((r, i) => { seats[idx[i]].role = r; });
  for (let i = special.length; i < N; i++) seats[idx[i]].role = 'good';
  // 保安/竞猜状态
  for (let i = 0; i < N; i++) { seats[i].guardUsed = false; seats[i].guarded = -1; seats[i].guess = -2; }
  // 两步接头暗号
  const acts = shuffle(ACTIONS.slice());
  const g = room.game = mkGame([acts[0], acts[1]], set);
  g.scoreBefore = { ...room.scores };
  // 机器人开局（先重置状态再抽目标）
  for (let i = 0; i < N; i++) {
    const s = seats[i];
    s.alive = true; s.revealReady = s.bot;
    s.stats = { icons: 0, actions: 0, says: 0, petitions: 0, wrongShots: 0, hits: 0, cornTries: 0, votesRight: 0, blocked: 0 };
    if (s.bot) s.ai = mkAI();
  }
  drawTarget(room, '开局');
  room.phase = 'reveal';
  room.revealDeadline = Date.now() + wall(C.REVEAL_TO);
  const specialCount = special.length - 2;
  log(room, `身份已发放：${N - 2 - specialCount} 好人、1 老板、1 杀手${specialCount ? ` + ${specialCount} 个隐藏身份（扩展包）` : ''}。请长按身份卡查看，确认后开局。`, 'sys');
  broadcast(room);
}

function beginPlaying(room) {
  if (room.phase !== 'reveal') return;
  const g = room.game;
  room.phase = 'playing';
  room.tickWall = Date.now();
  g.clock = 0; g.startClock = 0; g.mclock = 0;
  g.round = { n: 1, start: 0, gain: 0, pressed: [] };
  g.phase = 'action';
  log(room, '🎮 行动开始！好人掰苞米，老板传线索，杀手找目标。', 'sys');
  broadcast(room);
}

function checkReveal(room) {
  const humans = room.seats.filter((s) => s.name && !s.bot);
  if (humans.every((s) => s.revealReady || !s.connected)) beginPlaying(room);
}

function resetRoom(room) {
  room.phase = 'lobby'; room.game = null; room.revealDeadline = 0;
  for (const s of room.seats) {
    s.ready = false; s.revealReady = false; s.role = null; s.alive = true;
    s.hat = -1; s.prop = -1; s.lastAction = null; s.lastIcon = null; s.lastSay = null;
    s.pressed = false; s.harvestMine = null; s.vote = null; s.ai = null;
    s.actAt = -Infinity; s.iconAt = -Infinity;
    s.guardUsed = false; s.guarded = -1; s.guess = -2;
    s.stats = { icons: 0, actions: 0, says: 0, petitions: 0, wrongShots: 0, hits: 0, cornTries: 0, votesRight: 0, blocked: 0 };
  }
  broadcast(room);
}

/* ---------------- 玩家操作 ---------------- */
const err = (m) => ({ ok: false, error: m });
const ok = (d) => ({ ok: true, data: d });

function doAction(room, seat, act) {
  const g = room.game;
  if (room.phase !== 'playing' || (g.phase !== 'action' && g.phase !== 'petition')) return err('现在不能做动作');
  if (!seat.alive) return err('你已在旁观席');
  if (!ACTIONS.includes(act)) return err('无效动作');
  if (g.clock - seat.actAt < C.ACT_CD) return err('动作太频繁');
  seat.actAt = g.clock;
  seat.lastAction = { a: act, at: g.clock };
  seat.stats.actions++;
  log(room, `${seat.name} ${act}了`, 'act');
  return ok({ action: act });
}

function doIcon(room, seat, icon) {
  const g = room.game;
  if (room.phase !== 'playing' || (g.phase !== 'action' && g.phase !== 'petition')) return err('现在不能发图标');
  if (!seat.alive) return err('你已在旁观席');
  if (typeof icon !== 'string' || !/^(h[0-3]|p[0-2])$/.test(icon)) return err('无效图标');
  if (g.clock - seat.iconAt < C.ICON_CD) return err('图标发得太频繁');
  seat.iconAt = g.clock;
  const anon = seat.role === 'messenger';
  seat.lastIcon = { i: icon, at: g.clock, anon };
  seat.stats.icons++;
  const label = icon[0] === 'h' ? HATS[+icon[1]] + '图标' : PROPS[+icon[1]] + '图标';
  log(room, `${anon ? '某人' : seat.name} 发出了 ${label}`, 'icon');
  return ok({ icon });
}

function doSay(room, seat, text) {
  const g = room.game;
  if (room.phase !== 'playing' || (g.phase !== 'action' && g.phase !== 'petition')) return err('现在不能发气泡');
  if (!seat.alive) return err('你已在旁观席');
  if (!PRESET_SAYS.includes(text)) return err('无效的快捷语');
  if (g.clock - seat.iconAt < C.ICON_CD) return err('发得太频繁');
  seat.iconAt = g.clock;
  seat.lastSay = { t: text, at: g.clock };
  seat.stats.says++;
  log(room, `${seat.name} 说：「${text}」`, 'say');
  return ok({ text });
}

function doHarvest(room, seat) {
  const g = room.game;
  if (room.phase !== 'playing' || (g.phase !== 'action' && g.phase !== 'petition')) return err('现在不能采收');
  if (!seat.alive) return err('你已在旁观席');
  const r = g.round;
  const rr = preciseClock(room, g) - r.start;
  if (rr < C.SWEEP_AT || rr >= C.SWEEP_AT + C.SWEEP_DUR) return err('采收窗口还没开放');
  if (seat.pressed) return err('本轮你已经掰过了');
  const ga = C.SWEEP_AT + C.GREEN_A * C.SWEEP_DUR;
  const gb = C.SWEEP_AT + C.GREEN_B * C.SWEEP_DUR;
  const success = rr >= ga && rr <= gb;
  seat.pressed = true; r.pressed.push(seat.seat);
  seat.harvestMine = { round: r.n, attempted: true, success };
  seat.stats.cornTries++;
  room.dirty = true;
  if (success && GOOD_SIDES.has(seat.role)) { g.corn++; r.gain++; }
  if (g.corn >= g.set.cornGoal) {
    win(room, 'good', `好人累计收满 ${g.set.cornGoal} 根苞米`);
    return ok({ success });
  }
  return ok({ success });
}

function checkBullets(room) {
  const g = room.game;
  if (!g.win && g.bullets < g.set.kills - g.kills) {
    win(room, 'good', `剩余子弹已不够完成 ${g.set.kills} 次击杀`);
  }
}

function doShot(room, shooter, facingSeat, name, word) {
  const g = room.game;
  if (room.phase !== 'playing') return err('游戏不在进行中');
  if (g.phase !== 'action' && g.phase !== 'petition') return err('会议期间不能开枪');
  if (shooter.role !== 'killer') return err('你不是杀手');
  if (!shooter.alive) return err('你已在旁观席');
  if (g.bullets <= 0) return err('没有子弹了');
  if (!Number.isInteger(facingSeat) || facingSeat < 0 || facingSeat >= g.set.seats) return err('请选择一个有效的目标');
  const facing = room.seats[facingSeat];
  if (!facing || !facing.name || facing.seat === shooter.seat) return err('请选择一个有效的目标');
  if (!facing.alive) return err('该玩家已经出局，操作被拦截');
  if (typeof name !== 'string' || !name.trim()) return err('请选择要喊出的名字');
  if (!WORDS.includes(word)) return err('请选择口令');
  if (preciseClock(room, g) < g.shotCdUntil) return err('枪管还在冷却');
  g.bullets--; g.shotsFired++;
  const hit = facing.seat === g.currentTarget && name === facing.name && word === '走你';
  const shotClock = preciseClock(room, g);
  const shot = { at: shotClock, shooter: shooter.seat, facing: facing.seat, name, word, hit, blocked: false };
  g.shots.push(shot);
  g.shotCdUntil = shotClock + C.SHOT_CD;
  if (hit) shooter.stats.hits++; else shooter.stats.wrongShots++;
  log(room, `🔫 ${shooter.name} 朝 ${facing.name} 大喊「${name}，${word}！」—— ${hit ? '💥 命中！' : '未命中'}`, 'shot');
  if (hit) {
    // 保安挡枪：命中被拦下，目标不变、子弹照扣
    const guard = room.seats.find((s) => s.role === 'guard' && s.guarded === facing.seat);
    if (guard) {
      guard.guarded = -1;
      shot.blocked = true;
      guard.stats.blocked++;
      log(room, `🔰 命中被保安拦下！${facing.name} 毫发无损`, 'shot');
      checkBullets(room);
      return ok({ hit: true, blocked: true });
    }
    facing.alive = false;
    facing.pressed = false;
    const t = g.targets[g.targets.length - 1];
    if (t && t.seat === facing.seat) t.hit = true;
    g.kills++;
    log(room, `${facing.name} 进入旁观席（保留已贡献的苞米）`, 'shot');
    if (g.kills >= g.set.kills) {
      win(room, 'killers', `杀手完成 ${g.set.kills} 次击杀`);
      return ok({ hit: true });
    }
    drawTarget(room, '命中后');
  }
  checkBullets(room);
  return ok({ hit });
}

function doGuard(room, seat, targetSeat) {
  const g = room.game;
  if (room.phase !== 'playing' || (g.phase !== 'action' && g.phase !== 'petition')) return err('现在不能布防');
  if (seat.role !== 'guard') return err('你不是保安');
  if (!seat.alive) return err('你已在旁观席');
  if (seat.guardUsed) return err('你只有一次布防机会');
  if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= room.cfg.seats) return err('请选择有效的座位');
  const t = room.seats[targetSeat];
  if (!t || !t.name || !t.alive || t.seat === seat.seat) return err('请选择有效的保护对象');
  seat.guardUsed = true;
  seat.guarded = targetSeat;
  log(room, '🔰 有人悄悄布下了保护', 'sys');
  return ok({});
}

function doGuess(room, seat, targetSeat) {
  const g = room.game;
  if (room.phase !== 'playing' || g.phase === 'over') return err('现在不能竞猜');
  if (seat.alive) return err('只有旁观席可以竞猜');
  if (seat.guess !== -2) return err('你已经竞猜过了');
  if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= room.cfg.seats) return err('请选择有效的座位');
  const t = room.seats[targetSeat];
  if (!t || !t.name || t.seat === seat.seat) return err('请选择有效的竞猜对象');
  seat.guess = targetSeat;
  log(room, `${seat.name} 在旁观席悄悄写下了答案`, 'sys');
  return ok({});
}

function doKick(room, seat, targetSeat) {
  if (seat.seat !== room.hostSeat) return err('只有房主可以踢人');
  if (room.phase !== 'lobby') return err('只能在开局前踢人');
  if (!Number.isInteger(targetSeat) || targetSeat < 0 || targetSeat >= room.cfg.seats) return err('请选择有效的座位');
  const t = room.seats[targetSeat];
  if (!t || !t.name || t.bot) return err('只能踢真人玩家');
  if (t.seat === seat.seat) return err('不能踢自己');
  if (t.conn) { try { t.conn.end(); } catch (e) {} }
  t.name = null; t.bot = false; t.id = null; t.token = null; t.ready = false;
  broadcast(room);
  return ok({});
}

function doPetition(room, seat) {
  const g = room.game;
  if (room.phase !== 'playing' || g.phase !== 'action') return err('现在不能发起会议');
  if (g.meetingsHeld >= g.set.maxMeetings) return err('会议次数已经用完');
  if (!seat.alive) return err('你已在旁观席');
  if (preciseClock(room, g) - g.startClock < C.PET_AFTER) return err('行动满 30 秒后才能发起会议');
  if (preciseClock(room, g) < g.meetCdUntil) return err('刚开过会，稍等一会儿');
  if (g.petition) return err('已经有人在申请开会了');
  g.phase = 'petition';
  g.petition = { seat: seat.seat, responders: [], ends: preciseClock(room, g) + C.PET_WIN };
  seat.stats.petitions++;
  log(room, `📢 ${seat.name} 申请召开会议！10 秒内再凑 ${C.PET_NEED} 名响应者即可开会`, 'meet');
  return ok({});
}

function doRespond(room, seat) {
  const g = room.game;
  if (room.phase !== 'playing' || !g || (g.phase !== 'action' && g.phase !== 'petition')) return err('现在不能响应会议');
  const p = g.petition;
  if (!p || preciseClock(room, g) >= p.ends) return err('没有进行中的会议申请');
  if (seat.seat === p.seat) return err('发起人不能响应自己');
  if (!seat.alive) return err('你已在旁观席');
  if (p.responders.includes(seat.seat)) return err('你已经响应过了');
  p.responders.push(seat.seat);
  log(room, `👍 ${seat.name} 响应了会议申请（${p.responders.length}/${C.PET_NEED}）`, 'meet');
  if (p.responders.length >= C.PET_NEED) startMeeting(room);
  return ok({});
}

function startMeeting(room) {
  const g = room.game;
  g.clock = preciseClock(room, g);
  room.tickWall = Date.now();
  g.mclock = 0;
  g.dance.active = false;
  g.petition = null;
  g.meetingsHeld++;
  g.meeting = {
    n: g.meetingsHeld, discuss: true, votes: {}, chat: [], mclock: 0,
    aliveCount: room.seats.filter((s) => s.name && s.alive).length,
  };
  g.phase = 'meetingDiscuss';
  room.seats.forEach((s) => { s.vote = null; });
  log(room, `📢 第 ${g.meetingsHeld} 次会议开始！讨论 20 秒，随后匿名投票 10 秒。`, 'meet');
}

function doVote(room, seat, choice) {
  const g = room.game;
  const m = g.meeting;
  if (!m || g.phase !== 'meetingVote') return err('现在不是投票时间');
  if (!seat.alive) return err('你已在旁观席');
  if (m.votes[seat.seat] !== undefined) return err('你已经投过票了');
  if (choice !== null && choice !== undefined) {
    if (!Number.isInteger(choice) || choice < 0 || choice >= g.set.seats) return err('无效的投票对象');
    const c = room.seats[choice];
    if (!c || !c.name || !c.alive || c.seat === seat.seat) return err('无效的投票对象');
  }
  m.votes[seat.seat] = choice == null ? null : choice;
  seat.vote = choice == null ? null : choice;
  log(room, `${seat.name} 投出了匿名的一票（${Object.keys(m.votes).length}/${m.aliveCount}）`, 'vote');
  if (Object.keys(m.votes).length >= m.aliveCount) tallyMeeting(room);
  return ok({});
}

function tallyMeeting(room) {
  const g = room.game;
  const m = g.meeting;
  if (!m) return;
  const alive = room.seats.filter((s) => s.name && s.alive);
  const count = {};
  for (const s of alive) {
    if (s.vote != null && s.vote >= 0) count[s.vote] = (count[s.vote] || 0) + 1;
  }
  const need = Math.floor(alive.length / 2) + 1;
  let top = null;
  for (const k of Object.keys(count)) { if (top === null || count[k] > count[top]) top = k; }
  const rec = { n: m.n, votes: {}, result: '', at: g.clock };
  for (const s of alive) rec.votes[s.name] = (s.vote == null || s.vote < 0) ? '弃权' : room.seats[s.vote].name;
  const topSeat = top != null ? room.seats[+top] : null;
  let over = false;
  if (topSeat && count[top] >= need) {
    if (topSeat.role === 'boss') {
      rec.result = `指认成立：${topSeat.name} 是老板！`;
      g.voteLog.push(rec);
      for (const s of alive) if (s.vote === topSeat.seat && GOOD_SIDES.has(s.role) && s.role !== 'mole') s.stats.votesRight++;
      win(room, 'good', '会议成功指认老板');
      over = true;
    } else {
      rec.result = `指认失败：${topSeat.name} 不是老板`;
    }
  } else {
    rec.result = '平票或票数不足，指认失败';
  }
  if (!over) {
    g.voteLog.push(rec);
    // 公布计票（只公布票数分布，不公布谁投了谁）
    const parts = Object.keys(count).map((k) => `${room.seats[+k].name} ${count[k]} 票`);
    const abstain = alive.filter((s) => s.vote == null).length;
    log(room, `🗳️ 计票：${parts.length ? parts.join('，') + '；' : ''}弃权 ${abstain} 票`, 'vote');
    g.meeting = null; g.phase = 'action';
    room.tickWall = Date.now();
    g.meetCdUntil = g.clock + C.MEET_GAP;
    log(room, `📢 ${rec.result}。会议结束（已用 ${g.meetingsHeld}/${g.set.maxMeetings} 次），继续行动。`, 'meet');
  } else {
    const parts = Object.keys(count).map((k) => `${room.seats[+k].name} ${count[k]} 票`);
    const abstain = alive.filter((s) => s.vote == null).length;
    log(room, `🗳️ 计票：${parts.length ? parts.join('，') + '；' : ''}弃权 ${abstain} 票`, 'vote');
  }
}

function doChat(room, seat, text) {
  const g = room.game;
  const m = g.meeting;
  if (!m || g.phase !== 'meetingDiscuss') return err('只能在会议讨论阶段发言');
  if (!seat.alive) return err('旁观席不能发言');
  if (typeof text !== 'string') return err('内容无效');
  text = text.replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
  if (!text) return err('内容不能为空');
  if (Date.now() - seat.chatAt < C.CHAT_CD) return err('说话太快了');
  seat.chatAt = Date.now();
  m.chat.push({ seat: seat.seat, text, at: g.mclock });
  if (m.chat.length > 60) m.chat.shift();
  room.dirty = true;
  return ok({});
}

/* ---------------- AI 机器人 ---------------- */
function botHarvest(room, s, ai, p) {
  const g = room.game;
  const r = g.round;
  if (ai.pressRound !== r.n) {
    ai.pressRound = r.n;
    const okPress = Math.random() < p;
    const ga = C.SWEEP_AT + C.GREEN_A * C.SWEEP_DUR;
    const gb = C.SWEEP_AT + C.GREEN_B * C.SWEEP_DUR;
    ai.pressAt = r.start + (okPress ? rnd(ga + 150, gb - 150) : gb + 200);
  }
  if (!s.pressed && g.clock >= ai.pressAt && g.clock < r.start + C.ROUND) doHarvest(room, s);
}

function bossBrain(room, s, ai, c) {
  const g = room.game;
  botHarvest(room, s, ai, 0.93);
  // 1) 发出接头暗号（两步）
  if (!ai.codeDone) {
    if (ai.codeStep === 0 && c >= ai.nextAct) {
      doAction(room, s, g.code[0]); ai.codeStep = 1; ai.codeAt = c;
    } else if (ai.codeStep === 1 && c >= ai.codeAt + rnd(1500, 3000)) {
      doAction(room, s, g.code[1]); ai.codeStep = 2; ai.watchFrom = c;
      ai.codeDone = true; ai.nextClue = c + rnd(2000, 5000);
      ai.nextAct = c + rnd(15000, 25000);
    }
  }
  // 2) 观察谁的回应是暗号第一步 → 认队友
  if (ai.killerSeat === -1 && ai.watchFrom > 0 && c >= ai.watchFrom) {
    for (const o of room.seats) {
      if (o.seat === s.seat || !o.lastAction) continue;
      if (o.lastAction.at >= ai.watchFrom && o.lastAction.a === g.code[0]) { ai.killerSeat = o.seat; break; }
    }
    if (ai.killerSeat === -1 && c >= ai.watchFrom + 12000 && ai.retries < 2) {
      ai.retries++; ai.codeDone = false; ai.codeStep = 0; ai.nextAct = c + rnd(5000, 10000);
    }
  }
  // 3) 传目标线索：先帽色图标，几秒后再道具图标（15% 概率放烟雾弹）
  if (ai.codeDone && c >= ai.nextClue && g.phase === 'action') {
    const t = room.seats[g.currentTarget];
    if (!t || !t.alive) { ai.nextClue = c + 3000; }
    else if (ai.clueStage === 0) {
      const decoy = Math.random() < (g.set.botLevel === 'hard' ? 0.25 : 0.15);
      doIcon(room, s, decoy ? 'h' + Math.floor(rnd(0, 4)) : 'h' + t.hat);
      ai.clueStage = 1; ai.nextClue = c + rnd(2500, 4000);
    } else {
      doIcon(room, s, 'p' + t.prop);
      ai.clueStage = 0; ai.nextClue = c + rnd(12000, 25000);
    }
  }
  // 4) 偶尔做点别的动作伪装
  if (c >= ai.nextAct && ai.codeDone) {
    doAction(room, s, pick(ACTIONS)); ai.nextAct = c + rnd(12000, 22000);
  }
  // 5) 会议：老板从不发起，几乎不响应
  if (g.petition && !ai.respondDone && Math.random() < 0.01) { doRespond(room, s); ai.respondDone = true; }
}

function killerBrain(room, s, ai, c) {
  const g = room.game;
  botHarvest(room, s, ai, 0.9);
  // 1) 找老板：同一个人先做暗号第一步、再在 8 秒内做第二步
  if (ai.bossSeat === -1) {
    for (const o of room.seats) {
      if (o.seat === s.seat || !o.lastAction || o.lastAction.at <= ai.lastScan) continue;
      const la = o.lastAction;
      if (la.a === g.code[0]) ai.sawCode0[o.seat] = la.at;
      else if (la.a === g.code[1] && ai.sawCode0[o.seat] && la.at - ai.sawCode0[o.seat] <= 8000) {
        ai.bossSeat = o.seat; ai.nextAct = c + rnd(1000, 2500);
        break;
      }
    }
    ai.lastScan = c;
  } else {
    // 2) 回敬暗号第一步，让老板认出自己
    if (!ai.confirmed && c >= ai.nextAct) {
      doAction(room, s, g.code[0]); ai.confirmed = true; ai.nextAct = c + rnd(12000, 22000);
    }
    // 3) 收集老板的线索图标
    const b = room.seats[ai.bossSeat];
    if (b && b.lastIcon && b.lastIcon.at > ai.iconScan) {
      const ic = b.lastIcon;
      if (ic.i[0] === 'h') { ai.hat = ic.i; ai.hatAt = ic.at; }
      else { ai.prop = ic.i; ai.propAt = ic.at; }
      ai.iconScan = ic.at;
    }
    // 4) 帽色+道具 → 锁定唯一玩家
    if (ai.hat && ai.prop) {
      const h = +ai.hat.slice(1), p = +ai.prop.slice(1);
      const t = room.seats.find((o) => o.hat === h && o.prop === p);
      if (t && t.alive && t.seat !== s.seat && Math.abs(ai.propAt - ai.hatAt) <= 20000 &&
          c >= Math.max(ai.propAt, ai.hatAt) && ai.pendingShot === -1) {
        ai.pendingShot = t.seat;
        ai.shootAt = c + rnd(5000, 12000);
      }
    }
    // 5) 开枪（12% 口误/叫错名 → 误击）
    if (ai.pendingShot >= 0 && c >= ai.shootAt && g.bullets > 0 && c >= g.shotCdUntil &&
        (g.phase === 'action' || g.phase === 'petition')) {
      const t = room.seats[ai.pendingShot];
      ai.pendingShot = -1;
      if (t && t.alive) {
        const hard = g.set.botLevel === 'hard';
        const r = Math.random();
        let name = t.name, word = '走你';
        if (r < (hard ? 0.06 : 0.10)) {
          const others = room.seats.filter((o) => o.alive && o.seat !== t.seat && o.seat !== s.seat);
          if (others.length) name = pick(others).name;
        } else if (r < (hard ? 0.14 : 0.22)) {
          word = pick(WORDS.filter((w) => w !== '走你'));
        }
        doShot(room, s, t.seat, name, word);
      }
    }
    // 6) 长时间解不出线索 → 偶尔乱开一枪（喊错名，浪费子弹，制造误击）
    if (ai.pendingShot === -1 && ai.hat && g.bullets > 0 && c >= g.shotCdUntil &&
        (g.phase === 'action' || g.phase === 'petition') && Math.random() < 0.0004) {
      const others = room.seats.filter((o) => o.alive && o.seat !== s.seat);
      if (others.length > 1) {
        const t = pick(others);
        const wrong = pick(others.filter((o) => o.seat !== t.seat));
        doShot(room, s, t.seat, wrong.name, '走你');
      }
    }
  }
  // 7) 偶尔做点别的动作伪装
  if (c >= ai.nextAct) {
    doAction(room, s, pick(ACTIONS)); ai.nextAct = c + rnd(14000, 26000);
  }
  // 8) 会议响应
  if (g.petition && !ai.respondDone && Math.random() < 0.02) { doRespond(room, s); ai.respondDone = true; }
}

function goodBrain(room, s, ai, c) {
  const g = room.game;
  botHarvest(room, s, ai, 0.93);
  if (c >= ai.nextAct) {
    doAction(room, s, pick(ACTIONS)); ai.nextAct = c + rnd(8000, 20000);
  }
  if (c >= ai.nextIcon) {
    doIcon(room, s, pick(['h0', 'h1', 'h2', 'h3', 'p0', 'p1']));
    ai.nextIcon = c + rnd(18000, 40000);
  }
  // 会议：好人偶尔发起、大概率响应
  if (c >= ai.nextPetTry && g.phase === 'action' && g.meetingsHeld < g.set.maxMeetings &&
      g.clock - g.startClock >= C.PET_AFTER && g.clock >= g.meetCdUntil && !g.petition) {
    ai.nextPetTry = c + rnd(30000, 70000);
    if (Math.random() < 0.25) doPetition(room, s);
  }
  if (g.petition && !ai.respondDone && Math.random() < 0.03) { doRespond(room, s); ai.respondDone = true; }
}

function decideVote(room, s, ai, c) {
  const g = room.game;
  const m = g.meeting;
  ai.voteDecided = true;
  ai.voteAt = g.mclock + rnd(2000, 7000);
  const alive = room.seats.filter((o) => o.alive && o.seat !== s.seat);
  if (!alive.length) { ai.voteSeat = null; return; }
  if (GOOD_SIDES.has(s.role) && s.role !== 'mole') {
    if (Math.random() < 0.45) ai.voteSeat = null;
    else {
      const recent = alive.filter((o) => o.lastIcon && (c - o.lastIcon.at) < 60000);
      const aggressive = g.set.botLevel === 'hard';
      const pool = (Math.random() < (aggressive ? 0.8 : 0.6) && recent.length) ? recent : alive;
      ai.voteSeat = pick(pool).seat;
    }
  } else if (s.role === 'killer') {
    const safe = alive.filter((o) => o.seat !== ai.bossSeat);
    ai.voteSeat = Math.random() < 0.5 ? null : (safe.length ? pick(safe).seat : null);
  } else { // boss 不投自己认定的杀手
    const safe = alive.filter((o) => o.seat !== ai.killerSeat);
    ai.voteSeat = Math.random() < 0.5 ? null : (safe.length ? pick(safe).seat : null);
  }
}

/* 机器人会议话术（按身份，困难难度更带节奏） */
function botLine(room, s) {
  const g = room.game;
  const level = g.set.botLevel === 'hard';
  const avoid = (s.role === 'killer' && s.ai && s.ai.bossSeat >= 0) ? s.ai.bossSeat
    : (s.role === 'boss' && s.ai && s.ai.killerSeat >= 0) ? s.ai.killerSeat : -1;
  const others = room.seats.filter((o) => o.name && o.alive && o.seat !== s.seat && o.seat !== avoid);
  const otherName = others.length ? pick(others).name : '他';
  let pool;
  if (s.role === 'boss') {
    pool = level
      ? [`我怀疑 ${otherName}，他图标发得最勤`, `要投就投 ${otherName}`, '我玉米掰得最多，投我你们就输了', '我是好人，别投我！']
      : ['我是好人，别投我！', '我全程都在掰苞米', '我跟你们一起指认'];
  } else if (s.role === 'killer') {
    pool = level
      ? [`我投 ${otherName} 一票`, '大家冷静，找发图标的人', '我掰了十几根了，别投我']
      : ['我听不懂你们在说啥', '我掰苞米呢别问我', '你们定，我跟着'];
  } else {
    pool = ['刚才谁在发图标？', '我怀疑发图标的人', '我先看看再说', '这轮谁没掰苞米？', '别乱投，想清楚再投'];
  }
  return pick(pool);
}

function botTick(room, g) {
  const c = g.clock;
  if (!g.petition) for (const s of room.seats) if (s.ai) s.ai.respondDone = false;
  for (const s of room.seats) {
    if (room.phase !== 'playing' || g.win) break;
    if (!s.bot || !s.ai || !s.alive) continue;
    const ai = s.ai;
    try {
      if (s.role === 'boss') bossBrain(room, s, ai, c);
      else if (s.role === 'killer') killerBrain(room, s, ai, c);
      else goodBrain(room, s, ai, c);
    } catch (e) {
      if (process.env.DUMB_KILLER_DEBUG) console.log('[bot-brain-error]', s.seat, s.role, e.message);
    }
    // 会议讨论：机器人按身份发言，更像真人
    if (g.phase === 'meetingDiscuss' && g.meeting) {
      if (process.env.DUMB_KILLER_DEBUG) console.log('[bot-chat-loop]', s.seat, 'mclock=', Math.round(g.mclock), 'planned=', ai.chatPlanned, 'count=', ai.chatCount, 'next=', Math.round(ai.nextChatAt || 0), 'dt=', Date.now() - s.chatAt);
      if (!ai.chatPlanned) {
        ai.chatPlanned = true; ai.chatCount = 0;
        ai.nextChatAt = g.mclock + rnd(1200, 9000);
        if (process.env.DUMB_KILLER_DEBUG) console.log('[bot-chat-plan]', s.seat, s.name, 'next=', ai.nextChatAt);
      }
      if (ai.chatCount < 2 && g.mclock >= ai.nextChatAt && Date.now() - s.chatAt > 1200) {
        const line = botLine(room, s);
        if (process.env.DUMB_KILLER_DEBUG) console.log('[bot-chat]', s.seat, s.name, JSON.stringify(line));
        s.chatAt = Date.now();
        g.meeting.chat.push({ seat: s.seat, text: line, at: g.mclock });
        if (g.meeting.chat.length > 60) g.meeting.chat.shift();
        room.dirty = true;
        ai.chatCount++;
        ai.nextChatAt = g.mclock + rnd(4000, 13000);
      } else if (process.env.DUMB_KILLER_DEBUG && g.mclock >= ai.nextChatAt && ai.chatCount < 2) {
        console.log('[bot-chat-blocked]', s.seat, 'mclock=', Math.round(g.mclock), 'next=', Math.round(ai.nextChatAt), 'chatAt=', s.chatAt, 'dt=', Date.now() - s.chatAt);
      }
    }
    if (g.phase === 'meetingVote' && g.meeting && g.meeting.votes[s.seat] === undefined) {
      if (!ai.voteDecided) decideVote(room, s, ai, c);
      else if (g.meeting && g.mclock >= ai.voteAt) doVote(room, s, ai.voteSeat == null ? null : ai.voteSeat);
    }
    if (!g.meeting) { ai.voteDecided = false; ai.chatPlanned = false; }
  }
}

/* 齐舞自动动作：服务器替全场生成，不占用玩家自己的动作冷却 */
function autoAction(room, seat, act) {
  if (!seat.alive) return;
  seat.lastAction = { a: act, at: room.game.clock };
  log(room, `${seat.name} ${act}了`, 'act');
}

/* ---------------- 主循环 ---------------- */
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const d = Math.max(0, now - room.tickWall);
    room.tickWall = now;
    if (room.phase === 'reveal' && now >= room.revealDeadline) { beginPlaying(room); continue; }
    if (room.phase === 'playing' && room.game && !room.game.win) {
      const g = room.game;
      if (g.phase === 'action' || g.phase === 'petition') {
        g.clock += d * SCALE;
        if (g.clock - g.startClock >= g.set.actionTime) { win(room, 'good', '行动时间耗尽'); continue; }
        if (g.petition && g.clock >= g.petition.ends) {
          log(room, `📢 ${room.seats[g.petition.seat].name} 的会议申请没凑够响应，作废（不消耗会议次数）`, 'meet');
          g.petition = null;
          g.phase = 'action';
        }
        let r = g.round;
        if (g.clock - r.start >= C.ROUND) {
          g.harvestLog.push({ n: r.n, gain: r.gain, total: g.corn });
          log(room, `🌽 第 ${r.n} 轮采收结束：+${r.gain}（累计 ${g.corn}/${g.set.cornGoal}）`, 'harvest');
          g.round = { n: r.n + 1, start: g.clock, gain: 0, pressed: [] };
          r = g.round;
          room.seats.forEach((s) => { s.pressed = false; s.harvestMine = null; s.danceDone = false; });
        }
        // 蹦迪模式：每轮开头 3 秒全场齐舞（自动动作不占冷却，玩家仍可穿插自己的动作）
        if (room.mode === 'disco' && !g.win) {
          const rr = g.clock - r.start;
          if (rr >= 0 && rr < C.DANCE_DUR) {
            if (g.dance.round !== r.n) {
              g.dance.round = r.n;
              g.dance.action = pick(ACTIONS);
              g.dance.at = room.seats.map((s, i) => (s.alive ? r.start + 250 + i * 280 + rnd(0, 120) : Infinity));
              log(room, `🪩 齐舞开始：全场一起${g.dance.action}！`, 'sys');
            }
            g.dance.active = true;
            for (const s of room.seats) {
              const t = g.dance.at[s.seat];
              if (!s.danceDone && t !== Infinity && g.clock >= t) { s.danceDone = true; autoAction(room, s, g.dance.action); }
            }
          } else if (g.dance.active) {
            g.dance.active = false;
          }
        }
        if (!g.win) botTick(room, g);
      } else if (g.phase === 'meetingDiscuss' || g.phase === 'meetingVote') {
        g.mclock += d * SCALE;
        if (g.phase === 'meetingDiscuss' && g.mclock >= C.DISCUSS) {
          g.phase = 'meetingVote'; g.meeting.discuss = false;
          log(room, '🗳️ 讨论结束，开始匿名投票（10 秒，可弃权）', 'vote');
        } else if (g.phase === 'meetingVote' && g.mclock >= C.DISCUSS + C.VOTE) {
          tallyMeeting(room);
        }
        if (!g.win) botTick(room, g);
      }
    }
    if (room.dirty) { room.dirty = false; broadcast(room); }
    if (now - room.lastSync >= 3000 && (room.phase === 'playing' || room.phase === 'reveal')) {
      room.lastSync = now; broadcast(room);
    }
  }
}, 250);

/* ---------------- 掉线 / 重连 ---------------- */
function onStreamClose(room, seat) {
  if (seat.dcTimer) clearTimeout(seat.dcTimer);
  seat.connected = false; seat.conn = null;
  // 大厅/终局：掉线也给 60 秒宽限，超时才腾出座位
  if (room.phase === 'lobby' || room.phase === 'ended' || room.phase === 'aborted') {
    seat.dcTimer = setTimeout(() => {
      if (!seat.connected && (room.phase === 'lobby' || room.phase === 'ended' || room.phase === 'aborted')) {
        seat.name = null; seat.bot = false; seat.id = null; seat.token = null; seat.ready = false;
        if (seat.seat === room.hostSeat) {
          const nx = room.seats.find((s) => s.name && !s.bot);
          room.hostSeat = nx ? nx.seat : 0;
        }
        broadcast(room);
      }
    }, wall(C.DC_GRACE));
    broadcast(room);
    return;
  }
  if (room.phase === 'reveal' || room.phase === 'playing') {
    seat.dcTimer = setTimeout(() => {
      if (!seat.connected && (room.phase === 'reveal' || room.phase === 'playing')) {
        room.phase = 'aborted';
        if (room.game) { room.game.winReason = `${seat.name} 掉线超过 60 秒，本局流局`; room.game.phase = 'over'; }
        broadcast(room);
      }
    }, wall(C.DC_GRACE));
  }
  broadcast(room);
}

/* ---------------- HTTP API ---------------- */
const sanNick = (s) => (typeof s === 'string' ? s.trim().slice(0, 8) : '');

function apiCreate(body) {
  const nick = sanNick(body.nickname);
  if (!nick) return err('昵称需要 1-8 个字符');
  const mode = body.mode === 'disco' ? 'disco' : 'normal';
  let code;
  do { code = String(1000 + Math.floor(Math.random() * 9000)); } while (rooms.has(code));
  const room = mkRoom(code, mode);
  rooms.set(code, room);
  const seat = room.seats[0];
  seat.name = nick; seat.id = rid(); seat.token = mkToken(); seat.bot = false;
  room.hostSeat = 0;
  broadcast(room);
  return ok({ room: code, seat: seat.seat, token: seat.token });
}

function apiJoin(body) {
  const room = rooms.get(String(body.room || '').trim());
  if (!room) return err('房间不存在');
  if (room.phase !== 'lobby') return err('对局已经开始，无法加入');
  if (room.cfg.password && String(body.password || '') !== room.cfg.password) return err('房间密码错误');
  const nick = sanNick(body.nickname);
  if (!nick) return err('昵称需要 1-8 个字符');
  if (room.seats.slice(0, room.cfg.seats).some((s) => s.name === nick)) return err('昵称已被使用，换个试试');
  let seat = room.seats.slice(0, room.cfg.seats).find((s) => !s.name);
  if (!seat) seat = room.seats.slice(0, room.cfg.seats).find((s) => s.bot);
  if (!seat) return err('房间已经满了');
  const index = seat.seat;
  if (seat.dcTimer) clearTimeout(seat.dcTimer);
  Object.assign(seat, mkSeat(index));
  delete room.scores[index];
  seat.bot = false; seat.name = nick; seat.id = rid(); seat.token = mkToken();
  if (!room.seats[room.hostSeat] || !room.seats[room.hostSeat].name || room.seats[room.hostSeat].bot) {
    const nx = room.seats.find((s) => s.name && !s.bot);
    room.hostSeat = nx ? nx.seat : seat.seat;
  }
  broadcast(room);
  return ok({ room: room.code, seat: seat.seat, token: seat.token });
}

function apiSettings(room, seat, body) {
  if (seat.seat !== room.hostSeat) return err('只有房主可以修改设置');
  if (room.phase !== 'lobby') return err('只能在开局前修改设置');
  const cfg = { ...room.cfg };
  if (body.seats !== undefined) {
    const n = Number(body.seats);
    if (!Number.isInteger(n) || n < 6 || n > 10) return err('人数只支持 6-10 人');
    if (room.seats.slice(n).some((s) => s.name && !s.bot)) return err('高位座位仍有真人，请先让其离开再减少人数');
    cfg.seats = n;
  }
  if (body.actionTime !== undefined) {
    const t = Number(body.actionTime) / 60000;
    if (!Number.isFinite(t) || t < 2 || t > 10) return err('行动时长只支持 2-10 分钟');
    cfg.actionTime = t * 60 * 1000;
  }
  if (body.maxMeetings !== undefined) {
    const m = Number(body.maxMeetings);
    if (!Number.isInteger(m) || m < 1 || m > 4) return err('会议次数只支持 1-4 次');
    cfg.maxMeetings = m;
  }
  if (body.botLevel !== undefined) {
    if (body.botLevel !== 'normal' && body.botLevel !== 'hard') return err('机器人难度无效');
    cfg.botLevel = body.botLevel;
  }
  if (body.rolesMode !== undefined) {
    if (body.rolesMode !== 'classic' && body.rolesMode !== 'advanced') return err('身份包选项无效');
    cfg.rolesMode = body.rolesMode;
  }
  if (body.password !== undefined) {
    const pw = String(body.password || '').trim();
    if (pw && !/^\d{4}$/.test(pw)) return err('房间密码需为 4 位数字');
    cfg.password = pw || null;
  }
  room.cfg = cfg;
  const scaled = scaleFor(cfg.seats);
  broadcast(room);
  return ok({ settings: { seats: cfg.seats, actionTime: cfg.actionTime, maxMeetings: cfg.maxMeetings, botLevel: cfg.botLevel, rolesMode: cfg.rolesMode, password: cfg.password, kills: scaled.kills, bullets: scaled.bullets, cornGoal: scaled.cornGoal } });
}

function auth(room, body) {
  if (!room) return { e: err('房间不存在') };
  if (!body || typeof body.token !== 'string' || !body.token) return { e: err('身份无效，请重新进入房间') };
  const seat = room.seats.slice(0, room.cfg.seats).find((s) => s.name && !s.bot && s.token === body.token);
  if (!seat) return { e: err('身份无效，请重新进入房间') };
  return { seat };
}

function apiStart(room, seat) {
  if (room.phase !== 'lobby') return err('游戏已经开始了');
  if (seat.seat !== room.hostSeat) return err('只有房主可以开始游戏');
  if (!room.seats.some((s) => s.name && !s.bot)) return err('至少需要一名真人玩家');
  startGame(room);
  return ok({});
}

function apiRevealReady(room, seat) {
  if (room.phase !== 'reveal') return err('现在不在身份查看阶段');
  seat.revealReady = true;
  checkReveal(room);
  return ok({});
}

function apiAgain(room, seat) {
  if (seat.seat !== room.hostSeat) return err('只有房主可以重开');
  if (room.phase !== 'ended' && room.phase !== 'aborted') return err('对局还没结束');
  resetRoom(room);
  return ok({});
}

function apiLeave(room, seat) {
  const connection = seat.conn;
  seat.conn = null;
  if (connection) { try { connection.end(); } catch (e) {} }
  if (room.phase === 'lobby') {
    if (seat.dcTimer) clearTimeout(seat.dcTimer);
    const index = seat.seat;
    Object.assign(seat, mkSeat(index));
    delete room.scores[index];
    if (index === room.hostSeat) {
      const next = room.seats.find((s) => s.name && !s.bot);
      room.hostSeat = next ? next.seat : 0;
    }
    broadcast(room);
  } else {
    onStreamClose(room, seat);
  }
  return ok({});
}

/* ---------------- 静态文件与路由 ---------------- */
const PUBDIR = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function end(res, code, obj) {
  if (res.headersSent) return;
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function serveStatic(req, res, p) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return end(res, 405, { ok: false, error: 'method' });
  const f = p === '/' ? '/index.html' : p;
  const full = path.normalize(path.join(PUBDIR, f));
  if (full !== PUBDIR && !full.startsWith(PUBDIR + path.sep)) return end(res, 403, { ok: false, error: 'forbidden' });
  fs.readFile(full, (e, data) => {
    if (e) return end(res, 404, { ok: false, error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function readBody(req, cb) {
  let size = 0; const chunks = [];
  req.on('data', (d) => { size += d.length; if (size > 8192) { req.destroy(); return; } chunks.push(d); });
  req.on('end', () => {
    let j = {};
    try {
      if (chunks.length) j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!j || typeof j !== 'object' || Array.isArray(j)) return cb(null, '请求体必须是 JSON 对象');
    } catch (e) { return cb(null, 'JSON 格式错误'); }
    cb(j);
  });
  req.on('error', () => {});
}

function handleStream(req, res, u) {
  const room = rooms.get(u.searchParams.get('room'));
  if (!room) return end(res, 400, { ok: false, error: '房间不存在' });
  const authenticated = auth(room, { token: u.searchParams.get('token') });
  if (authenticated.e) return end(res, 401, authenticated.e);
  const seat = authenticated.seat;
  if (seat.conn) { try { seat.conn.end(); } catch (e) {} }
  seat.conn = res; seat.connected = true;
  if (seat.dcTimer) { clearTimeout(seat.dcTimer); seat.dcTimer = null; }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  const send = () => {
    const payload = { type: 'state', state: pub(room), priv: privFor(room, seat) };
    try { res.write(`data: ${JSON.stringify(payload)}\n\n`); } catch (e) {}
  };
  send();
  const hb = setInterval(() => { try { res.write(':hb\n\n'); } catch (e) {} }, 20000);
  const closed = () => { clearInterval(hb); if (seat.conn === res) onStreamClose(room, seat); };
  req.on('close', closed);
  res.on('close', closed);
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/api/')) {
    const route = p.slice(5);
    if (route === 'stream') return handleStream(req, res, u);
    if (req.method !== 'POST') return end(res, 405, { ok: false, error: 'method' });
    const origin = req.headers.origin;
    if (origin) {
      let allowed = false;
      try { const source = new URL(origin); allowed = source.host === req.headers.host && (source.protocol === 'http:' || source.protocol === 'https:'); } catch (e) {}
      if (!allowed) return end(res, 403, err('不允许跨站请求'));
    }
    if (route === 'admin' || route === 'adminDelete') {
      const remote = req.socket.remoteAddress;
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return end(res, 403, err('管理功能仅允许服务器本机访问'));
    }
    readBody(req, (body, error) => {
      if (error) return end(res, 400, err(error));
      const respond = (r) => end(res, r && r.ok === false ? 400 : 200, r || { ok: true });
      if (route === 'create') return respond(apiCreate(body));
      if (route === 'join') return respond(apiJoin(body));
      if (route === 'status') return respond(ok({ rooms: rooms.size, players: [...rooms.values()].reduce((n, r) => n + r.seats.filter((s) => s.name && !s.bot && s.connected).length, 0) }));
      if (route === 'admin') {
        const list = [...rooms.values()].map((r) => ({
          code: r.code, mode: r.mode, phase: r.phase, createdAt: r.createdAt,
          seats: r.cfg.seats,
          humans: r.seats.filter((s) => s.name && !s.bot).length,
          connected: r.seats.filter((s) => s.name && !s.bot && s.connected).length,
        }));
        return respond(ok({ rooms: list, stats: store.stats, players: Object.keys(store.players).length }));
      }
      if (route === 'adminDelete') {
        const room = rooms.get(String(body.room || ''));
        if (room) {
          for (const s of room.seats) if (s.conn) { try { s.conn.end(); } catch (e) {} }
          rooms.delete(room.code);
        }
        return respond(ok({}));
      }
      const room = rooms.get(String(body.room || ''));
      const a = auth(room, body);
      if (a.e) return respond(a.e);
      const seat = a.seat;
      switch (route) {
        case 'start': return respond(apiStart(room, seat));
        case 'revealReady': return respond(apiRevealReady(room, seat));
        case 'settings': return respond(apiSettings(room, seat, body));
        case 'act': return respond(doAction(room, seat, body.act));
        case 'icon': return respond(doIcon(room, seat, body.icon));
        case 'say': return respond(doSay(room, seat, body.text));
        case 'guard': return respond(doGuard(room, seat, body.target));
        case 'guess': return respond(doGuess(room, seat, body.target));
        case 'kick': return respond(doKick(room, seat, body.target));
        case 'harvest': return respond(doHarvest(room, seat));
        case 'shot': return respond(doShot(room, seat, body.facing, body.name, body.word));
        case 'petition': return respond(doPetition(room, seat));
        case 'petitionRespond': return respond(doRespond(room, seat));
        case 'chat': return respond(doChat(room, seat, body.text));
        case 'vote': return respond(doVote(room, seat, body.choice));
        case 'leave': return respond(apiLeave(room, seat));
        case 'again': return respond(apiAgain(room, seat));
        default: return respond(err('未知接口'));
      }
    });
    return;
  }
  serveStatic(req, res, p);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请用 PORT 环境变量换一个端口，例如：`);
    console.error(`  PowerShell: $env:PORT=3457; node server.js`);
  } else {
    console.error(e);
  }
  process.exit(1);
});

function lanIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const k of Object.keys(ifs)) {
    for (const i of ifs[k]) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return [...new Set(out)];
}

/* 空闲房间自动清理：无真人连接且超过 30 分钟未活动的终局/大厅房间 */
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [code, room] of rooms) {
    if (room.createdAt >= cutoff) continue;
    if (room.phase === 'reveal' || room.phase === 'playing') continue;
    const hasHuman = room.seats.some((s) => s.name && !s.bot && s.connected);
    if (!hasHuman) rooms.delete(code);
  }
}, 600000);

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {    console.log('┌──────────────────────────────────────────────┐');
    console.log('│          《笨蛋杀手》8 人好友房 · 服务器        │');
    console.log('└──────────────────────────────────────────────┘');
    console.log(`  本机地址:   http://127.0.0.1:${PORT}`);
    for (const ip of lanIPs()) console.log(`  局域网地址: http://${ip}:${PORT}   ← 发给同 WiFi 的好友`);
    if (SCALE !== 1) console.log(`  ⚡ 测试加速模式 ×${SCALE}（DUMB_KILLER_TIMESCALE）`);
    if (DEBUG) console.log('  🐛 调试模式（DUMB_KILLER_DEBUG=1，公开状态含 debugRoles）');
    console.log('  好友在手机浏览器打开上面的局域网地址即可加入。');
    console.log('  若打不开：Windows 防火墙允许 Node.js 通过「专用网络」。');
  });
}

module.exports = { server, rooms, C, ACTIONS, WORDS, HATS, PROPS, AVATARS, BOT_NAMES };
