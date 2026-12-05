// 우가우가 — 바탕화면 오버레이
// 캐릭터 돌아다니기, 기분 말풍선, 던지기, 종이비행기 쪽지, 포춘쿠키, 똥싸기·배부름·인생무상
import {
  ref, get, set, update, remove, push, onValue, onChildAdded, onChildRemoved, onDisconnect,
  serverTimestamp, runTransaction,
} from 'firebase/database';
import {
  initFirebase, currentUser, db, R, manifest, charById, el, dayKey, LIMITS, friendlyError,
} from './fb.js';
import { play, voice, setSound } from './sound.js';
import FORTUNES from './gen/fortunes.json';
import DECOFIT from '../assets/decofit.json';
// 🎄 크리스마스 장식: 캐릭터마다 다른 그림 (idle_01 위에 그린 512×512)
//   DECOFIT[그림] = [dx, dy, s] → 장식을 s배로 키워 (dx, dy)에 놓으면 그 그림의 머리에 맞아요 (scripts/make_decofit.py)
// 12월 한정(각자 PC 날짜 기준): 장식·눈·구름. 설정의 '크리스마스 꾸미기'로 끌 수 있어요(config.santa)
const isDecember = () => new Date().getMonth() === 11;
const xmasOn = () => isDecember() && config.santa !== false;
const DECO = {
  monkey: 'deco/santa_hat_monkey.png', otter: 'deco/santa_hat_otter.png',   // 산타모자
  fennec: { front: 'deco/holly_fennec_front.png', side: 'deco/holly_fennec_side.png' },   // 귀 밑 호랑가시나무
  ferret: { front: 'deco/ribbon_ferret_front.png', side: 'deco/ribbon_ferret_side.png' }, // 꼬리 리본
};
const HAT_CHARS = new Set(['monkey', 'otter']);   // 모자 쓴 캐릭터만 이름표를 조금 올려요

const stage = document.getElementById('stage');
const toasts = document.getElementById('toasts');
const D = manifest.displaySize;            // 화면에 그리는 크기(px)
const FOOT = manifest.footY / manifest.frameSize * D; // 그림 윗변 → 발바닥 거리
const GRAVITY = 2200, WALK_SPEED = 46, WALK_MAX = 420;
document.documentElement.style.setProperty('--d', D + 'px');

let config = {}, room = '', myUid = '', W = 1280, GROUND = 700;
let members = {}, status = {}, online = {}, away = {}, myAway = false;
let pets = new Map();                       // uid → Pet
let serverOffset = 0, connected = false, yielded = false, leaving = false;
let myConn = null;
let stoppers = [];                          // 양보할 때 멈출 구독들
const notes = new Map();                    // noteId → { data, el }
const dndQueue = [];
let lastThrow = 0, lastAct = 0, lastNote = 0;

// ---------------------------------------------------------------- 캐릭터
function makeSnow() {
  const box = el('div', { class: 'snow' });
  box.hidden = true;
  for (let i = 0; i < 9; i++) {
    const f = el('i', { class: 'flake' });
    f.style.left = (2 + Math.random() * 94).toFixed(0) + '%';
    f.style.setProperty('--s', [4, 5, 5, 6, 7][Math.floor(Math.random() * 5)] + 'px');
    f.style.setProperty('--t', (3.2 + Math.random() * 2).toFixed(1) + 's');
    f.style.setProperty('--dl', '-' + (Math.random() * 5).toFixed(1) + 's');
    box.append(f);
  }
  return box;
}

class Pet {
  constructor(uid, charId) {
    this.uid = uid; this.setChar(charId);
    this.x = 120 + Math.random() * Math.max(100, W - 240);
    this.y = 0; this.vy = 0; this.dir = Math.random() < 0.5 ? 1 : -1;
    this.anim = 'idle'; this.frame = 0; this.ft = 0; this.until = 0; this.onEnd = null;
    this.targetX = null; this.held = false; this.falling = false;
    this.el = el('div', { class: 'pet hit' }, this.img = el('img', { class: 'spr', draggable: 'false' }),
      this.hat = el('img', { class: 'santa', draggable: 'false' }), this.snow = makeSnow());
    this.nextCloud = performance.now() + 20000 + Math.random() * 100000;
    this.tag = el('div', { class: `tag${uid === myUid ? ' me' : ''}` });
    stage.append(this.el, this.tag);
    this.el.addEventListener('mousedown', (e) => onPetDown(e, this));
    this.el.addEventListener('contextmenu', (e) => { e.preventDefault(); if (this.uid === myUid) window.api.openSettings(); });
    this.decide(performance.now());
  }
  setChar(charId) { this.charId = charId; this.c = charById(charId); this.facing = this.c.facing === 'left' ? -1 : 1; }
  get isMe() { return this.uid === myUid; }
  get busy() { return this.until > performance.now() || this.held || this.falling; }
  frames(name) {
    // 친구를 업고 있을 땐 완전 옆모습 + 어질어질(@_@) 얼굴
    if (this.carrying) return { frames: [`props/carry_side_${this.charId}_dizzy.png`], fps: 2, loop: true };
    if (name === 'hitPoop') { // 똥 맞으면 찡그린 얼굴(맞음2)을 계속 보여 줘요
      const h = this.c.anims.hitCan; return { frames: [h.frames[Math.min(1, h.frames.length - 1)]], fps: 5, loop: false };
    }
    // 장난 반응: 있는 그림에서 한 장씩 골라 써요
    const pick = { startle: ['held', 1], squirm: ['held', 0], slipped: ['hitBolt', 2] }[name];
    if (pick) { const h = this.c.anims[pick[0]]; return { frames: [h.frames[Math.min(pick[1], h.frames.length - 1)]], fps: 5, loop: false }; }
    return this.c.anims[name] || this.c.anims.idle;
  }
  set(name) { if (this.anim !== name) { this.anim = name; this.frame = 0; this.ft = 0; } }
  // 한 번 재생하는 동작 (ms 동안 다른 동작을 하지 않아요)
  playOnce(name, ms, onEnd) {
    this.targetX = null; this.anim = name; this.frame = 0; this.ft = 0;
    const a = this.frames(name);
    this.until = performance.now() + (ms || (a.frames.length / a.fps) * 1000 + 400);
    this.onEnd = onEnd || null;
  }
  decide(now) {
    const opts = [['walk', 30], ['idle', 16], ['sit', 14], ['rest', 8]].filter(([n]) => n !== this.lastChoice);
    let r = Math.random() * opts.reduce((s, o) => s + o[1], 0), pick = 'idle';
    for (const [n, w] of opts) { if ((r -= w) <= 0) { pick = n; break; } }
    this.lastChoice = pick;
    if (pick === 'walk') {
      const dx = (Math.random() * 2 - 1) * WALK_MAX;
      this.targetX = Math.max(D / 2, Math.min(W - D / 2, this.x + dx));
      this.set('walk');
      this.nextDecide = Infinity;
    } else {
      this.targetX = null; this.set(pick);
      const dur = { idle: [3, 7], sit: [5, 10], rest: [6, 12] }[pick];
      this.nextDecide = now + (dur[0] + Math.random() * (dur[1] - dur[0])) * 1000;
    }
  }
  update(dt, now) {
    if (this.rideOn) {
      const c = this.rideOn;
      if (now >= this.rideUntil || !pets.has(c.uid) || c.held || c.hidden) endPiggy(this);
      else {
        this.dir = c.dir; this.x = c.x; this.y = c.y; this.set('sit');
        if (this.bagEl) {
          const back = -c.dir;                             // 업은 친구 옆모습은 dir 쪽을 봐요. 반대쪽 = 등
          const bw = D * 0.36, top = GROUND - c.y - FOOT + D * BAG_Y;
          this.bagEl.style.width = bw + 'px';
          this.bagEl.style.left = (c.x + back * D * BAG_X - bw / 2) + 'px';
          this.bagEl.style.top = top + 'px';
          this.bagEl.classList.toggle('flip', back > 0);   // 옆모습 그림은 오른쪽을 봐요. 업은 친구와 같은 쪽을 보게 뒤집어요
          this.bagEl.classList.toggle('bob', c.anim === 'walk');
        }
        const a0 = this.frames(this.anim); this.ft += dt; const spf0 = 1 / (a0.fps || 2);
        while (this.ft >= spf0) { this.ft -= spf0; if (a0.loop || this.frame < a0.frames.length - 1) this.frame = (this.frame + 1) % a0.frames.length; }
        return;
      }
    }
    if (this.held) { this.set('held'); }
    else if (this.falling) {
      this.vy -= GRAVITY * dt; this.y += this.vy * dt;
      if (this.y <= 0) { this.y = 0; this.vy = 0; this.falling = false; play('drop', 0.7); this.playOnce('idle', 600); }
    } else if (this.until) {
      if (now >= this.until) { this.until = 0; const f = this.onEnd; this.onEnd = null; this.set('idle'); this.nextDecide = now + 1500; if (f) f(); }
    } else if (this.away) {
      this.targetX = null; this.set('rest'); this.nextDecide = now + 1500;
    } else if (config.freeze) {
      // 그대로 멈춰라: 내 화면의 모든 캐릭터가 제자리에 가만히 서 있어요 (맞기·장난 반응은 그대로)
      this.targetX = null; this.set('idle'); this.nextDecide = now + 1500;
    } else if (this.targetX != null) {
      const d = this.targetX - this.x;
      this.dir = d >= 0 ? 1 : -1;
      const step = WALK_SPEED * dt * (this.carrying ? 0.55 : 1);
      if (Math.abs(d) <= step) { this.x = this.targetX; this.targetX = null; this.decide(now); }
      else this.x += step * this.dir;
    } else if (now >= this.nextDecide) this.decide(now);

    const a = this.frames(this.anim);
    this.ft += dt;
    const spf = 1 / (a.fps || 2);
    while (this.ft >= spf) {
      this.ft -= spf;
      if (a.loop || this.frame < a.frames.length - 1) this.frame = (this.frame + 1) % a.frames.length;
    }
  }
  render(hiddenAll) {
    const hide = hiddenAll || this.hidden;
    this.el.classList.toggle('gone', hide);
    this.tag.style.display = hide || this.rideOn ? 'none' : '';   // 가방에 들어가 있을 땐 이름표를 숨겨요
    if (this.bubble) this.bubble.style.display = hide ? 'none' : '';
    if (hide) return;
    this.xmas(performance.now());
    const a = this.frames(this.anim);
    const src = `assets/${a.frames[Math.min(this.frame, a.frames.length - 1)]}`;
    if (this.img.dataset.src !== src) { this.img.src = src; this.img.dataset.src = src; }
    const left = this.x - D / 2, top = GROUND - this.y - FOOT;
    this.el.style.transform = `translate(${left}px, ${top}px)`;
    // 업은 옆모습 그림은 오른쪽을 봐요
    this.img.style.transform = (this.carrying ? this.dir < 0 : this.dir * this.facing < 0) ? 'scaleX(-1)' : '';
    this.img.classList.toggle('carrywob', !!this.carrying && this.anim === 'walk');
    this.placeHat(a.frames[Math.min(this.frame, a.frames.length - 1)], this.img.style.transform !== '');
    this.tag.style.left = this.x + 'px';
    const hatUp = this.hasDeco() && HAT_CHARS.has(this.charId) ? 12 : 0;   // 모자 쓰면 이름표를 조금 올려요
    this.tag.style.top = (this.headTop() - 2 - hatUp) + 'px';
    if (this.bubble) { this.bubble.style.left = this.x + 'px'; this.bubble.style.top = this.headTop() - 30 - hatUp + 'px'; }
  }
  // ❄️ 눈은 계속, ☁️ 구름은 1~3분에 한 번쯤 9초 동안
  xmas(now) {
    const on = xmasOn();
    if (this.snow.hidden === on) this.snow.hidden = !on;
    if (!on || now < this.nextCloud) return;
    this.nextCloud = now + 60000 + Math.random() * 120000;
    const cl = el('div', { class: 'cloud' });
    this.el.append(cl); setTimeout(() => cl.remove(), 9200);
  }
  hasDeco() { return xmasOn() && !!DECO[this.charId]; }
  // 🎅 장식: 그림마다 미리 재 둔 위치표(DECOFIT)대로 씌워요
  placeHat(frame, flipped) {
    const fit = this.hasDeco() && DECOFIT[frame];
    this.hat.style.display = fit ? '' : 'none';
    if (!fit) return;
    const d = DECO[this.charId];
    const src = `assets/${typeof d === 'string' ? d : d[fit[3] || 'front']}`;
    if (this.hat.dataset.src !== src) { this.hat.src = src; this.hat.dataset.src = src; }
    const k = D / 512, [dx, dy, s] = fit, w = 512 * s;
    this.hat.style.width = w * k + 'px';
    this.hat.style.left = (flipped ? 512 - dx - w : dx) * k + 'px';
    this.hat.style.top = dy * k + 'px';
    this.hat.style.transform = flipped ? 'scaleX(-1)' : '';
  }
  headTop() { return GROUND - this.y - FOOT + D * 0.26; }       // 머리 위 (말풍선 자리)
  headCenter() { return { x: this.x, y: GROUND - this.y - FOOT + D * 0.48 }; }
  handPos() { return { x: this.x + this.dir * this.facing * D * 0.25, y: GROUND - this.y - FOOT + D * 0.55 }; }
  setTag(name, badges) { this.tag.textContent = `${badges ? badges + ' ' : ''}${name}`; }
  setBubble(text, kind = 'mood') {
    if (kind === 'mood') this.moodText = text || '';
    const show = this.sayText || this.moodText;
    if (!show) { if (this.bubble) { this.bubble.remove(); this.bubble = null; } return; }
    if (!this.bubble) { this.bubble = el('div', { class: 'bubble' }); stage.append(this.bubble); }
    this.bubble.textContent = show;
    this.bubble.classList.toggle('say', !!this.sayText);
  }
  say(text, ms = 2600) {
    this.sayText = text; this.setBubble(this.moodText);
    clearTimeout(this.sayT); this.sayT = setTimeout(() => { this.sayText = ''; this.setBubble(this.moodText); }, ms);
  }
  destroy() { this.el.remove(); this.tag.remove(); if (this.bubble) this.bubble.remove(); }
}

// ---------------------------------------------------------------- 마우스: 클릭 통과 처리
let ignoring = true, dragging = null;
function setIgnore(v) { if (v !== ignoring) { ignoring = v; window.api.setIgnore(v); } }
window.addEventListener('mousemove', (e) => {
  if (dragging) return dragMove(e);
  const t = document.elementFromPoint(e.clientX, e.clientY);
  setIgnore(!(t && t.closest('.hit')));
});
window.addEventListener('mouseup', (e) => { if (dragging) dragEnd(e); });
window.addEventListener('blur', () => closeMenus());
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMenus(); closeCards(); } });
// 입력칸을 누르면 창에 키보드 초점을 줘요
document.addEventListener('mousedown', (e) => { if (e.target.closest('input,textarea')) window.api.focusPet(); }, true);

function onPetDown(e, pet) {
  if (e.button !== 0) return;
  e.preventDefault();
  dragging = { pet, sx: e.clientX, sy: e.clientY, moved: false, ox: e.clientX - pet.x, oy: (GROUND - pet.y) - e.clientY };
}
function dragMove(e) {
  const d = dragging;
  if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 6) {
    d.moved = true; d.pet.held = true; d.pet.targetX = null; d.pet.until = 0; d.pet.el.classList.add('held');
    voice(d.pet.charId, 'pickup', 0.7);
    closeMenus();
  }
  if (d.moved) {
    d.pet.x = Math.max(D / 2, Math.min(W - D / 2, e.clientX - d.ox));
    d.pet.y = Math.max(0, GROUND - (e.clientY + d.oy));
  }
}
function dragEnd() {
  const d = dragging; dragging = null;
  d.pet.el.classList.remove('held');
  if (d.moved) { d.pet.held = false; d.pet.falling = d.pet.y > 0; d.pet.vy = 0; if (!d.pet.falling) d.pet.playOnce('idle', 500); return; }
  // 클릭: 두 번 누르면 바로 '방해금지 + 모든 캐릭터 숨기기', 한 번이면 메뉴
  const now = performance.now();
  if (lastPetClick && now - lastPetClick.t < DBL_MS) { clearTimeout(lastPetClick.timer); lastPetClick = null; quickHide(); return; }
  const pet = d.pet;
  lastPetClick = { t: now, timer: setTimeout(() => { lastPetClick = null; if (pet.isMe) openMyMenu(pet); else openFriendMenu(pet); }, DBL_MS) };
}
// 캐릭터를 두 번 누르면: 방해금지 켜기 + 모든 캐릭터 숨기기 (다시 보이려면 작업표시줄 아이콘 메뉴·설정에서 꺼요)
const DBL_MS = 300;
let lastPetClick = null, quickHideAt = -1e9;
function quickHide() {
  closeMenus(); quickHideAt = performance.now();
  window.api.setConfig({ dnd: true, hide: { ...(config.hide || {}), all: true } });
  toast('🙈 방해금지 + 모두 숨기기! 다시 보려면 작업표시줄 아이콘 오른쪽 클릭 → 「강제 방해금지 모드 끄기」', null, 5000);
}

// ---------------------------------------------------------------- 메뉴
let openPops = [];
function closeMenus() { openPops.filter((p) => p.dataset.kind === 'menu').forEach((p) => p.remove()); openPops = openPops.filter((p) => p.isConnected); }
function closeCards() { openPops.forEach((p) => p.remove()); openPops = []; }
function placePop(pop, x, yBottom) {
  stage.append(pop);
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(W - w - 8, x - w / 2)) + 'px';
  pop.style.top = Math.max(8, yBottom - h) + 'px';
  openPops.push(pop);
  return pop;
}
function btn(emoji, label, onclick, opts = {}) {
  return el('button', { class: opts.on ? 'on' : '', disabled: opts.disabled, title: opts.title, onclick }, el('span', { class: 'e', text: emoji }), label);
}

function openMyMenu(pet) {
  closeMenus();
  play('window_open', 0.35);
  voice(pet.charId, 'default', 0.6);
  const m = members[myUid] || {};
  const pop = el('div', { class: 'pop hit', 'data-kind': 'menu' },
    el('div', { class: 'ph' }, el('img', { src: `assets/${pet.c.face}` }), el('div', {}, m.name || '나', el('div', { class: 'mood', text: config.dnd ? '🔕 방해금지 중' : '무엇을 할까요?' }))),
    el('div', { class: 'grid' },
      btn('💬', '기분', () => { closeMenus(); openMoodEditor(pet); }),
      btn('🥠', '포춘쿠키', () => { closeMenus(); openFortune(); }),
      btn('📢', '확성기', () => { closeMenus(); openMegaphone(); }),
      btn('🎨', '그림 맞추기', () => openQuizCompose()),
      btn('💩', '똥싸기', () => { closeMenus(); doAct('poop'); }),
      btn('🍚', '배부름', () => { closeMenus(); doAct('full'); }),
      btn('🍃', '인생무상', () => { closeMenus(); doAct('sigh'); }),
      btn('🔕', '방해금지', () => { closeMenus(); window.api.setConfig({ dnd: !config.dnd }); }, { on: config.dnd }),
      btn('⚙️', '설정', () => { closeMenus(); window.api.openSettings(); }),
    ),
    el('div', { class: 'grid one' },
      (() => { const b = btn('🗂️', `보관함 (${(config.archive || []).length})`, () => openArchive()); const n = newInBox(); if (n) b.append(el('span', { class: 'badge', text: String(n) })); return b; })()),
    el('div', { class: 'grid one', style: { marginTop: '6px' } },
      btn(config.freeze ? '🏃' : '🧊', config.freeze ? '다시 움직이기' : '그대로 멈춰라', () => {
        closeMenus(); const v = !config.freeze; window.api.setConfig({ freeze: v });
        toast(v ? '🧊 그대로 멈춰라! 모두 제자리에 서 있어요' : '🏃 다시 돌아다녀요');
      }, { on: config.freeze })));
  placePop(pop, pet.x, pet.headTop() - 56);
}

function openFriendMenu(pet) {
  closeMenus();
  play('window_open', 0.35);
  voice(pet.charId, 'default', 0.6);
  const m = members[pet.uid] || {}, st = status[pet.uid] || {};
  const dnd = !!st.dnd;
  const mood = st.moodDay === dayKey() && st.mood ? `“${st.mood}”` : '';
  const pop = el('div', { class: 'pop hit', 'data-kind': 'menu' },
    el('div', { class: 'ph' }, el('img', { src: `assets/${pet.c.face}` }), el('div', {}, m.name || '친구', el('div', { class: 'mood', text: mood }))),
    el('div', { class: 'gl', text: '던지기' }),
    el('div', { class: 'grid', style: { gridTemplateColumns: xmasOn() ? 'repeat(5, 52px)' : 'repeat(4, 64px)' } },
      btn('🥫', '깡통', () => { closeMenus(); requestThrow(pet.uid, 'can'); }, { disabled: dnd }),
      btn('💩', '똥', () => { closeMenus(); requestThrow(pet.uid, 'poop'); }, { disabled: dnd }),
      btn('⚡', '번개', () => { closeMenus(); requestThrow(pet.uid, 'bolt'); }, { disabled: dnd }),
      btn('🎈', '물풍선', () => { closeMenus(); requestThrow(pet.uid, 'balloon'); }, { disabled: dnd }),
      // ⛄ 눈사람: 12월에만 (크리스마스 꾸미기를 끄면 같이 꺼져요)
      xmasOn() ? btn('⛄', '눈사람', () => { closeMenus(); requestThrow(pet.uid, 'snowman'); }, { disabled: dnd }) : null,
    ),
    el('div', { class: 'gl', text: '장난' }),
    el('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(3, 1fr)' } },
      btn('🔨', '뿅망치', () => { closeMenus(); requestPrank(pet.uid, 'hammer'); }, { disabled: dnd }),
      btn('👉', '콕', () => { closeMenus(); requestPrank(pet.uid, 'poke'); }, { disabled: dnd }),
      btn('🪶', '간지럼', () => { closeMenus(); requestPrank(pet.uid, 'tickle'); }, { disabled: dnd }),
      btn('🍌', '바나나', () => { closeMenus(); requestBanana(pet.uid); }, { disabled: dnd }),
      btn('🏷️', '이름표', () => { closeMenus(); openNameTag(pet); }, { disabled: dnd }),
      PIGGY_ON ? btn('🐨', '업히기', () => { closeMenus(); requestPrank(pet.uid, 'piggy'); }, { disabled: dnd }) : null,
    ),
    el('div', { class: 'grid one' }, btn('✉️', '쪽지', () => { closeMenus(); openCompose(pet.uid); })),
    dnd ? el('div', { class: 'note', text: '🔕 방해금지 중이에요. 쪽지는 끝나면 도착해요.' }) : null);
  placePop(pop, pet.x, pet.headTop() - 56);
}

function openMoodEditor(pet) {
  const st = status[myUid] || {};
  const cur = st.moodDay === dayKey() ? st.mood || '' : '';
  const input = el('input', { maxlength: LIMITS.MOOD_MAX, value: cur, placeholder: '오늘의 기분 (30자)' });
  const save = async (text) => {
    pop.remove();
    await update(R(room, 'status', myUid), { mood: text, moodDay: dayKey(), updatedAt: serverTimestamp() }).catch((e) => toast(friendlyError(e)));
    play('window_close', 0.4);
  };
  const pop = el('div', { class: 'pop hit', style: { width: '260px' } },
    el('div', { class: 'ph', text: '💬 오늘의 기분' }), input,
    el('div', { class: 'ft' }, el('button', { onclick: () => save('') }, '지우기'), el('button', { onclick: () => pop.remove() }, '취소'),
      el('button', { class: 'primary', onclick: () => save(input.value.trim().slice(0, LIMITS.MOOD_MAX)) }, '저장')));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(input.value.trim().slice(0, LIMITS.MOOD_MAX)); });
  placePop(pop, pet.x, pet.headTop() - 20);
  window.api.focusPet(); setTimeout(() => input.focus(), 50);
}

// ---------------------------------------------------------------- 오류 기록 (사용자 폴더 log.txt)
function logError(where, e) {
  try { window.api.log(`[${where}] ${e?.code || ''} ${e?.message || e}`); } catch { /* */ }
}
window.addEventListener('error', (e) => logError('error', e.error || e.message));
window.addEventListener('unhandledrejection', (e) => logError('promise', e.reason));

// ---------------------------------------------------------------- 알림
function toast(text, charId, ms = 4200) {
  const t = el('div', { class: 'toast' }, charId ? el('img', { src: `assets/${charById(charId).face}` }) : null, text);
  toasts.append(t);
  setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 450); }, ms);
}
const nameOf = (uid) => members[uid]?.name || '친구';

// ---------------------------------------------------------------- 신호(inbox)
function onlineOthers() { return Object.keys(online).filter((u) => u !== myUid && online[u]); }
async function sendEvent(targets, data) {
  const payload = { ...data, from: myUid, ts: serverTimestamp() };
  await Promise.all([...new Set(targets)].map((to) => push(R(room, 'inbox', to), payload))).catch((e) => console.warn(e));
}
function handleEvent(ev) {
  if (ev.type === 'throw') animateThrow(ev.from, ev.to, ev.item);
  else if (ev.type === 'act') animateAct(ev.from, ev.kind);
  else if (ev.type === 'notesent') { /* 예전 버전이 보내는 신호: 이제 다른 친구의 쪽지는 안 보여 줘요 */ }
  else if (ev.type === 'prank') animatePrank(ev.from, ev.to, ev.kind);
  else if (ev.type === 'banana') placeBanana(ev.from, ev.to, ev.dx);
  else if (ev.type === 'nametag') setNameTag(ev.from, ev.to, ev.text);
  else if (ev.type === 'nametagoff') clearNameTag(ev.from, false);
}

// ---------------------------------------------------------------- 던지기
function requestThrow(toUid, item) {
  const now = Date.now();
  if (now - lastThrow < LIMITS.THROW_COOLDOWN) { toast('조금만 쉬었다 던져요 (3초)'); return; }
  if (status[toUid]?.dnd) { toast(`${nameOf(toUid)}님은 방해금지 중이에요 🔕`); return; }
  lastThrow = now;
  animateThrow(myUid, toUid, item);
  sendEvent(onlineOthers(), { type: 'throw', to: toUid, item });
}
function animateThrow(fromUid, toUid, item) {
  const from = pets.get(fromUid), to = pets.get(toUid);
  if (!to) return;
  if (toUid === myUid && config.dnd) return;                 // 받는 쪽에서도 방해금지면 무시
  if (from && !from.hidden) { from.dir = to.x >= from.x ? from.facing : -from.facing; from.playOnce('throw', 900); }
  play('can_throw', 0.8);
  setTimeout(() => {
    const a = from && !from.hidden ? from.handPos() : { x: to.x < W / 2 ? W + 40 : -40, y: GROUND - 300 };
    const img = el('img', { class: `fly${item === 'poop' || item === 'balloon' || item === 'snowman' ? ' big' : ''}`, src: `assets/props/${{ bolt: 'bolt_fly', poop: 'poop_fly', balloon: 'water_balloon', snowman: 'snowman_fly' }[item] || 'can_fly'}.png` });
    stage.append(img);
    const dur = item === 'bolt' ? 420 : 700, t0 = performance.now();
    const flipX = (to.x < a.x) ? -1 : 1;
    const step = (now) => {
      const t = Math.min(1, (now - t0) / dur);
      const b = hitPoint(to, item); // 맞는 그림이 뜨는 자리로 날아가요
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t - Math.sin(Math.PI * t) * (item === 'bolt' ? 40 : 140);
      const rot = item === 'bolt' ? 0 : (item === 'poop' || item === 'balloon' || item === 'snowman') ? Math.sin(t * Math.PI * 4) * 10 : t * 720;
      img.style.transform = `translate(${x}px, ${y}px) scaleX(${flipX}) rotate(${rot}deg)`;
      if (t < 1) requestAnimationFrame(step);
      else { img.remove(); hit(to, item, fromUid); }
    };
    requestAnimationFrame(step);
  }, from && !from.hidden ? 280 : 0);
}
// 맞는 물건이 머리에 닿는 자리 (캐릭터별 머리 꼭대기 높이, 물건별 보정 px)
const HEAD_TOP = { monkey: 0.40, ferret: 0.37, otter: 0.46, fennec: 0.36 };
const ITEM_OFF = { can: -4, bolt: -6, poop: -19, snowman: 12 };
function hitPoint(pet, item) {
  return { x: pet.x, y: GROUND - pet.y - FOOT + D * (HEAD_TOP[pet.charId] ?? 0.4) + (ITEM_OFF[item] ?? -4) };
}
function hit(pet, item, fromUid) {
  if (item === 'balloon') { balloonHit(pet, fromUid); return; }
  // 효과는 단순하게: 맞은 그림 한 번 + 소리 하나 + 짧은 맞는 동작
  const c = hitPoint(pet, item); // 머리에 닿게
  const fx = el('img', { class: 'impact', src: `assets/props/${{ bolt: 'bolt_hit', poop: 'poop_hit', snowman: 'snowman_hit' }[item] || 'can_hit'}.png`, style: { left: c.x + 'px', top: c.y + 'px' } });
  stage.append(fx); setTimeout(() => fx.remove(), 1000);
  play({ bolt: 'bolt', poop: 'poop', snowman: 'drop' }[item] || 'can_hit', 0.9);
  pet.held = false; pet.falling = false; pet.y = 0;
  pet.playOnce({ bolt: 'hitBolt', poop: 'hitPoop' }[item] || 'hitCan', 1500); // 물건(1초)이 사라질 때까지 맞는 동작 유지
  if (pet.uid === myUid && fromUid !== myUid) toast(`${nameOf(fromUid)}님이 ${{ bolt: '번개를 ⚡', poop: '똥을 💩', balloon: '물풍선을 🎈', snowman: '눈사람을 ⛄' }[item] || '빈 깡통을 🥫'} 던졌어요!`, members[fromUid]?.char);
}

// ---------------------------------------------------------------- 확성기 (방의 모든 친구에게)
// 화면 가운데에 압정 꽂힌 종이 한 장 + 아래 알약 모양 바. 창틀 없이 종이만 보여요.
function megaSheet(body, bar, mid = null) {
  const sheet = el('div', { class: 'msheet hit' }, ...body);
  const wrap = el('div', { class: 'mwrap boom' },
    el('img', { class: 'mpin', src: 'assets/props/mega_pin.png', draggable: 'false' }),
    el('span', { class: 'mspk' }), sheet, mid, el('div', { class: 'mbar hit' }, ...bar));
  stage.append(wrap); recenter(wrap); openPops.push(wrap);
  return { wrap, sheet };
}
function openMegaphone() {
  const others = Object.keys(members).filter((u) => u !== myUid);
  if (!others.length) { toast('아직 방에 친구가 없어요.'); return; }
  const ta = el('textarea', { class: 'mta', maxlength: LIMITS.NOTE_MAX, placeholder: '모두에게 외칠 말 (200자)' });
  const send = el('button', { class: 'primary' }, '📢 외치기');
  const cancel = el('button', {}, '취소');
  const { wrap } = megaSheet([ta], [el('span', { class: 'mlbl', text: '📢 모두에게 확성기' }), cancel, send]);
  cancel.onclick = () => { wrap.remove(); openPops = openPops.filter((p) => p !== wrap); };
  send.onclick = async () => {
    const text = ta.value.trim().slice(0, LIMITS.NOTE_MAX);
    if (!text) { ta.focus(); return; }
    send.disabled = true;
    if (await sendMega(text, null)) cancel.onclick(); else send.disabled = false;
  };
  window.api.focusPet(); setTimeout(() => ta.focus(), 60);
}
// 확성기 보내기: 나를 뺀 방의 모든 친구에게 (꺼져 있으면 켤 때 받아요)
async function sendMega(text, re) {
  if (Date.now() - lastNote < LIMITS.NOTE_COOLDOWN) { toast('천천히 보내 주세요'); return false; }
  lastNote = Date.now();
  const others = Object.keys(members).filter((u) => u !== myUid);
  const me = members[myUid] || {};
  const payload = { from: myUid, name: me.name || '', char: me.char || '', text, mega: true, re: re ? re.slice(0, 60) : null, ts: serverTimestamp() };
  try { await Promise.all(others.map((u) => push(R(room, 'notes', u), payload))); }
  catch (e) { toast(friendlyError(e)); return false; }
  const meP = pets.get(myUid);
  if (meP && !meP.hidden) { meP.playOnce('send', 1300); meP.say('📢 ' + text.slice(0, 20) + (text.length > 20 ? '…' : ''), 3000); }
  play('note_arrive', 0.8);
  const off = others.filter((u) => !online[u]).length;
  toast(`📢 모두에게 외쳤어요!${off ? ` (꺼져 있는 ${off}명은 켜면 받아요)` : ''}`);
  return true;
}
// 받은 확성기: 화면 가운데에 바로 떠요. 종이를 누르면 닫히고, [답장]을 누르면 바로 써요.
function megaShownNow() { return openPops.some((p) => p.isConnected && p.classList.contains('mwrap') && p.dataset.kind === 'note'); }
function megaArrived(id, data) {
  const n = { id, data, el: null, lx: W / 2, opened: false, arrived: true };
  notes.set(id, n);
  play('note_arrive', 0.9);
  if (megaShownNow()) { refreshDock(); bumpDock('mega'); return; }   // 이미 한 장 떠 있으면 📢 아이콘 숫자만 올라가요
  showMega(n);
}
function showMega(n) {
  const { id, data } = n;
  n.opened = true; refreshDock();
  const c = charById(data.char);
  const txt = el('div', { class: 'mtxt', text: data.text || '' });
  const re = data.re ? el('div', { class: 'mre', text: `↩ ${data.re}` }) : null;
  const lbl = el('span', { class: 'mlbl' }, el('img', { src: `assets/${c.face}` }), `📢 ${data.name || '친구'}의 확성기 · 클릭하면 닫혀요`);
  const replyBtn = el('button', { class: 'primary' }, '답장');
  const { wrap, sheet } = megaSheet([re, txt], [lbl, replyBtn]);
  wrap.dataset.kind = 'note';
  const stacked = openPops.filter((p) => p !== wrap && p.classList.contains('mwrap')).length;
  if (stacked) { wrap.style.left = (parseFloat(wrap.style.left) + stacked * 24) + 'px'; wrap.style.top = (parseFloat(wrap.style.top) + stacked * 24) + 'px'; }
  let writing = false;
  sheet.addEventListener('click', () => { if (!writing) crumple(wrap, n); });
  const bar = replyBtn.parentElement;
  replyBtn.onclick = () => {
    writing = true;
    const ta = el('textarea', { class: 'mta', maxlength: LIMITS.NOTE_MAX, placeholder: '모두에게 답장 (200자)' });
    const send = el('button', { class: 'primary' }, '📢 모두에게 답장');
    const cancel = el('button', {}, '취소');
    txt.replaceWith(ta); if (re) re.remove();
    sheet.prepend(el('div', { class: 'mre', text: `↩ ${(data.text || '').slice(0, 60)}` }));
    bar.replaceChildren(el('span', { class: 'mlbl', text: '✏️ 답장 쓰는 중' }), cancel, send);
    const back = (doneText) => {
      writing = false; sheet.replaceChildren(...[re, txt].filter(Boolean));
      bar.replaceChildren(doneText ? el('span', { class: 'mlbl sent', text: doneText }) : lbl, ...(doneText ? [] : [replyBtn]));
    };
    cancel.onclick = () => back(null);
    send.onclick = async () => {
      const text = ta.value.trim().slice(0, LIMITS.NOTE_MAX);
      if (!text) { ta.focus(); return; }
      send.disabled = true;
      if (await sendMega(text, data.text)) { back('모두에게 답장했어요 ✓'); writing = true; closeAfterReply(wrap, n); } else send.disabled = false;
    };
    window.api.focusPet(); setTimeout(() => ta.focus(), 50);
  };
}

// ---------------------------------------------------------------- 장난 (뿅망치·콕·간지럼·물풍선·바나나·이름표)
const nameTags = {};            // uid → { text, until, from }
const bananas = new Map();      // 'from>to' → { el, from, to, x, until }
const BANANA_MS = 30 * 60 * 1000, NAMETAG_MS = 3 * 60 * 1000;
function prankReady(toUid) {
  const now = Date.now();
  if (now - lastThrow < LIMITS.THROW_COOLDOWN) { toast('조금만 쉬었다 해요 (3초)'); return false; }
  if (status[toUid]?.dnd) { toast(`${nameOf(toUid)}님은 방해금지 중이에요 🔕`); return false; }
  lastThrow = now; return true;
}
function fxImg(cls, name, x, y, ms) {
  const e = el('div', { class: `emo ${cls}`, style: { left: x + 'px', top: y + 'px' } }, el('img', { src: `assets/props/${name}.png`, draggable: 'false' }));
  stage.append(e); setTimeout(() => e.remove(), ms); return e;
}
function fx(cls, text, x, y, ms) {
  const e = el('div', { class: `emo ${cls}`, text, style: { left: x + 'px', top: y + 'px' } });
  stage.append(e); setTimeout(() => e.remove(), ms); return e;
}
function requestPrank(toUid, kind) {
  if (!prankReady(toUid)) return;
  animatePrank(myUid, toUid, kind);
  sendEvent(onlineOthers(), { type: 'prank', to: toUid, kind });
}
function prankToast(fromUid, toUid, what) {
  if (toUid === myUid && fromUid !== myUid) toast(`${nameOf(fromUid)}님이 ${what}`, members[fromUid]?.char);
}
function animatePrank(fromUid, toUid, kind) {
  const pet = pets.get(toUid);
  if (!pet || pet.hidden) return;
  if (toUid === myUid && config.dnd) return;
  const top = GROUND - pet.y - FOOT;
  if (kind === 'hammer') {
    fxImg('hammer', 'toy_hammer', pet.x + 80, top + D * 0.40, 900);
    setTimeout(() => {
      play('can_hit', 0.9);
      pet.held = false; pet.falling = false; pet.y = 0;
      pet.playOnce('hitPoop', 1600); voice(pet.charId, 'hit', 0.8); // 머리 위 표시가 없는 찡그린 얼굴
    }, 300);
    prankToast(fromUid, toUid, '뿅망치로 뿅! 🔨 때렸어요!');
  } else if (kind === 'poke') {
    const side = pet.x > W / 2 ? 1 : -1;            // 화면 안쪽에서 찔러요
    const f = fxImg(`poke${side > 0 ? ' r' : ''}`, 'poke_finger', pet.x + side * 72, top + D * 0.62, 900);
    f.style.setProperty('--dx', `${-side * 26}px`);
    setTimeout(() => {
      voice(pet.charId, 'pickup', 0.8);
      if (!pet.held) { pet.targetX = null; pet.until = 0; pet.set('startle'); pet.falling = true; pet.vy = 520; pet.y = Math.max(pet.y, 1); }
    }, 320);
    prankToast(fromUid, toUid, '콕 찔렀어요! 👉');
  } else if (kind === 'tickle') {
    fxImg('feather', 'tickle_feather', pet.x + 50, top + D * 0.58, 1700);
    pet.playOnce('squirm', 1800);
    pet.img.classList.add('wiggle'); setTimeout(() => pet.img.classList.remove('wiggle'), 1700);
    voice(pet.charId, 'happy', 0.8);
    pet.say('히히힛 간지러워!', 1800);
    prankToast(fromUid, toUid, '간지럽혔어요! 🪶');
  } else if (kind === 'piggy') {
    const rider = pets.get(fromUid);
    if (!rider || rider.hidden || rider === pet) return;
    startPiggy(rider, pet);
    prankToast(fromUid, toUid, '등에 업혔어요! 🐨');
  }
}
// 업히기: 장난 건 캐릭터가 친구 등에 올라타서 6초 동안 같이 다녀요
const PIGGY_MS = 6000;
const BAG_X = 0.14, BAG_Y = 0.49;   // 가방 자리 (등 쪽으로 얼마나, 위에서 얼마나)
// 업히기는 '완전 옆모습' 업은 캐릭터 그림(carry_stand/carry_walk)이 오면 켜요
var PIGGY_ON = true;
function startPiggy(rider, carrier) {
  if (rider.rideOn) return;
  voice(rider.charId, 'happy', 0.8);
  rider.held = false; rider.falling = false; rider.until = 0; rider.targetX = null;
  rider.rideOn = carrier; rider.rideUntil = performance.now() + PIGGY_MS;
  // 친구 등의 가방에 쏙 들어가서 얼굴만 내밀어요
  rider.el.classList.add('inbag');
  rider.bagEl = el('div', { class: 'bagride' },
    el('img', { class: 'bface', src: `assets/props/bagside_${rider.charId}_happy.png`, draggable: 'false' }),
    el('img', { class: 'bbag', src: 'assets/props/piggy_bag_side.png', draggable: 'false' }));
  stage.append(rider.bagEl);
  play('note_arrive', 0.6);
  carrier.carrying = rider;
  carrier.say('끙차… 무거워!', 2200);
  voice(carrier.charId, 'sigh', 0.7);
  // 업은 친구는 천천히 몇 걸음 걸어요
  carrier.until = 0; carrier.held = false;
  const dx = (carrier.x > W / 2 ? -1 : 1) * (120 + Math.random() * 80);
  carrier.targetX = Math.max(D / 2, Math.min(W - D / 2, carrier.x + dx)); carrier.set('walk'); carrier.nextDecide = Infinity;
}
function endPiggy(rider) {
  const carrier = rider.rideOn;
  rider.rideOn = null; rider.el.classList.remove('inbag');
  if (rider.bagEl) { rider.bagEl.remove(); rider.bagEl = null; }
  if (carrier) carrier.carrying = null;
  rider.x = Math.max(D / 2, Math.min(W - D / 2, rider.x + (carrier ? -carrier.dir * 40 : 0)));
  rider.falling = true; rider.vy = 260; rider.set('held');
  rider.say('히히 재밌다!', 1500);
}
function balloonHit(pet, fromUid) {
  const c = hitPoint(pet, 'can');
  fxImg('splash', 'water_splash', c.x, c.y, 700);
  play('drop', 1); play('poop', 0.5);
  pet.held = false; pet.falling = false; pet.y = 0;
  pet.playOnce('hitCan', 1500); setTimeout(() => voice(pet.charId, 'hit', 0.8), 120);
  const drops = el('div', { class: 'emo drops' }, el('img', { src: 'assets/props/wet_drops.png', draggable: 'false' }));
  stage.append(drops);
  const t0 = performance.now();
  const follow = (now) => {
    drops.style.left = pet.x + 'px'; drops.style.top = (GROUND - pet.y - FOOT + D * 0.34) + 'px';
    if (now - t0 < 3500 && drops.isConnected && !pet.hidden) requestAnimationFrame(follow); else drops.remove();
  };
  requestAnimationFrame(follow);
  if (pet.uid === myUid && fromUid !== myUid) toast(`${nameOf(fromUid)}님이 물풍선을 🎈 던졌어요!`, members[fromUid]?.char);
}

// 바나나 껍질: 친구 근처 바닥에 놓아요. 걸어가다 밟으면 꽈당. 30분 지나면 사라져요. 친구 한 명에게 1개.
function requestBanana(toUid) {
  const b = bananas.get(`${myUid}>${toUid}`);
  if (b && b.until > Date.now()) { toast(`${nameOf(toUid)}님 근처에 이미 바나나가 있어요 🍌`); return; }
  if (!prankReady(toUid)) return;
  const dx = (Math.random() < 0.5 ? -1 : 1) * Math.round(90 + Math.random() * 60);
  placeBanana(myUid, toUid, dx);
  sendEvent(onlineOthers(), { type: 'banana', to: toUid, dx });
  toast(`🍌 ${nameOf(toUid)}님 근처에 바나나 껍질을 놓았어요! (30분)`);
}
function placeBanana(fromUid, toUid, dx) {
  const pet = pets.get(toUid);
  if (!pet) return;
  if (toUid === myUid && config.dnd) return;
  const id = `${fromUid}>${toUid}`;
  removeBanana(id);
  const x = Math.max(40, Math.min(W - 40, pet.x + (Number(dx) || 100)));
  const e = el('div', { class: 'emo banana', style: { left: x + 'px', top: (GROUND + 4) + 'px' } }, el('img', { src: 'assets/props/banana_peel.png', draggable: 'false' }));
  stage.append(e);
  bananas.set(id, { el: e, from: fromUid, to: toUid, x, until: Date.now() + BANANA_MS });
  play('drop', 0.5);
}
function removeBanana(id) { const b = bananas.get(id); if (b) { b.el.remove(); bananas.delete(id); } }
function checkBananas() {
  if (!bananas.size) return;
  const now = Date.now();
  for (const [id, b] of bananas) {
    if (now > b.until) { removeBanana(id); continue; }
    const pet = pets.get(b.to);
    b.el.style.display = pet && !pet.hidden ? '' : 'none';
    if (!pet || pet.hidden || pet.busy || pet.y > 0 || pet.anim !== 'walk') continue;
    if (Math.abs(pet.x - b.x) < 16) slip(pet, id);
  }
}
function slip(pet, id) {
  const b = bananas.get(id);
  if (b) { b.el.classList.add('flyoff'); bananas.delete(id); setTimeout(() => b.el.remove(), 700); }
  pet.playOnce('slipped', 1900);
  pet.img.classList.add('slipping'); setTimeout(() => pet.img.classList.remove('slipping'), 1500);
  play('drop', 1); setTimeout(() => voice(pet.charId, 'hit', 0.8), 150);
  pet.say('꽈당!', 1600);
}

// 이름표: 6글자까지. 5분 동안 바뀌고, 본인이 자기 캐릭터를 누르면 바로 원래대로.
function openNameTag(pet) {
  const input = el('input', { maxlength: 6, placeholder: '새 이름표 (6글자)' });
  const go = () => {
    const text = input.value.trim().slice(0, 6);
    if (!text) { input.focus(); return; }
    if (!prankReady(pet.uid)) return;
    pop.remove();
    setNameTag(myUid, pet.uid, text);
    sendEvent(onlineOthers(), { type: 'nametag', to: pet.uid, text });
    toast(`🏷️ ${nameOf(pet.uid)}님 이름표를 '${text}'(으)로 바꿨어요! (3분)`);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); if (e.key === 'Escape') pop.remove(); });
  const pop = el('div', { class: 'pop hit', style: { width: '240px' } },
    el('div', { class: 'ph', text: `🏷️ ${nameOf(pet.uid)}님 이름표 바꾸기` }), input,
    el('div', { class: 'ft' }, el('button', { onclick: () => pop.remove() }, '취소'), el('button', { class: 'primary', onclick: go }, '붙이기')));
  placePop(pop, pet.x, pet.headTop() - 40);
  window.api.focusPet(); setTimeout(() => input.focus(), 50);
}
function setNameTag(fromUid, toUid, text) {
  text = String(text || '').trim().slice(0, 6);
  if (!text || !members[toUid]) return;
  if (toUid === myUid && config.dnd) return;
  const until = Date.now() + NAMETAG_MS;
  nameTags[toUid] = { text, until, from: fromUid };
  syncPets();
  play('window_open', 0.5);
  const tp = pets.get(toUid);
  if (tp && !tp.hidden && !tp.held) { setTimeout(() => { tp.playOnce('sigh', 2400); play('sigh', 0.8); tp.say('…내 이름표가?!', 2200); }, 300); }
  setTimeout(() => { if (nameTags[toUid] && nameTags[toUid].until <= Date.now() + 100) { delete nameTags[toUid]; syncPets(); } }, NAMETAG_MS + 200);
  if (toUid === myUid && fromUid !== myUid) toast(`${nameOf(fromUid)}님이 내 이름표를 '${text}'(으)로 바꿨어요! 🏷️ 3분 동안 그대로예요.`, members[fromUid]?.char, 7000);
}
function clearNameTag(uid, broadcast) {
  if (!nameTags[uid]) return;
  delete nameTags[uid];
  syncPets();
  if (broadcast) { play('window_close', 0.5); sendEvent(onlineOthers(), { type: 'nametagoff' }); toast('이름표를 원래대로 돌렸어요 🏷️'); }
}

// ---------------------------------------------------------------- 똥싸기·배부름·인생무상
function doAct(kind) {
  const now = Date.now();
  if (now - lastAct < LIMITS.ACT_COOLDOWN) return;
  lastAct = now;
  animateAct(myUid, kind);
  sendEvent(onlineOthers(), { type: 'act', kind });
}
function animateAct(uid, kind) {
  const pet = pets.get(uid);
  if (!pet || pet.hidden) return;
  pet.held = false; pet.falling = false; pet.y = 0;
  if (kind === 'poop') {
    pet.playOnce('poop', 2600);
    setTimeout(() => play('poop', 0.9), 900);
    setTimeout(() => {
      const p = el('img', { class: 'poop', src: 'assets/props/poop_item.png', style: { left: (pet.x - pet.dir * pet.facing * D * 0.3) + 'px', top: (GROUND - 50) + 'px' } });
      stage.append(p);
      setTimeout(() => { p.style.opacity = '0'; setTimeout(() => p.remove(), 650); }, 5000);
    }, 1500);
  } else if (kind === 'full') {
    pet.playOnce('full', 3000);
    setTimeout(() => play('burp', 0.9), 1000);
    setTimeout(() => pet.say('배부르다…', 2200), 900);
  } else if (kind === 'sigh') {
    pet.playOnce('sigh', 3600);
    setTimeout(() => play('sigh', 0.9), 1100);
    setTimeout(() => pet.say('인생무상…', 2600), 800);
  }
}

// ---------------------------------------------------------------- 쪽지
function paperCard(x, yBottom, children) {
  const card = el('div', { class: 'paper hit unfold' }, ...children);
  return placePop(card, x, yBottom);
}
// 받은 쪽지는 화면 한가운데에 '뽝' 하고 떠요
function centerCard(children) {
  const card = el('div', { class: 'paper hit center boom' }, ...children);
  stage.append(card);
  recenter(card);
  openPops.push(card);
  return card;
}
function recenter(card) {
  const w = card.offsetWidth, h = card.offsetHeight;
  card.style.left = Math.max(8, (W - w) / 2) + 'px';
  card.style.top = Math.max(8, (GROUND - h) / 2) + 'px';
}
function openCompose(toUid, replyTo = null) {
  const others = Object.keys(members).filter((u) => u !== myUid);
  if (!others.length) { toast('아직 방에 친구가 없어요. 방 코드를 알려 주세요!'); return; }
  let target = toUid || (others.length === 1 ? others[0] : null);
  const ta = el('textarea', { maxlength: LIMITS.NOTE_MAX, placeholder: '쪽지 내용 (200자)' });
  const cnt = el('span', { class: 'cnt', text: `0/${LIMITS.NOTE_MAX}` });
  ta.addEventListener('input', () => { cnt.textContent = `${ta.value.length}/${LIMITS.NOTE_MAX}`; });
  const who = el('div', { class: 'who' });
  const renderWho = () => {
    who.innerHTML = '';
    for (const u of others) {
      const m = members[u];
      who.append(el('button', { class: target === u ? 'on' : '', onclick: () => { target = u; renderWho(); } },
        el('img', { src: `assets/${charById(m.char).face}` }), m.name, online[u] ? '' : ' 💤'));
    }
  };
  if (!toUid) renderWho();
  const send = el('button', { class: 'primary' }, '✈️ 날리기');
  const pet = toUid ? pets.get(toUid) : pets.get(myUid);
  const card = paperCard(pet ? pet.x : W / 2, (pet ? pet.headTop() : GROUND) - 20, [
    el('div', { class: 'hd' }, '✉️ ', toUid ? `${nameOf(toUid)}에게 쪽지` : '누구에게 보낼까요?'),
    toUid ? null : who, ta,
    el('div', { class: 'ft' }, cnt, el('button', { onclick: () => card.remove() }, '취소'), send),
  ]);
  send.onclick = async () => {
    const text = ta.value.trim().slice(0, LIMITS.NOTE_MAX);
    if (!target) { toast('받을 친구를 골라 주세요'); return; }
    if (!text) { ta.focus(); return; }
    send.disabled = true;
    const ok = await sendNote(target, text, null);
    if (ok) { flyPaperFrom(card, target); card.remove(); } else send.disabled = false;
  };
  window.api.focusPet(); setTimeout(() => ta.focus(), 60);
}
async function sendNote(to, text, re) {
  if (Date.now() - lastNote < LIMITS.NOTE_COOLDOWN) { toast('천천히 보내 주세요'); return false; }
  lastNote = Date.now();
  const me = members[myUid] || {};
  try {
    await push(R(room, 'notes', to), { from: myUid, name: me.name || '', char: me.char || '', text, re: re ? re.slice(0, 60) : null, ts: serverTimestamp() });
  } catch (e) { toast(friendlyError(e)); return false; }
  const meP = pets.get(myUid);
  if (meP && !meP.hidden) { const tp = pets.get(to); if (tp) meP.dir = tp.x >= meP.x ? meP.facing : -meP.facing; meP.playOnce('send', 1300); }
  play('plane_fly', 0.8);
  // 개별 쪽지는 보낸 사람과 받는 사람만 알아요 (다른 친구 화면엔 비행기가 안 보여요)
  const st = status[to] || {};
  if (!online[to]) toast(`${nameOf(to)}님이 들어오면 도착해요 ✈️`);
  else if (st.dnd) toast(`${nameOf(to)}님은 방해금지 중이라 끝나면 도착해요 🔕`);
  else toast(`${nameOf(to)}님에게 쪽지를 날렸어요 ✈️`);
  return true;
}
// 종이비행기가 a → b 로 날아가요
function flyPlane(a, b, ms, onDone, fade = false) {
  const img = el('img', { class: 'plane', src: 'assets/props/plane_02.png' });
  stage.append(img);
  const t0 = performance.now(), flip = b.x < a.x ? -1 : 1;
  const step = (now) => {
    const t = Math.min(1, (now - t0) / ms), e = 1 - Math.pow(1 - t, 2);
    const x = a.x + (b.x - a.x) * e, y = a.y + (b.y - a.y) * e - Math.sin(Math.PI * t) * 120;
    const fr = Math.floor(now / 140) % 2 ? 'plane_02' : 'plane_03';
    if (!img.src.endsWith(fr + '.png')) img.src = `assets/props/${fr}.png`;
    img.style.transform = `translate(${x}px, ${y}px) scaleX(${flip}) rotate(${Math.sin(now / 160) * 8}deg)`;
    if (fade) img.style.opacity = String(1 - Math.max(0, (t - 0.75) * 4));
    if (t < 1) requestAnimationFrame(step); else { img.remove(); if (onDone) onDone(); }
  };
  requestAnimationFrame(step);
}
function flyPaperFrom(card, toUid) {
  const r = card.getBoundingClientRect();
  const a = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  const tp = pets.get(toUid);
  const b = tp && !tp.hidden ? tp.headCenter() : { x: a.x < W / 2 ? W + 60 : -60, y: a.y - 200 };
  flyPlane(a, b, 1100, null, true);
}

// 받은 쪽지
function landingSpot() {
  const me = pets.get(myUid);
  const base = me && !me.hidden && !config.hide?.all ? me.x : W - 160;
  const taken = [...notes.values()].filter((n) => n.el).map((n) => n.lx);
  let x = base + 80;
  for (let i = 0; i < 12; i++) {
    const cand = base + (i % 2 ? -1 : 1) * (80 + Math.floor(i / 2) * 60);
    if (cand > 40 && cand < W - 40 && !taken.some((t) => Math.abs(t - cand) < 50)) { x = cand; break; }
  }
  return x;
}
// ---------------------------------------------------------------- 안 읽은 쪽지·확성기 아이콘 (종류별 1개 + 숫자)
const dock = { note: null, mega: null };
const DOCK_X = { note: 70, mega: 160, quiz: 250, box: 340 };
function dockPos(kind) { return { x: W - DOCK_X[kind], y: GROUND - 92 }; }
function unread(kind) {
  return [...notes.values()].filter((n) => n.arrived && !n.opened && (kind === 'mega' ? !!n.data.mega : !n.data.mega))
    .sort((a, b) => (b.data.ts || 0) - (a.data.ts || 0));
}
function refreshDock() {
  for (const kind of ['note', 'mega']) {
    const list = unread(kind);
    if (!list.length) { if (dock[kind]) { dock[kind].remove(); dock[kind] = null; } continue; }
    if (!dock[kind]) {
      const icon = kind === 'note' ? el('img', { class: 'p', src: 'assets/props/plane_01.png', draggable: 'false' }) : el('div', { class: 'mg', text: '📢' });
      dock[kind] = el('div', { class: `dockbtn hit ${kind}` }, icon, el('img', { class: 'face', draggable: 'false' }), el('div', { class: 'cnt' }), el('div', { class: 'lb', text: kind === 'note' ? '쪽지' : '확성기' }));
      dock[kind].addEventListener('click', () => openInboxList(kind));
      stage.append(dock[kind]);
    }
    const d = dockPos(kind);
    dock[kind].style.left = d.x + 'px'; dock[kind].style.top = d.y + 'px';
    dock[kind].querySelector('.cnt').textContent = String(list.length);
    dock[kind].querySelector('.face').src = `assets/${charById(list[0].data.char).face}`;
    dock[kind].title = `${kind === 'note' ? '안 읽은 쪽지' : '안 읽은 확성기'} ${list.length}개`;
  }
}
function bumpDock(kind) { const b = dock[kind]; if (!b) return; b.classList.remove('bump'); void b.offsetWidth; b.classList.add('bump'); }
function openInboxList(kind) {
  closeMenus();
  const list = unread(kind);
  if (!list.length) return;
  if (list.length === 1) { kind === 'note' ? openNote(list[0]) : showMega(list[0]); return; }   // 하나뿐이면 바로 열어요
  play('window_open', 0.35);
  const rows = list.map((n) => {
    const c = charById(n.data.char);
    const t = n.data.ts ? new Date(n.data.ts - 0).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    const row = el('button', { class: 'irow' }, el('img', { src: `assets/${c.face}` }),
      el('div', { class: 'it' }, el('div', { class: 'in' }, el('b', { text: n.data.name || '친구' }), el('span', { text: t })),
        el('div', { class: 'ip', text: (n.data.text || '').replace(/\s+/g, ' ').slice(0, 40) })));
    row.addEventListener('click', () => { closeMenus(); kind === 'note' ? openNote(n) : showMega(n); });
    return row;
  });
  // 모아진 것들을 한 번에 지워요 (보관함에는 그대로 남아요)
  const clearAll = el('button', { class: 'iclear' }, '🗑️ 모두 지우기');
  clearAll.addEventListener('click', () => {
    for (const n of unread(kind)) { if (n.el) n.el.remove(); notes.delete(n.id); remove(R(room, 'notes', myUid, n.id)).catch(() => {}); }
    closeMenus(); play('note_crumple', 0.8); refreshDock();
    toast(`${kind === 'note' ? '쪽지' : '확성기'}를 모두 지웠어요. 보관함에는 남아 있어요 🗂️`);
  });
  const pop = el('div', { class: 'pop hit inbox', 'data-kind': 'menu' },
    el('div', { class: 'ihrow' }, el('div', { class: 'ih', text: `${kind === 'note' ? '✈️ 안 읽은 쪽지' : '📢 안 읽은 확성기'} ${list.length}개` }), clearAll),
    el('div', { class: 'ilist' }, ...rows));
  const d = dockPos(kind);
  placePop(pop, d.x + 40, d.y - 8);
}

// ---------------------------------------------------------------- 보관함 (받은 쪽지·확성기, 이 PC에 최대 20개)
const ARCHIVE_MAX = 20;
function archiveAdd(id, data) {
  if (!data || data.from === myUid) return;                 // 내가 보낸 건 저장하지 않아요
  const list = Array.isArray(config.archive) ? config.archive.slice() : [];
  if (list.some((a) => a.id === id)) return;
  list.unshift({ id, kind: data.mega ? 'mega' : 'note', name: data.name || '친구', char: data.char || '', text: String(data.text || '').slice(0, 300), re: data.re || null, ts: Number(data.ts) || Date.now() });
  list.sort((a, b) => b.ts - a.ts);
  config.archive = list.slice(0, ARCHIVE_MAX);              // 20개가 넘으면 가장 오래된 것부터 지워요
  window.api.setConfig({ archive: config.archive });
}
function openArchive() {
  closeMenus();
  const list = Array.isArray(config.archive) ? config.archive : [];
  play('window_open', 0.35);
  const rows = list.map((a) => {
    const c = charById(a.char);
    const t = new Date(a.ts).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const row = el('button', { class: 'irow' }, el('img', { src: `assets/${c.face}` }),
      el('div', { class: 'it' }, el('div', { class: 'in' }, el('b', { text: `${a.kind === 'mega' ? '📢' : a.kind === 'quiz' ? '🎨' : '✈️'} ${a.kind === 'quiz' && a.mine ? '내 문제' : a.name}` }), a.isNew ? el('i', { class: 'new', text: '새' }) : null, el('span', { text: t })),
        el('div', { class: 'ip', text: a.kind === 'quiz' ? `그림 문제 · 정답 ${a.answer}` : a.text.replace(/\s+/g, ' ').slice(0, 40) })));
    if (a.kind === 'quiz') row.append(el('img', { class: 'qth', src: a.img }));
    row.addEventListener('click', () => { closeMenus(); openArchived(a); });
    return row;
  });
  const me = pets.get(myUid);
  const pop = el('div', { class: 'pop hit inbox', 'data-kind': 'menu' },
    el('div', { class: 'ih', text: `🗂️ 보관함 ${list.length}/${ARCHIVE_MAX}` }),
    el('div', { class: 'isub', text: '받은 쪽지·확성기·끝난 그림 문제가 모여요. 20개가 넘으면 오래된 것부터 지워져요.' }),
    list.length ? el('div', { class: 'ilist' }, ...rows) : el('div', { class: 'ip', text: '아직 받은 게 없어요.' }));
  placePop(pop, me ? me.x : W / 2, me ? me.headTop() - 56 : GROUND - 100);
}
function openArchived(a) {
  if (a.kind === 'quiz') { openArchivedQuiz(a); return; }
  play('note_open', 0.7);
  const c = charById(a.char);
  const t = new Date(a.ts).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const del = el('button', {}, '🗑️ 지우기');
  const close = el('button', { class: 'primary' }, '닫기');
  const card = centerCard([
    el('div', { class: 'hd' }, el('img', { src: `assets/${c.face}` }), el('b', { text: `${a.kind === 'mega' ? '📢 ' : ''}${a.name}의 ${a.kind === 'mega' ? '확성기' : '쪽지'}` }), el('span', { class: 't', text: `🗂️ 보관함 · ${t}` })),
    a.re ? el('div', { class: 're', text: `↩ ${a.re}` }) : null,
    el('div', { class: 'txt', text: a.text }),
    el('div', { class: 'ft' }, del, close)].filter(Boolean));
  card.classList.remove('boom');
  close.onclick = () => { card.remove(); openPops = openPops.filter((p) => p !== card); };
  del.onclick = () => { config.archive = (config.archive || []).filter((x) => x.id !== a.id); window.api.setConfig({ archive: config.archive }); close.onclick(); toast('보관함에서 지웠어요'); };
}

function noteArrived(id, data, fresh) {
  if (notes.has(id)) return;
  archiveAdd(id, data);
  if (data.mega) { megaArrived(id, data); return; }
  const n = { id, data, el: null, lx: 0, opened: false, arrived: false };
  notes.set(id, n);
  const land = () => { if (!notes.has(id)) return; n.arrived = true; refreshDock(); play('note_arrive', 0.8); bumpDock('note'); };
  if (fresh) {
    play('plane_fly', 0.7);
    const fromLeft = Math.random() < 0.5;
    const d = dockPos('note');
    flyPlane({ x: fromLeft ? -60 : W + 60, y: GROUND - 380 - Math.random() * 150 }, { x: d.x, y: d.y + 30 }, 1700, land);
  } else land();
  const me = pets.get(myUid);
  if (me && !me.busy && fresh) setTimeout(() => me.say(`${data.name || '친구'}에게서 쪽지가 왔어요!`, 2500), 1700);
}
function openNote(n) {
  const { data } = n;
  if (n.el) { n.el.remove(); n.el = null; }
  n.opened = true; refreshDock();
  play('note_open', 0.9);
  const me = pets.get(myUid);
  if (me && !me.hidden) { me.playOnce('read', 2600); voice(me.charId, 'happy', 0.6); }
  const c = charById(data.char);
  const time = data.ts ? new Date(data.ts - 0).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const replyBtn = el('button', {}, '↩️ 답장');
  const closeBtn = el('button', { class: 'primary' }, '닫기');
  const ft = el('div', { class: 'ft' }, replyBtn, closeBtn);
  const card = centerCard([
    el('div', { class: 'hd' }, el('img', { src: `assets/${c.face}` }), `${data.name || '친구'}의 쪽지`, el('span', { class: 't', text: time })),
    data.re ? el('div', { class: 're', text: `↩ 내 쪽지: ${data.re}` }) : null,
    el('div', { class: 'txt', text: data.text || '' }),
    ft,
  ]);
  card.dataset.kind = 'note';
  replyBtn.onclick = () => {
    replyBtn.remove();
    const ta = el('textarea', { maxlength: LIMITS.NOTE_MAX, placeholder: `${data.name || '친구'}에게 답장 (200자)` });
    const send = el('button', { class: 'primary' }, '✈️ 답장 날리기');
    const box = el('div', {}, ta, el('div', { class: 'ft' }, el('button', { onclick: () => { box.remove(); ft.prepend(replyBtn); recenter(card); } }, '취소'), send));
    card.insertBefore(box, ft);
    recenter(card);
    window.api.focusPet(); setTimeout(() => ta.focus(), 50);
    send.onclick = async () => {
      const text = ta.value.trim().slice(0, LIMITS.NOTE_MAX);
      if (!text) { ta.focus(); return; }
      send.disabled = true;
      if (await sendNote(data.from, text, data.text)) {
        flyPaperFrom(card, data.from);
        box.remove();
        ft.prepend(el('span', { class: 'sent', text: '답장을 보냈어요 ✓' }));
        recenter(card);
        closeAfterReply(card, n);
      } else send.disabled = false;
    };
  };
  closeBtn.onclick = () => crumple(card, n);
}
// 닫으면 쪽지가 구겨지며 사라져요
// 답장을 보낸 쪽지·확성기는 살짝 사라지며 닫혀요 (구겨지지 않아요)
function closeAfterReply(card, n, delay = 900) {
  setTimeout(() => {
    card.classList.add('fadeaway');
    setTimeout(() => { card.remove(); openPops = openPops.filter((p) => p !== card); }, 450);
    if (n) { notes.delete(n.id); remove(R(room, 'notes', myUid, n.id)).catch(() => {}); refreshDock(); }
  }, delay);
}
function crumple(card, n) {
  const r = card.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  card.remove();
  openPops = openPops.filter((p) => p !== card);
  play('note_crumple', 0.9);
  const img = el('img', { class: 'crumple', src: 'assets/props/note_crumple_01.png', style: { left: cx + 'px', top: cy + 'px' } });
  stage.append(img);
  const frames = [1, 2, 3, 4]; let i = 0;
  const scales = [1.35, 1.0, 0.7, 0.45];
  const tick = () => {
    if (i < frames.length) {
      img.src = `assets/props/note_crumple_0${frames[i]}.png`;
      img.style.transform = `scale(${scales[i]}) rotate(${i * 25}deg)`;
      i++; setTimeout(tick, 130);
    } else {
      // 공이 된 쪽지가 통 떨어지고 사라져요
      const t0 = performance.now(), y0 = cy, x0 = cx, vx = (Math.random() < 0.5 ? -1 : 1) * 120;
      const fall = (now) => {
        const t = (now - t0) / 1000;
        const y = Math.min(GROUND - 30, y0 - 260 * t + 0.5 * 1800 * t * t);
        img.style.left = (x0 + vx * t) + 'px'; img.style.top = y + 'px';
        img.style.transform = `scale(.45) rotate(${100 + t * 500}deg)`;
        if (t > 0.55) img.style.opacity = String(Math.max(0, 1 - (t - 0.55) * 3));
        if (t < 0.9) requestAnimationFrame(fall); else img.remove();
      };
      requestAnimationFrame(fall);
    }
  };
  tick();
  notes.delete(n.id);
  remove(R(room, 'notes', myUid, n.id)).catch(() => {});
  refreshDock();
}
function releaseDndQueue() {
  let i = 0;
  while (dndQueue.length) {
    const { id, data } = dndQueue.shift();
    setTimeout(() => noteArrived(id, data, true), (i++) * 1300);
  }
}

// ---------------------------------------------------------------- 🎨 그림 맞추기 (캐치마인드)
// 한 번에 1문제, 5분. 처음 맞힌 1명. 끝난 문제는 모두의 🗂️ 보관함에 들어가요(꺼져 있던 친구는 켤 때).
//   rooms/{room}/quiz/current            지금 문제 1개 (runTransaction으로만 바꿔요)
//   rooms/{room}/quiz/guesses/{qid}/{키}  적은 답
//   rooms/{room}/quiz/hints/{qid}/{uid}   내가 본 힌트 수 0~2
//   rooms/{room}/quizbox/{uid}/{qid}      끝난 문제 보관용 사본 (받으면 이 PC 보관함으로 옮기고 지워요)
const QUIZ_MS = 5 * 60 * 1000, GUESS_GAP = 1000, QUIZ_CLOSE_AFTER = 5000, QUIZ_POP_MS = 20000;
const Q_ANSWER_MAX = 12, Q_HINT_MAX = 30, Q_GUESS_MAX = 20;
const serverNow = () => Date.now() + serverOffset;
// 받침에 맞춰 '이/가' 붙이기 (한글이 아니면 '이(가)')
const iga = (name) => { const c = String(name).charCodeAt(String(name).length - 1) - 0xAC00; return name + (c >= 0 && c < 11172 ? (c % 28 ? '이' : '가') : '이(가)'); };
const qnorm = (s) => String(s || '').normalize('NFC').replace(/\s+/g, '').toLowerCase();
let quiz = null;                 // quiz/current 값
let quizGuesses = [];            // 지금 문제의 답 목록 [{id, uid, name, char, text, ok, ts}]
let quizGuessOff = null, quizGuessFor = '';
let quizHintsUsed = 0, quizHintOff = null;
let quizView = null;             // 열려 있는 그림 맞추기 종이 { wrap, qid, mode, refresh, end }
let quizPopCard = null, quizPopTimer = 0, quizDock = null;
const quizPopped = new Set();    // 팝업을 이미 띄운 문제
const quizResultSeen = new Set(); // 결과를 화면에서 직접 본 문제 (보관함 '새 문제' 표시 안 함)
let lastGuess = 0, quizEnding = '';
const quizOpen = (q = quiz) => !!q && q.status === 'open' && serverNow() < q.endsAt;
const leftText = (q) => { const s = Math.max(0, Math.ceil((q.endsAt - serverNow()) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function closeQuizView() {
  if (!quizView) return;
  const v = quizView; quizView = null;
  clearInterval(v.timer); v.wrap.remove(); openPops = openPops.filter((p) => p !== v.wrap);
}
function quizSheet(body, mid, bar) {
  const { wrap, sheet } = megaSheet(body, bar, mid);
  wrap.classList.add('quiz'); wrap.dataset.kind = 'quiz';
  recenter(wrap);
  return { wrap, sheet };
}
function endedLine(q) {
  if (q.ended === 'win' && q.winner) return `🎉 ${q.winner.uid === myUid ? '내가' : iga(q.winner.name || '친구')} 맞혔어요!`;
  if (q.ended === 'stop') return '🛑 문제 낸 친구가 끝냈어요';
  return '⏰ 시간이 끝났어요';
}
function guessChips(list, showAll) {
  const box = el('div', { class: 'qlog' });
  const shown = showAll ? list : list.filter((g) => !g.ok);
  for (const g of shown.slice(-30)) box.append(el('span', { class: g.ok ? 'ok' : '', text: `${g.name || '친구'} ${g.ok ? '⭕' : '✕'} ${g.text}` }));
  if (!shown.length) box.append(el('em', { text: showAll ? '아무도 답을 적지 않았어요' : '아직 적은 답이 없어요' }));
  return box;
}

// ✏️ 문제 내기
function openQuizCompose() {
  closeMenus();
  if (quizView) { recenter(quizView.wrap); return; }          // 그리는 중이면 닫지 않고 그대로 둬요
  if (quizOpen()) { quiz.from === myUid ? openQuizMine() : openQuizGuess(); return; }
  const others = Object.keys(members).filter((u) => u !== myUid);
  if (!others.length) { toast('아직 방에 친구가 없어요.'); return; }
  play('window_open', 0.4);
  const cv = el('canvas', { class: 'qcanvas', width: 360, height: 220 });
  const g = cv.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, 360, 220);
  g.lineCap = 'round'; g.lineJoin = 'round';
  let color = '#222222', bold = false, eraser = false, drawn = false, last = null;
  const COLORS = ['#222222', '#dd3333', '#2a7de1', '#2e9e4f', '#f0a020'];
  const dots = COLORS.map((c, i) => el('i', { class: i ? '' : 'on', style: { background: c }, title: '색 바꾸기' }));
  const boldB = el('b', { text: '굵게' }), eraseB = el('b', { text: '지우개' }), clearB = el('b', { text: '다 지우기' });
  const tools = el('div', { class: 'qtools' }, ...dots, boldB, eraseB, clearB);
  dots.forEach((d, i) => d.addEventListener('click', () => { color = COLORS[i]; eraser = false; eraseB.classList.remove('on'); dots.forEach((x) => x.classList.toggle('on', x === d)); }));
  boldB.addEventListener('click', () => { bold = !bold; boldB.classList.toggle('on', bold); });
  eraseB.addEventListener('click', () => { eraser = !eraser; eraseB.classList.toggle('on', eraser); });
  clearB.addEventListener('click', () => { g.fillStyle = '#fff'; g.fillRect(0, 0, 360, 220); drawn = false; });
  const pos = (e) => { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left) * 360 / r.width, y: (e.clientY - r.top) * 220 / r.height }; };
  const seg = (a, b) => {   // 새 한 조각만 그려요
    g.strokeStyle = eraser ? '#fff' : color; g.lineWidth = eraser ? 20 : bold ? 10 : 4;
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x + 0.01, b.y); g.stroke();
  };
  cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); last = pos(e); seg(last, last); if (!eraser) drawn = true; });
  cv.addEventListener('pointermove', (e) => { if (!last) return; const p = pos(e); seg(last, p); last = p; });
  const up = () => { last = null; };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);

  const ans = el('input', { maxlength: Q_ANSWER_MAX, placeholder: `정답 (${Q_ANSWER_MAX}자까지)` });
  const h1 = el('input', { maxlength: Q_HINT_MAX, placeholder: '힌트 1 (없어도 돼요)' });
  const h2 = el('input', { maxlength: Q_HINT_MAX, placeholder: '힌트 2 (없어도 돼요)' });
  const mid = el('div', { class: 'qbox hit' }, el('div', { class: 'qin' }, ans), el('div', { class: 'qin' }, h1, h2));
  const cancel = el('button', {}, '취소');
  const send = el('button', { class: 'primary' }, '문제 내기');
  const lbl = el('span', { class: 'mlbl', text: '🎨 그림 문제 · 5분' });
  const { wrap } = quizSheet([cv, tools], mid, [lbl, cancel, send]);
  quizView = { wrap, qid: '', mode: 'compose', timer: 0 };
  cancel.onclick = () => { play('window_close', 0.4); closeQuizView(); };
  send.onclick = async () => {
    const answer = ans.value.trim().slice(0, Q_ANSWER_MAX);
    if (!drawn) { toast('먼저 그림을 그려 주세요 🎨'); return; }
    if (!answer) { ans.focus(); toast('정답을 적어 주세요'); return; }
    send.disabled = true; lbl.textContent = '보내는 중…';
    const ok = await postQuiz(cv.toDataURL('image/jpeg', 0.7), answer, h1.value.trim().slice(0, Q_HINT_MAX), h2.value.trim().slice(0, Q_HINT_MAX));
    if (!ok) { send.disabled = false; lbl.textContent = '🎨 그림 문제 · 5분'; return; }
    lbl.textContent = '문제를 냈어요 ✓'; lbl.classList.add('sent'); cancel.remove(); send.remove();
    const me = pets.get(myUid);
    if (me && !me.hidden) { me.playOnce('send', 1300); me.say('🎨 그림 문제를 냈어요!', 2600); }
    setTimeout(() => { if (quizView && quizView.wrap === wrap) { wrap.classList.add('fadeaway'); setTimeout(closeQuizView, 400); } }, 1200);
  };
  window.api.focusPet(); setTimeout(() => ans.focus(), 60);
}
async function postQuiz(img, answer, hint1, hint2) {
  if (quiz && quiz.status === 'open' && !quizOpen()) await finishQuiz(quiz, 'time');   // 시간 지난 문제는 먼저 정리
  const prev = quiz && quiz.id;
  const me = members[myUid] || {};
  const id = push(R(room, 'quiz', 'guesses')).key;
  const startedAt = serverNow();
  try {
    const r = await runTransaction(R(room, 'quiz', 'current'), (cur) => {
      if (cur && cur.status === 'open' && cur.endsAt > serverNow()) return;   // 진행 중인 문제가 있으면 못 내요
      return { id, from: myUid, name: me.name || '', char: me.char || '', img, answer, hint1, hint2, startedAt, endsAt: startedAt + QUIZ_MS, status: 'open' };
    });
    if (!r.committed) { toast('다른 친구의 문제가 진행 중이에요. 끝나면 내 주세요!'); return false; }
  } catch (e) { logError('quiz post', e); toast(friendlyError(e)); return false; }
  if (prev && prev !== id) { remove(R(room, 'quiz', 'guesses', prev)).catch(() => {}); remove(R(room, 'quiz', 'hints', prev)).catch(() => {}); }
  play('note_arrive', 0.7);
  return true;
}
// 문제 끝내기: 맞힘(win) · 문제 낸 사람이 끝냄(stop) · 시간 끝(time). 먼저 바꾼 한 명만 보관함 사본을 써요.
async function finishQuiz(q, how) {
  const key = q.id + how;
  if (quizEnding === key) return false;
  quizEnding = key;
  const me = members[myUid] || {};
  let done = null;
  try {
    const r = await runTransaction(R(room, 'quiz', 'current'), (cur) => {
      if (!cur || cur.id !== q.id || cur.status !== 'open') return;
      if (how === 'time' && cur.endsAt > serverNow()) return;
      const out = { ...cur, status: 'done', ended: how, endedAt: serverNow() };
      if (how === 'win') out.winner = { uid: myUid, name: me.name || '', char: me.char || '' };
      if (how === 'stop') out.endedBy = myUid;
      return out;
    });
    if (r.committed) done = r.snapshot.val();
  } catch (e) { logError('quiz finish', e); }
  quizEnding = '';
  if (!done) return false;
  // 모두의 보관함으로 (꺼져 있는 친구는 켤 때 받아요)
  let list = [];
  try { const s = await get(R(room, 'quiz', 'guesses', q.id)); list = Object.values(s.val() || {}).sort((a, b) => a.ts - b.ts); } catch { /* */ }
  const copy = {
    id: done.id, from: done.from, name: done.name || '', char: done.char || '', img: done.img, answer: done.answer,
    hint1: done.hint1 || '', hint2: done.hint2 || '', ended: done.ended, endedAt: done.endedAt,
    winner: done.winner ? { name: done.winner.name || '', char: done.winner.char || '' } : null,
    guesses: list.slice(-30).map((g) => ({ name: String(g.name || '').slice(0, 12), text: String(g.text || '').slice(0, Q_GUESS_MAX), ok: !!g.ok })),
  };
  await Promise.all(Object.keys(members).map((u) => set(R(room, 'quizbox', u, done.id), copy).catch((e) => console.warn('quizbox', u, e))));
  return true;
}

// 🎨 친구 문제 맞히기
function openQuizGuess() {
  closeMenus(); closeQuizPop();
  if (!quiz) return;
  if (quizView && quizView.qid === quiz.id) { recenter(quizView.wrap); return; }
  closeQuizView();
  const q = quiz;
  play('note_open', 0.7);
  const c = charById(q.char);
  const time = el('div', { class: 'qtime' });
  const img = el('img', { class: 'qimg', src: q.img, draggable: 'false' });
  const hintBox = el('div', { class: 'qhints' });
  let log = el('div');
  const result = el('div', { class: 'qresult', hidden: true });
  const input = el('input', { maxlength: Q_GUESS_MAX, placeholder: `답 적기 (${Q_GUESS_MAX}자까지) · Enter` });
  const mid = el('div', { class: 'qbox hit' }, el('div', { class: 'qin' }, input));
  const hintBtn = el('button', {});
  const closeB = el('button', {}, '닫기');
  const sendB = el('button', { class: 'primary' }, '답 보내기');
  const lbl = el('span', { class: 'mlbl' }, el('img', { src: `assets/${c.face}` }), `${q.name || '친구'}의 문제`);
  const { wrap, sheet } = quizSheet([time, img, hintBox, log, result], mid, [lbl, hintBtn, closeB, sendB]);
  const hints = [q.hint1, q.hint2].filter(Boolean);
  const view = { wrap, qid: q.id, mode: 'guess', timer: 0 };
  view.refresh = () => {
    if (view.ended) return;
    time.textContent = `⏱ ${leftText(q)} 남음`;
    hintBox.replaceChildren(...hints.slice(0, quizHintsUsed).map((h, i) => el('div', { class: 'qhint', text: `💡 힌트 ${i + 1}: ${h}` })));
    const used = Math.min(quizHintsUsed, hints.length);
    hintBtn.textContent = hints.length ? `💡 힌트 ${used}/${hints.length}` : '힌트 없음';
    hintBtn.disabled = used >= hints.length;
    const nl = guessChips(quizGuesses.filter((x) => x.uid !== myUid || !x.ok), false); log.replaceWith(nl); log = nl;
  };
  view.end = (fin) => {
    if (view.ended) return; view.ended = true;
    quizResultSeen.add(q.id);
    clearInterval(view.timer);
    time.textContent = endedLine(fin);
    result.hidden = false;
    result.replaceChildren(el('b', { text: `정답: ${fin.answer}` }));
    const nl = guessChips(quizGuesses, true); log.replaceWith(nl); log = nl;
    mid.remove(); hintBtn.remove(); sendB.remove();
    if (fin.winner && fin.winner.uid === myUid) { const me = pets.get(myUid); if (me && !me.hidden) { me.say('🎉 맞혔다!', 2600); voice(me.charId, 'happy', 0.7); } }
    recenter(wrap);
    setTimeout(() => { if (quizView === view) { wrap.classList.add('fadeaway'); setTimeout(() => { if (quizView === view) closeQuizView(); }, 400); } }, QUIZ_CLOSE_AFTER);
  };
  quizView = view;
  view.refresh();
  view.timer = setInterval(() => { if (!view.ended) time.textContent = `⏱ ${leftText(q)} 남음`; }, 1000);
  closeB.onclick = () => { play('window_close', 0.4); closeQuizView(); refreshQuizDock(); };
  hintBtn.onclick = async () => {
    if (quizHintsUsed >= hints.length) return;
    const n = quizHintsUsed + 1; quizHintsUsed = n; view.refresh(); recenter(wrap);
    set(R(room, 'quiz', 'hints', q.id, myUid), n).catch((e) => console.warn(e));
  };
  const submit = async () => {
    const text = input.value.trim().slice(0, Q_GUESS_MAX);
    if (!text || view.ended) { input.focus(); return; }
    if (!quizOpen() || quiz.id !== q.id) return;
    if (Date.now() - lastGuess < GUESS_GAP) { toast('천천히 적어 주세요'); return; }
    lastGuess = Date.now();
    const ok = qnorm(text) === qnorm(q.answer);
    const me = members[myUid] || {};
    input.value = '';
    try { await push(R(room, 'quiz', 'guesses', q.id), { uid: myUid, name: me.name || '', char: me.char || '', text, ok, ts: serverTimestamp() }); }
    catch (e) { toast(friendlyError(e)); return; }
    if (ok) { if (!(await finishQuiz(q, 'win'))) toast('아깝다! 조금 늦었어요'); }
    else { play('window_close', 0.3); sheet.classList.remove('shake'); void sheet.offsetWidth; sheet.classList.add('shake'); input.focus(); }
  };
  sendB.onclick = submit;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); } });
  refreshQuizDock();
  window.api.focusPet(); setTimeout(() => input.focus(), 60);
}

// 내가 낸 문제: 진행 중엔 친구들이 적은 답을 보고 [끝내기], 끝나면 결과를 내가 닫을 때까지 보여줘요
function openQuizMine(fin = null) {
  closeMenus();
  const q = fin || quiz; if (!q) return;
  if (quizView && quizView.qid === q.id && quizView.mode === 'mine') { if (fin) quizView.end(fin); recenter(quizView.wrap); return; }
  closeQuizView();
  play('note_open', 0.6);
  const time = el('div', { class: 'qtime' });
  const img = el('img', { class: 'qimg', src: q.img, draggable: 'false' });
  const ansLine = el('div', { class: 'qresult' }, el('b', { text: `정답: ${q.answer}` }));
  let log = el('div');
  const stopB = el('button', {}, '🛑 끝내기');
  const closeB = el('button', { class: 'primary' }, '닫기');
  const lbl = el('span', { class: 'mlbl', text: '🎨 내가 낸 문제' });
  const { wrap } = quizSheet([time, img, ansLine, log], null, [lbl, stopB, closeB]);
  const view = { wrap, qid: q.id, mode: 'mine', timer: 0 };
  view.refresh = () => {
    if (view.ended) return;
    time.textContent = `⏱ ${leftText(q)} 남음`;
    const nl = guessChips(quizGuesses, true); log.replaceWith(nl); log = nl;
  };
  view.end = (f) => {
    view.ended = true; clearInterval(view.timer); quizResultSeen.add(q.id);
    time.textContent = endedLine(f);
    const nl = guessChips(quizGuesses, true); log.replaceWith(nl); log = nl;
    stopB.remove(); lbl.textContent = '🎨 내 문제 결과'; recenter(wrap);
  };
  quizView = view;
  if (q.status === 'open') { view.refresh(); view.timer = setInterval(() => { if (!view.ended) time.textContent = `⏱ ${leftText(q)} 남음`; }, 1000); }
  else view.end(q);
  closeB.onclick = () => { play('window_close', 0.4); closeQuizView(); };
  stopB.onclick = async () => { stopB.disabled = true; if (!(await finishQuiz(q, 'stop'))) stopB.disabled = false; };
}

// 친구가 문제를 내면: 화면 가운데 팝업 [나중에] [풀기] → 20초 뒤 🎨 아이콘으로
function closeQuizPop() { clearTimeout(quizPopTimer); if (quizPopCard) { quizPopCard.remove(); openPops = openPops.filter((p) => p !== quizPopCard); quizPopCard = null; } }
function showQuizPop(q) {
  closeQuizPop();
  const c = charById(q.char);
  const later = el('button', {}, '나중에');
  const go = el('button', { class: 'primary' }, '🎨 풀기');
  const card = centerCard([
    el('div', { class: 'hd' }, el('img', { src: `assets/${c.face}` }), `${iga(q.name || '친구')} 그림 문제를 냈어요!`, el('span', { class: 't', text: '5분 안에 맞혀요' })),
    el('img', { class: 'qthumb', src: q.img, draggable: 'false' }),
    el('div', { class: 'ft' }, later, go)]);
  card.classList.add('qpop');
  quizPopCard = card;
  play('note_arrive', 0.9);
  later.onclick = () => { closeQuizPop(); refreshQuizDock(); };
  go.onclick = () => openQuizGuess();
  quizPopTimer = setTimeout(() => { closeQuizPop(); refreshQuizDock(); }, QUIZ_POP_MS);
}
function refreshQuizDock() {
  const show = quizOpen() && quiz.from !== myUid && !quizPopCard && !(quizView && quizView.qid === quiz.id) && !yielded;
  if (!show) { if (quizDock) { quizDock.remove(); quizDock = null; } return; }
  if (!quizDock) {
    quizDock = el('div', { class: 'dockbtn hit quiz' }, el('div', { class: 'mg', text: '🎨' }), el('img', { class: 'face', draggable: 'false' }), el('div', { class: 'cnt' }), el('div', { class: 'lb', text: '그림 문제' }));
    quizDock.addEventListener('click', () => openQuizGuess());
    stage.append(quizDock);
  }
  const d = dockPos('quiz');
  quizDock.style.left = d.x + 'px'; quizDock.style.top = d.y + 'px';
  quizDock.querySelector('.face').src = `assets/${charById(quiz.char).face}`;
  quizDock.querySelector('.cnt').textContent = leftText(quiz);
  quizDock.title = `${quiz.name || '친구'}의 그림 문제 (남은 시간 ${leftText(quiz)})`;
}
function quizChanged(q) {
  const prev = quiz; quiz = q;
  // 지금 문제의 답 목록·내 힌트 수 지켜보기
  if (q && q.id !== quizGuessFor) {
    if (quizGuessOff) quizGuessOff(); if (quizHintOff) quizHintOff();
    quizGuessFor = q.id; quizGuesses = []; quizHintsUsed = 0;
    quizGuessOff = onValue(R(room, 'quiz', 'guesses', q.id), (s) => {
      const v = s.val(); if (!v) return;       // 다음 문제에서 지워지면 마지막 목록을 그대로 둬요
      quizGuesses = Object.entries(v).map(([id, g]) => ({ id, ...g })).sort((a, b) => (a.ts || 0) - (b.ts || 0));
      if (quizView && quizView.qid === quizGuessFor && quizView.refresh) quizView.refresh();
    });
    quizHintOff = onValue(R(room, 'quiz', 'hints', q.id, myUid), (s) => { quizHintsUsed = Math.max(quizHintsUsed, Number(s.val()) || 0); if (quizView && quizView.mode === 'guess' && quizView.refresh) quizView.refresh(); });
  }
  if (!q) { refreshQuizDock(); return; }
  if (q.status === 'open') {
    if (q.from !== myUid && quizOpen(q) && !quizPopped.has(q.id)) {
      quizPopped.add(q.id);
      if (!config.dnd && !(quizView && quizView.mode === 'compose')) showQuizPop(q);
    }
  } else if (q.status === 'done') {
    if (quizPopCard) closeQuizPop();
    const fresh = serverNow() - (q.endedAt || 0) < 60000;
    if (quizView && quizView.qid === q.id && quizView.end) quizView.end(q);
    else if (q.from === myUid && fresh && prev && prev.id === q.id && prev.status === 'open') openQuizMine(q);   // 내 문제가 끝나면 결과를 열어요
  }
  refreshQuizDock();
}
// 1초마다: 시간이 지난 문제는 누구든 먼저 본 사람이 끝내요
function quizTick() {
  if (yielded || !quiz) return;
  if (quiz.status === 'open' && serverNow() >= quiz.endsAt) finishQuiz(quiz, 'time');
  if (quizDock) refreshQuizDock();
}
function startQuiz() {
  stoppers.push(onValue(R(room, 'quiz', 'current'), (s) => quizChanged(s.val()), (e) => console.warn('quiz', e)));
  stoppers.push(onChildAdded(R(room, 'quizbox', myUid), (snap) => {
    const v = snap.val(); remove(snap.ref).catch(() => {});
    if (v) archiveQuiz(snap.key, v);
  }, (e) => console.warn('quizbox', e)));
}
// 끝난 그림 문제 → 이 PC 보관함. 결과를 화면에서 못 본 문제는 '새 문제'로 표시(보관함 숫자 배지)
function archiveQuiz(id, v) {
  const list = Array.isArray(config.archive) ? config.archive.slice() : [];
  if (list.some((a) => a.id === 'quiz_' + id)) return;
  const fresh = !quizResultSeen.has(id);
  list.unshift({
    id: 'quiz_' + id, kind: 'quiz', name: v.name || '친구', char: v.char || '', img: v.img, answer: v.answer || '',
    hint1: v.hint1 || '', hint2: v.hint2 || '', ended: v.ended || 'time', winner: v.winner || null, mine: v.from === myUid,
    guesses: Array.isArray(v.guesses) ? v.guesses : Object.values(v.guesses || {}), text: '', ts: Number(v.endedAt) || Date.now(), isNew: fresh,
  });
  list.sort((a, b) => b.ts - a.ts);
  config.archive = list.slice(0, ARCHIVE_MAX);
  window.api.setConfig({ archive: config.archive });
  refreshBoxDock();
  if (fresh) bumpBox();
}
const newInBox = () => (Array.isArray(config.archive) ? config.archive : []).filter((a) => a.isNew).length;
let boxDock = null;
function refreshBoxDock() {
  const n = yielded ? 0 : newInBox();
  if (!n) { if (boxDock) { boxDock.remove(); boxDock = null; } return; }
  if (!boxDock) {
    boxDock = el('div', { class: 'dockbtn hit box' }, el('div', { class: 'mg', text: '🗂️' }), el('div', { class: 'cnt' }), el('div', { class: 'lb', text: '보관함' }));
    boxDock.addEventListener('click', () => openArchive());
    stage.append(boxDock);
  }
  const d = dockPos('box');
  boxDock.style.left = d.x + 'px'; boxDock.style.top = d.y + 'px';
  boxDock.querySelector('.cnt').textContent = String(n);
  boxDock.title = `보관함에 새 그림 문제 ${n}개`;
}
function bumpBox() { if (!boxDock) return; boxDock.classList.remove('bump'); void boxDock.offsetWidth; boxDock.classList.add('bump'); }
function openArchivedQuiz(a) {
  play('note_open', 0.7);
  if (a.isNew) {
    config.archive = (config.archive || []).map((x) => (x.id === a.id ? { ...x, isNew: false } : x));
    window.api.setConfig({ archive: config.archive }); refreshBoxDock();
  }
  const c = charById(a.char);
  const t = new Date(a.ts).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const how = a.ended === 'win' && a.winner ? `🎉 ${iga(a.winner.name || '친구')} 맞혔어요` : a.ended === 'stop' ? '🛑 중간에 끝냈어요' : '⏰ 아무도 못 맞혔어요';
  const hints = [a.hint1, a.hint2].filter(Boolean).map((h, i) => el('div', { class: 'qhint', text: `💡 힌트 ${i + 1}: ${h}` }));
  const del = el('button', {}, '🗑️ 지우기');
  const close = el('button', { class: 'primary' }, '닫기');
  const lbl = el('span', { class: 'mlbl' }, el('img', { src: `assets/${c.face}` }), `🗂️ ${a.mine ? '내가 낸' : `${a.name}의`} 문제 · ${t}`);
  const { wrap } = quizSheet([el('div', { class: 'qtime', text: how }), el('img', { class: 'qimg', src: a.img, draggable: 'false' }),
    el('div', { class: 'qresult' }, el('b', { text: `정답: ${a.answer}` })), ...hints, guessChips(a.guesses || [], true)], null, [lbl, del, close]);
  wrap.classList.remove('boom');
  close.onclick = () => { wrap.remove(); openPops = openPops.filter((p) => p !== wrap); };
  del.onclick = () => { config.archive = (config.archive || []).filter((x) => x.id !== a.id); window.api.setConfig({ archive: config.archive }); close.onclick(); refreshBoxDock(); toast('보관함에서 지웠어요'); };
}

// ---------------------------------------------------------------- 포춘쿠키
// 오늘의 문구 정하기 (하루 1번, 같은 날 다른 친구와 겹치지 않게, 50개 다 쓰면 섞어서 다시)
async function drawFortune() {
  const today = dayKey();
  const mine = (await get(R(room, 'fortune', myUid))).val();
  if (mine && mine.day === today && Number.isInteger(mine.idx)) return { idx: mine.idx, already: true };
  const all = (await get(R(room, 'fortune'))).val() || {};
  const takenToday = new Set(Object.entries(all).filter(([u, v]) => u !== myUid && v?.day === today).map(([, v]) => v.idx));
  let deck = Array.isArray(mine?.deck) && mine.deck.length === FORTUNES.length ? mine.deck.map(Number) : shuffled(FORTUNES.length);
  let pos = Number.isInteger(mine?.pos) ? mine.pos : 0;
  let idx = null;
  for (let tries = 0; tries < FORTUNES.length * 2 && idx == null; tries++) {
    if (pos >= deck.length) { deck = shuffled(FORTUNES.length); pos = 0; }
    const cand = deck[pos++];
    if (!takenToday.has(cand) || tries >= FORTUNES.length) idx = cand;
  }
  await set(R(room, 'fortune', myUid), { day: today, idx, deck, pos, ts: Date.now() });
  return { idx, already: false };
}
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'network-timeout' })), ms))]);
}
let fortuneBusy = false;
async function openFortune() {
  if (fortuneBusy) return;
  fortuneBusy = true;
  const pet = pets.get(myUid);
  const x = Math.max(80, Math.min(W - 80, (pet && !pet.hidden ? pet.x : W / 2) + 110));
  let result;
  try { result = await withTimeout(drawFortune(), 12000); }
  catch (e) { logError('fortune', e); fortuneBusy = false; toast(`포춘쿠키를 못 가져왔어요. ${friendlyError(e)}`, null, 7000); return; }
  const face = `assets/props/fortune_cookie_${(result.idx % 6) + 1}.png`;   // 문구마다 표정이 정해져 있어요
  const text = FORTUNES[result.idx] || '…';
  if (result.already) { fortuneBusy = false; showFortunePaper(x, text, true, face); return; }
  // 쿠키가 톡 떨어지고 → 누르면 꾹 눌렸다가 종이가 쏙 나와요
  const ck = el('div', { class: 'cookie hit', style: { left: x + 'px', top: '-140px' } }, el('img', { src: face, draggable: 'false' }));
  stage.append(ck);
  play('cookie_drop', 0.8);
  const t0 = performance.now(), yEnd = GROUND - 125;
  const drop = (now) => {
    const t = Math.min(1, (now - t0) / 650);
    ck.style.top = (-140 + (yEnd + 140) * t * t) + 'px';
    if (t < 1) requestAnimationFrame(drop);
    else { ck.classList.add('wobble'); if (pet && !pet.hidden) pet.say('쿠키를 눌러서 깨 보세요!', 3000); }
  };
  requestAnimationFrame(drop);
  ck.addEventListener('mousedown', (e) => e.stopPropagation());
  ck.addEventListener('click', () => {
    if (ck.dataset.broken) return; ck.dataset.broken = '1';
    ck.classList.remove('wobble'); ck.classList.add('crack');
    if (pet) { clearTimeout(pet.sayT); pet.sayText = ''; pet.setBubble(pet.moodText); }
    play('cookie_break', 0.9);
    // 종이 조각이 쿠키에서 뽑혀 나와요
    setTimeout(() => {
      const slip = el('div', { class: 'slip', style: { left: x + 'px', top: (yEnd + 40) + 'px' } });
      stage.append(slip);
      ck.classList.add('gone');
      setTimeout(() => { slip.remove(); ck.remove(); fortuneBusy = false; showFortunePaper(x, text, false, face); if (pet && !pet.hidden) voice(pet.charId, 'happy', 0.7); }, 420);
    }, 560);
  });
  // 30초 안에 안 누르면 쿠키는 사라져요 (다시 누르면 같은 문구)
  setTimeout(() => { if (ck.isConnected && !ck.dataset.broken) { ck.remove(); fortuneBusy = false; } }, 30000);
}
function showFortunePaper(x, text, already, face) {
  const close = el('button', { class: 'x', title: '닫기', onclick: () => { play('window_close', 0.4); f.remove(); } }, '✕');
  const f = el('div', { class: 'fortune hit' },
    face ? el('img', { class: 'face', src: face, draggable: 'false' }) : null,
    el('div', { class: 'lbl', text: already ? '오늘의 포춘쿠키 · 이미 열었어요' : '오늘의 포춘쿠키' }),
    el('div', { class: 'ftxt', text }),
    el('div', { class: 'day', text: new Date().toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' }) }),
    close);
  stage.append(f);
  const w = f.offsetWidth, h = f.offsetHeight;
  f.style.left = Math.max(60, Math.min(W - w - 16, x - w / 2)) + 'px';
  f.style.top = Math.max(60, GROUND - h - 150) + 'px';
  openPops.push(f);
}
function shuffled(n) {
  const a = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// ---------------------------------------------------------------- 화면 갱신
function syncPets() {
  const hideAll = !!config.hide?.all;
  const want = new Set();
  for (const uid of Object.keys(members)) {
    const m = members[uid];
    if (!m?.char) continue;
    const isMe = uid === myUid;
    const visible = isMe ? !yielded : !!online[uid];
    if (!visible) continue;
    want.add(uid);
    let p = pets.get(uid);
    if (!p) { p = new Pet(uid, m.char); pets.set(uid, p); if (!isMe) voice(m.char, 'default', 0.5); }
    if (p.charId !== m.char) p.setChar(m.char);
    const st = status[uid] || {};
    p.hidden = isMe ? !!(config.hide?.mine || hideAll) : !!st.hidden;
    const dnd = isMe ? config.dnd : st.dnd;
    const queued = isMe && dndQueue.length ? ` ✉️${dndQueue.length}` : '';
    const nt = nameTags[uid];
    p.away = isMe ? myAway : !!away[uid];
    p.setTag((nt && nt.until > Date.now() ? nt.text : (m.name || '')) + (p.away ? ' · 자리비움' : ''), (p.away ? '💤' : '') + (dnd ? '🔕' : '') + queued);
    p.tag.classList.toggle('away', p.away);
    p.tag.classList.toggle('prank', !!(nt && nt.until > Date.now()));
    p.setBubble(st.moodDay === dayKey() ? (st.mood || '') : '');
  }
  for (const [uid, p] of pets) if (!want.has(uid)) { p.destroy(); pets.delete(uid); }
}

let lastT = performance.now();
function loop(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
  const hideAll = !!config.hide?.all;
  for (const p of pets.values()) { p.update(dt, now); p.render(hideAll && !(p.isMe && false)); }
  checkBananas();
  requestAnimationFrame(loop);
}

// ---------------------------------------------------------------- 연결
async function writeMyStatus() {
  if (yielded) return;
  const hidden = !!(config.hide?.mine || config.hide?.all);
  await update(R(room, 'status', myUid), { hidden, dnd: !!config.dnd, updatedAt: serverTimestamp() }).catch((e) => console.warn(e));
}

function startPresence() {
  // 연결마다 따로 기록 (presence/{uid}/{연결ID}) — 재연결 경쟁 문제를 막아요
  const off = onValue(ref(db, '.info/connected'), async (s) => {
    connected = s.val() === true;
    if (!connected || yielded || leaving) return;
    try {
      const c = push(R(room, 'presence', myUid));
      await onDisconnect(c).remove();
      await set(c, { device: config.device, ts: serverTimestamp(), away: myAway });
      myConn = c;
    } catch (e) { console.warn('presence', e); }
  });
  stoppers.push(off);
}
async function stopPresence() {
  if (myConn) { const c = myConn; myConn = null; await onDisconnect(c).cancel().catch(() => {}); await remove(c).catch(() => {}); }
}
function startInbox() {
  const q = R(room, 'inbox', myUid);
  stoppers.push(onChildAdded(q, (snap) => {
    const ev = snap.val();
    remove(snap.ref).catch(() => {});
    if (!ev || typeof ev.ts !== 'number') return;
    if (Date.now() + serverOffset - ev.ts > LIMITS.EVENT_STALE) return;  // 오래된 신호는 무시
    handleEvent(ev);
  }));
}
function startNotes() {
  const q = R(room, 'notes', myUid);
  stoppers.push(onChildAdded(q, (snap) => {
    const data = snap.val(); if (!data) return;
    const fresh = typeof data.ts === 'number' && Date.now() + serverOffset - data.ts < 60000;
    if (config.dnd) { if (!dndQueue.some((q2) => q2.id === snap.key)) dndQueue.push({ id: snap.key, data }); syncPets(); return; }
    noteArrived(snap.key, data, fresh);
  }));
  stoppers.push(onChildRemoved(q, (snap) => {
    const n = notes.get(snap.key);
    if (n) { if (n.el) n.el.remove(); notes.delete(snap.key); }
    const qi = dndQueue.findIndex((x) => x.id === snap.key); if (qi >= 0) dndQueue.splice(qi, 1);
  }));
}

// 같은 캐릭터를 두 PC에서 켜면, 나중에 켠 PC가 우선이에요
let yieldCard = null;
function startActive() {
  const aref = R(room, 'active', myUid);
  set(aref, { device: config.device, ts: serverTimestamp() }).catch(() => {});
  onValue(aref, (s) => {
    const v = s.val(); if (!v || !v.device) return;
    if (v.device !== config.device && !yielded) yieldHere();
    else if (v.device === config.device && yielded) location.reload();
  });
}
async function yieldHere() {
  yielded = true;
  stoppers.forEach((f) => { try { f(); } catch { /* */ } }); stoppers = [];
  await stopPresence();
  for (const n of notes.values()) if (n.el) n.el.remove();
  notes.clear();
  closeQuizView(); closeQuizPop(); refreshQuizDock(); refreshBoxDock();
  syncPets();
  yieldCard = el('div', { class: 'yield hit' }, '💻 지금은 다른 컴퓨터에서 쓰고 있어요',
    el('button', { class: 'primary', onclick: () => set(R(room, 'active', myUid), { device: config.device, ts: serverTimestamp() }) }, '여기서 쓰기'));
  stage.append(yieldCard);
}

async function main() {
  config = await window.api.getConfig();
  setSound(config.sound);
  const scr = await window.api.screenInfo();
  // 오버레이 창은 작업표시줄을 뺀 영역(workArea)만 덮어요
  W = scr.workArea.width;
  GROUND = scr.workArea.height;
  room = config.room; myUid = config.uid;

  if (!(await initFirebase())) { toast('Firebase 설정이 없어요. 설정 창에서 확인해 주세요.', null, 60000); return; }
  const u = await currentUser();
  if (!u || u.uid !== myUid) {
    const c = el('div', { class: 'yield hit' }, '🔑 로그인 정보가 없어요. 캐릭터를 다시 골라 주세요.', el('button', { class: 'primary', onclick: () => window.api.restartSetup() }, '다시 고르기'));
    stage.append(c);
    return;
  }

  onValue(ref(db, '.info/serverTimeOffset'), (s) => { serverOffset = Number(s.val()) || 0; });
  onValue(R(room, 'members'), (s) => { members = s.val() || {}; syncPets(); }, (e) => toast(friendlyError(e), null, 10000));
  onValue(R(room, 'status'), (s) => { status = s.val() || {}; syncPets(); });
  onValue(R(room, 'presence'), (s) => {
    const v = s.val() || {};
    online = Object.fromEntries(Object.entries(v).map(([k, conns]) => [k, !!conns && Object.keys(conns).length > 0]));
    // 모든 연결이 자리비움이면 자리비움
    away = Object.fromEntries(Object.entries(v).map(([k, conns]) => [k, !!conns && Object.values(conns).length > 0 && Object.values(conns).every((c) => c && c.away)]));
    syncPets();
  });
  startPresence();
  startInbox();
  startNotes();
  startQuiz();
  startActive();
  setInterval(quizTick, 1000);
  refreshBoxDock();
  await writeMyStatus();
  play('window_open', 0.5);
  setTimeout(() => { const me = pets.get(myUid); if (me) voice(me.charId, 'default', 0.7); }, 600);
  requestAnimationFrame(loop);
  setTimeout(showUpdatedOnce, 1500);

  // 날짜가 바뀌면 기분 말풍선을 정리해요
  let lastDay = dayKey();
  setInterval(() => { if (dayKey() !== lastDay) { lastDay = dayKey(); syncPets(); } }, 30000);
}

window.api.onConfig(async (c) => {
  const wasDnd = !!config.dnd;
  config = c; setSound(c.sound);
  if (!room) return;
  await writeMyStatus();
  if (wasDnd && !c.dnd) { releaseDndQueue(); toast('방해금지를 껐어요'); }
  else if (!wasDnd && c.dnd && performance.now() - quickHideAt > 2000) toast('🔕 방해금지: 던지기는 막고, 쪽지는 모아 둘게요');
  syncPets();
});
// 업데이트 알림: 누를 때까지 화면 가운데에 남아 있어요
let updateCard = null;
function showUpdateReady(v) {
  if (updateCard) return;
  const later = el('button', {}, '나중에');
  const now = el('button', { class: 'primary' }, '🔄 지금 다시 켜기');
  const { wrap } = megaSheet(
    [el('div', { class: 'mtxt' }, `🎁 새 버전 v${v}이 왔어요!`), el('div', { class: 'msub' }, '지금 다시 켜면 바로 바뀌어요.\n나중에 눌러도 다음에 켤 때 바뀌어요.')],
    [el('span', { class: 'mlbl' }, '🎁 우가우가 업데이트'), later, now]);
  updateCard = wrap;
  later.addEventListener('click', () => { crumple(wrap, 0); updateCard = null; });
  now.addEventListener('click', () => { now.disabled = true; now.textContent = '다시 켜는 중…'; window.api.installUpdate(); });
}
window.api.onUpdateReady((v) => showUpdateReady(v));
// '업데이트 확인' 결과
function showUpdateStatus(d) {
  const t = {
    checking: ['🔍 새 버전이 있는지 확인하는 중이에요…', 2500],
    latest: [`✅ 지금이 최신 버전이에요 (v${d.v})`, 4200],
    downloading: [`🎁 새 버전 v${d.v}을 받는 중이에요. 다 받으면 알려 드릴게요!`, 6000],
    error: ['😢 확인하지 못했어요. 인터넷 연결을 보고 잠시 뒤에 다시 눌러 주세요.', 6000],
    dev: ['(시험용 실행이라 업데이트 확인은 설치한 앱에서만 돼요)', 3000],
  }[d.state];
  if (t) toast(t[0], null, t[1]);
}
if (window.api.onUpdateStatus) window.api.onUpdateStatus((d) => showUpdateStatus(d));
// 업데이트하고 처음 켰을 때 한 번 알려 줘요
async function showUpdatedOnce() {
  try {
    const v = await window.api.appVersion();
    const last = config.lastVersion;
    if (last !== v) {
      await window.api.setConfig({ lastVersion: v });
      if (last || config.uid) {
        const { wrap, sheet } = megaSheet(
          [el('div', { class: 'mtxt' }, `🎉 우가우가 v${v}로\n업데이트됐어요!`)],
          [el('span', { class: 'mlbl' }, '🎉 업데이트 완료 · 클릭하면 닫혀요')]);
        wrap.addEventListener('click', () => crumple(wrap, 0));
        void sheet;
      }
    }
  } catch (e) { console.warn(e); }
}
window.api.onIdle((v) => {
  myAway = !!v;
  if (myConn) update(myConn, { away: myAway }).catch(() => {});
  syncPets();
});
window.api.onLeaving(async () => { leaving = true; await stopPresence(); });

main().catch((e) => { console.error(e); toast(friendlyError(e), null, 20000); });

// 개발용 훅 (화면 점검)
window.__pdroom = { openArchive, archiveAdd, refreshDock, openInboxList, showMega, startPiggy, showUpdateReady, showUpdateStatus, showUpdatedOnce, setAway: (v) => { myAway = !!v; if (myConn) update(myConn, { away: myAway }).catch(() => {}); syncPets(); }, pets, notes, openMegaphone, requestThrow, requestPrank, requestBanana, setNameTag, nameTags, bananas, doAct, openFortune, openCompose, noteArrived, openNote, crumple, openMyMenu, openFriendMenu, sendNote, get members() { return members; } };
