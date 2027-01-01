/* ============================================================
   game.js —— 对战流程 / 答题判定 / 打击特效
   ============================================================ */
(() => {
  const $ = (s) => document.querySelector(s);
  const NS = 'http://www.w3.org/2000/svg';
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const MAXHP = 1000;
  const GROUND = 372;

  const stageWrap = $('#stageWrap');
  const svg = $('#svgStage');
  const quizEl = $('#quiz');
  const promptEl = $('#prompt');
  const btnAttack = $('#btnAttack');
  const btnClear = $('#btnClear');
  const btnPeek = $('#btnPeek');
  const btnHint = $('#btnHint');
  const tryEl = $('#tryCount');
  const bankEl = $('#bank');
  const feedbackEl = $('#feedback');
  const announceEl = $('#announce');
  const timerEl = $('#timer');
  const timerBox = $('#timerBox');
  const hp1El = $('#hp1'), hp2El = $('#hp2'), lag1El = $('#lag1'), lag2El = $('#lag2');
  const combo1El = $('#combo1');
  const overlay = $('#overlay'), ovCard = $('#ovCard');

  /* ---------------- 特效层 ---------------- */
  const fxLayer = document.createElementNS(NS, 'g');
  fxLayer.setAttribute('id', 'fxLayer');
  svg.appendChild(fxLayer);
  const flashEl = document.createElementNS(NS, 'rect');
  flashEl.setAttribute('x', 0); flashEl.setAttribute('y', 0);
  flashEl.setAttribute('width', 1000); flashEl.setAttribute('height', 420);
  flashEl.setAttribute('fill', '#fff'); flashEl.setAttribute('opacity', 0);
  flashEl.setAttribute('pointer-events', 'none');
  svg.appendChild(flashEl);

  let flashAlpha = 0;

  /* ---------------- 状态 ---------------- */
  const G = {
    p1: null, p2: null,
    hp1: MAXHP, hp2: MAXHP,
    round: 1, wins1: 0, wins2: 0,
    state: 'title',       // title | intro | fight | attack | roundEnd | matchEnd
    inputLock: true,
    timer: 99, timerAcc: 0,
    q: null, qNo: 0, tiles: [], filled: [], nSlots: 0, segs: [], peeked: false, tries: 0,
    hints: 0, hinted: new Set(), sol: null,
    streak: 0, bestStreak: 0, answered: 0, correct: 0,
    queue: [], qi: 0, log: [], cur: null, picks: new Set(['__all']),
    shake: 0, zoom: 1,
    soundOn: true
  };

  /* 简易补间 */
  const tweens = [];
  const EASE = {
    inOut: t => t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2,
    out: t => 1 - Math.pow(1 - t, 3),
    in: t => t * t,
    linear: t => t
  };
  function tw(obj, prop, to, ms, ease = 'inOut') {
    return new Promise(res => tweens.push({ obj, prop, from: obj[prop], to, ms, t: 0, ease, res }));
  }

  /* ---------------- 角色初始化 ---------------- */
  G.p1 = new FFIGHT.Fighter({ kind: 'athena', x: 300, facing: 1, ground: GROUND, layer: $('#layerP1'), shadow: $('#shadowP1') });
  G.p2 = new FFIGHT.Fighter({ kind: 'mai', x: 700, facing: -1, ground: GROUND, layer: $('#layerP2'), shadow: $('#shadowP2') });

  /* ---------------- 主循环 ---------------- */
  let last = performance.now();
  function loop(now) {
    const dt = Math.min(48, now - last);
    last = now;

    for (let i = tweens.length - 1; i >= 0; i--) {
      const T = tweens[i];
      T.t += dt;
      let k = Math.min(1, T.t / T.ms);
      k = (EASE[T.ease] || EASE.inOut)(k);
      T.obj[T.prop] = T.from + (T.to - T.from) * k;
      if (k >= 1) { tweens.splice(i, 1); T.res(); }
    }

    G.p1.sample(dt); G.p2.sample(dt);
    stepProjectiles(dt);
    stepParticles(dt);

    // 屏幕震动
    if (G.shake > 0.25) {
      G.shake *= 0.88;
      const s = G.shake;
      stageWrap.style.transform =
        `translate(${((Math.random() - .5) * s).toFixed(1)}px,${((Math.random() - .5) * s * .8).toFixed(1)}px) rotate(${((Math.random() - .5) * s * .06).toFixed(2)}deg)`;
    } else if (G.shake !== 0) {
      G.shake = 0; stageWrap.style.transform = '';
    }

    // 闪白
    if (flashAlpha > 0.01) {
      flashAlpha *= 0.82;
      flashEl.setAttribute('opacity', flashAlpha.toFixed(3));
    } else if (flashAlpha !== 0) { flashAlpha = 0; flashEl.setAttribute('opacity', 0); }

    // 计时
    if (G.state === 'fight') {
      G.timerAcc += dt;
      if (G.timerAcc >= 1000) {
        G.timerAcc -= 1000;
        G.timer = Math.max(0, G.timer - 1);
        timerEl.textContent = String(G.timer).padStart(2, '0');
        timerBox.classList.toggle('warn', G.timer <= 10);
        if (G.timer === 0) onTimeUp();
      }
    }
    requestAnimationFrame(loop);
  }

  /* ---------------- 粒子 ---------------- */
  const particles = [];
  function addParticle(o) {
    o.x0 = o.x; o.y0 = o.y;
    particles.push(o);
  }
  function stepParticles(dt) {
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.t += dt;
      const k = p.t / p.life;
      if (k >= 1) { p.el.remove(); particles.splice(i, 1); continue; }
      p.x += p.vx * dt / 16;
      p.y += p.vy * dt / 16;
      p.vy += (p.g || 0) * dt / 16;
      p.vx *= 0.97;
      if (!p.noPos) {
        p.el.setAttribute('cx', p.x.toFixed(1));
        p.el.setAttribute('cy', p.y.toFixed(1));
      } else {
        p.el.setAttribute('transform',
          `translate(${(p.x - p.x0).toFixed(1)},${(p.y - p.y0).toFixed(1)})`);
      }
      if (p.isRing) {
        const r = p.r0 + (p.r1 - p.r0) * k;
        p.el.setAttribute('r', r.toFixed(1));
        p.el.setAttribute('stroke-width', Math.max(0.5, 6 * (1 - k)).toFixed(1));
      } else if (!p.noPos) {
        p.el.setAttribute('r', Math.max(0.4, p.r * (1 - k * .75)).toFixed(1));
      }
      p.el.setAttribute('opacity', (1 - k).toFixed(2));
    }
  }

  function burst(x, y, power = 1, hue = 'warm') {
    const n = Math.round(14 + power * 12);
    const cols = hue === 'warm'
      ? ['#fff8d0', '#ffd24a', '#ff8a2b', '#ffffff', '#ff4a2b']
      : ['#ffffff', '#bfefff', '#6ad6ff', '#a9a4ff'];
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (1.5 + Math.random() * 6) * power;
      const el = document.createElementNS(NS, 'circle');
      el.setAttribute('fill', cols[(Math.random() * cols.length) | 0]);
      el.setAttribute('cx', x); el.setAttribute('cy', y);
      el.setAttribute('r', (1.6 + Math.random() * 3.6) * (0.7 + power * .3));
      fxLayer.appendChild(el);
      addParticle({
        el, x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 1.4,
        g: 0.42, r: +el.getAttribute('r'), life: 260 + Math.random() * 260, t: 0
      });
    }
    // 冲击环
    const ring = document.createElementNS(NS, 'circle');
    ring.setAttribute('fill', 'none');
    ring.setAttribute('stroke', '#fff2b8');
    ring.setAttribute('cx', x); ring.setAttribute('cy', y);
    ring.setAttribute('r', 6);
    ring.setAttribute('opacity', 0.95);
    ring.setAttribute('filter', 'url(#fGlow)');
    fxLayer.appendChild(ring);
    addParticle({ el: ring, x, y, vx: 0, vy: 0, life: 260 + power * 50, t: 0, isRing: true, r0: 5, r1: 26 + power * 20 });
  }

  function speedLines(x, y, dirx, power = 1) {
    for (let i = 0; i < 8; i++) {
      const el = document.createElementNS(NS, 'line');
      const y0 = y + (Math.random() - .5) * 76 * power;
      const len = 40 + Math.random() * 70 * power;
      el.setAttribute('x1', x); el.setAttribute('y1', y0);
      el.setAttribute('x2', x - dirx * len); el.setAttribute('y2', y0 + (Math.random() - .5) * 8);
      el.setAttribute('stroke', '#ffe6a8');
      el.setAttribute('stroke-width', (1 + Math.random() * 2).toFixed(1));
      el.setAttribute('stroke-linecap', 'round');
      el.setAttribute('opacity', (.75).toFixed(2));
      fxLayer.appendChild(el);
      addParticle({ el, x, y: y0, vx: -dirx * 1.2, vy: 0, life: 200 + Math.random() * 160, t: 0, r: 1, noPos: true });
    }
  }

  function dmgPopup(x, y, text, color = '#fff', size = 30) {
    const el = document.createElementNS(NS, 'text');
    el.textContent = text;
    el.setAttribute('x', x); el.setAttribute('y', y);
    el.setAttribute('text-anchor', 'middle');
    el.setAttribute('font-family', 'Impact, "Arial Black", sans-serif');
    el.setAttribute('font-size', String(size));
    el.setAttribute('font-style', 'italic');
    el.setAttribute('fill', color);
    el.setAttribute('stroke', '#2a0404');
    el.setAttribute('stroke-width', '1.4');
    el.setAttribute('filter', 'url(#fGlow)');
    fxLayer.appendChild(el);
    addParticle({ el, x, y, vx: (Math.random() - .5) * .8, vy: -1.5, g: 0.06, life: 780, t: 0, r: 1, noPos: true });
  }

  function shieldFx(x, y) {
    const el = document.createElementNS(NS, 'circle');
    el.setAttribute('cx', x); el.setAttribute('cy', y);
    el.setAttribute('fill', 'url(#gShield)');
    el.setAttribute('r', 58);
    el.setAttribute('opacity', 0);
    fxLayer.appendChild(el);
    el.animate([{ opacity: 0 }, { opacity: .95, offset: .22 }, { opacity: 0 }],
      { duration: 560, easing: 'ease-out' }).onfinish = () => el.remove();
  }

  /* ---------------- 弹道：超能力球 ---------------- */
  const projectiles = [];
  function launchOrb(from, to, ms, onHit) {
    const g = document.createElementNS(NS, 'g');
    const halo = document.createElementNS(NS, 'circle');
    halo.setAttribute('r', 30); halo.setAttribute('fill', 'url(#gOrb)'); halo.setAttribute('opacity', .95);
    const core = document.createElementNS(NS, 'circle');
    core.setAttribute('r', 9); core.setAttribute('fill', '#ffffff');
    const ring = document.createElementNS(NS, 'circle');
    ring.setAttribute('r', 16); ring.setAttribute('fill', 'none');
    ring.setAttribute('stroke', '#9fe8ff'); ring.setAttribute('stroke-width', 2.5); ring.setAttribute('opacity', .9);
    g.appendChild(halo); g.appendChild(ring); g.appendChild(core);
    g.setAttribute('filter', 'url(#fGlow)');
    fxLayer.appendChild(g);

    const p = { g, halo, t: 0, ms, from, to, onHit, trail: 0 };
    projectiles.push(p);
  }

  function stepProjectiles(dt) {
    for (let i = projectiles.length - 1; i >= 0; i--) {
      const p = projectiles[i];
      p.t += dt;
      let k = Math.min(1, p.t / p.ms);
      const e = EASE.in(k);
      const x = p.from[0] + (p.to[0] - p.from[0]) * e;
      const y = p.from[1] + (p.to[1] - p.from[1]) * e - Math.sin(k * Math.PI) * 14;
      p.g.setAttribute('transform', `translate(${x.toFixed(1)},${y.toFixed(1)})`);
      p.halo.setAttribute('r', (26 + Math.sin(p.t / 40) * 4).toFixed(1));

      p.trail += dt;
      if (p.trail > 38) {
        p.trail = 0;
        const el = document.createElementNS(NS, 'circle');
        el.setAttribute('fill', '#7fdcff');
        el.setAttribute('cx', x); el.setAttribute('cy', y);
        el.setAttribute('r', 7 + Math.random() * 3);
        fxLayer.appendChild(el);
        addParticle({ el, x, y, vx: 0, vy: -0.2, life: 300, t: 0, r: 8 });
      }
      if (k >= 1) {
        p.g.remove();
        projectiles.splice(i, 1);
        p.onHit && p.onHit();
      }
    }
  }

  /* ---------------- 播报 ---------------- */
  function announce(text, opts = {}) {
    const el = document.createElement('div');
    el.className = 'ann' + (opts.small ? ' small' : '');
    el.textContent = text;
    announceEl.innerHTML = '';
    announceEl.appendChild(el);
    requestAnimationFrame(() => el.classList.add('play'));
    const hold = opts.hold || 950;
    setTimeout(() => {
      el.classList.remove('play');
      el.classList.add('out');
      setTimeout(() => { if (el.parentNode) el.remove(); }, 420);
    }, hold);
  }

  function shake(a) { G.shake = Math.max(G.shake, 14 * a); }
  function flash(a) { flashAlpha = Math.max(flashAlpha, a); }

  /* ---------------- 血条 ---------------- */
  function syncHP(anim = true) {
    const r1 = Math.max(0, G.hp1 / MAXHP), r2 = Math.max(0, G.hp2 / MAXHP);
    hp1El.style.transform = `scaleX(${r1.toFixed(4)})`;
    hp2El.style.transform = `scaleX(${r2.toFixed(4)})`;
    lag1El.style.transform = `scaleX(${r1.toFixed(4)})`;
    lag2El.style.transform = `scaleX(${r2.toFixed(4)})`;
    hp1El.classList.toggle('low', r1 <= .26);
    hp2El.classList.toggle('low', r2 <= .26);
  }

  /* ---------------- 题库 ---------------- */
  const BANK = (window.BANK || []).filter(q => q && q.b && q.a);
  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = (Math.random() * (i + 1)) | 0;
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  const QIDX = new Map(BANK.map((q, i) => [q, i]));
  const favIdx = () => [...FAV].filter(i => BANK[i]);
  const ALL_IDX = BANK.map((_, i) => i);
  /* 分类 → 题号 */
  const CAT_MAP = (() => {
    const m = new Map();
    BANK.forEach((q, i) => {
      const tags = (q.t && q.t.length) ? q.t : ['__none'];
      tags.forEach(t => { if (!m.has(t)) m.set(t, []); m.get(t).push(i); });
    });
    return new Map([...m.entries()].sort((a, b) => b[1].length - a[1].length));
  })();
  /* 选中的几项取并集 */
  function sourceIdx() {
    const picks = G.picks;
    if (!picks.size || picks.has('__all')) return ALL_IDX;
    const set = new Set();
    picks.forEach(k => {
      if (k === '__fav') favIdx().forEach(i => set.add(i));
      else { const c = CAT_MAP.get(k); if (c) c.forEach(i => set.add(i)); }
    });
    return set.size ? [...set] : ALL_IDX;
  }
  function ensureQueue() {
    if (G.qi >= G.queue.length) {
      if (G.queue.length) return null;          // 选中的题已练完：不重复，直接收场
      G.queue = shuffle(sourceIdx().slice());
      G.qi = 0;
    }
    return G.queue[G.qi++];
  }
  const norm = (s) => s.toLowerCase()
    .replace(/[.,!?;:'"’‘“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  /* ---------------- 收藏（本机持久化） ---------------- */
  const FAV_KEY = 'kof_fav_v2';
  let FAV = (() => {
    let raw = [];
    try {
      raw = JSON.parse(localStorage.getItem(FAV_KEY)
        || localStorage.getItem('kof_fav_v1') || '[]');
    } catch (e) { raw = []; }
    const set = new Set();
    (raw || []).forEach(v => {
      if (typeof v === 'number') { if (BANK[v]) set.add(v); return; }
      const i = BANK.findIndex(q => q.a === v);      // 旧版本按答案文本存的收藏
      if (i >= 0) set.add(i);
    });
    return set;
  })();
  function saveFav() {
    try { localStorage.setItem(FAV_KEY, JSON.stringify([...FAV])); } catch (e) { }
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ---------------- 难度评估 ---------------- */
  /* 综合空格数、答案词量、干扰词、上下文长度、多词块来给每题打分，
     再按全题库分位切出 3 个难度档。 */
  function diffScore(q) {
    const blanks = (q.p.match(/_{3,}|＿{3,}/g) || []).length;
    const tiles = q.b.length;
    const extra = Math.max(0, tiles - blanks);
    const ansWords = q.a.split(/\s+/).filter(Boolean).length;
    const ctx = (q.p.split('\n')[0] || '').split(/\s+/).filter(Boolean).length;
    const multi = q.b.filter(w => w.split(/\s+/).length > 1).length;
    return blanks * 2.2 + ansWords * 0.9 + extra * 2.6 + Math.min(ctx, 26) * 0.12 + multi * 1.1;
  }
  const SORTED = BANK.map(diffScore).sort((a, b) => a - b);
  const T1 = SORTED[Math.floor(SORTED.length * 0.42)];
  const T2 = SORTED[Math.floor(SORTED.length * 0.78)];
  function levelOf(q) {
    if (q._lvl) return q._lvl;
    const s = diffScore(q);
    q._lvl = s <= T1 ? 1 : (s <= T2 ? 2 : 3);
    return q._lvl;
  }
  /* 三档招式 */
  const MOVES = {
    1: { name: '掌打', anim: 'jab', dmg: 105, tier: 0, color: '#9be36b', star: '★' },
    2: { name: '凤凰脚', anim: 'kick', dmg: 160, tier: 1, color: '#ffcc4d', star: '★★' },
    3: { name: '超能力球', anim: 'special', dmg: 230, tier: 2, color: '#c07bff', star: '★★★' }
  };

  /* ---------------- 出题 ---------------- */
  function nextQuestion() {
    const qi = ensureQueue();
    if (qi === null) { G.q = null; endMatch(1, 'clear'); return; }
    G.q = BANK[qi];
    G.qNo++;
    renderQuestion();
  }

  const BLANK = /(_{3,}|＿{3,})/;
  const isBlank = (s) => /^(_{3,}|＿{3,})$/.test(s);

  function parsePrompt(p) {
    const segs = [];
    p.split('\n').forEach((ln, li) => {
      const has = new RegExp(BLANK.source).test(ln);
      if (li) segs.push({ b: false, v: '\n', inc: false });
      ln.split(BLANK).forEach((seg) => {
        if (!seg) return;
        if (isBlank(seg)) segs.push({ b: true, inc: has });
        else segs.push({ b: false, v: seg, inc: has });
      });
    });
    return segs;
  }

  function renderQuestion() {
    G.segs = parsePrompt(G.q.p);
    G.nSlots = G.segs.filter(s => s.b).length;
    G.filled = [];
    G.peeked = false;
    G.tries = 0;
    G.hints = 0;
    G.hinted = new Set();
    G.sol = null;

    $('#qIdx').textContent = `第 ${G.qNo} 题`;
    if (tryEl) tryEl.textContent = '0';
    const tag = (G.q.t && G.q.t[0]) ? G.q.t[0] : '未分类';
    $('#qTag').textContent = tag;

    // 难度 → 招式
    G.diff = levelOf(G.q);
    const mv = MOVES[G.diff];
    const badge = $('#diffBadge');
    badge.textContent = `${mv.star} ${mv.name}`;
    badge.className = 'diff d' + G.diff;
    badge.title = `难度 ${G.diff}/3：答对将打出「${mv.name}」`;
    quizEl.dataset.diff = G.diff;

    G.cur = { no: G.qNo, q: G.q, lvl: G.diff, wrong: 0, hints: 0 };
    G.log.push(G.cur);
    if (G.log.length > 24) G.log.shift();

    promptEl.className = '';

    // 词块
    const words = shuffle(G.q.b.map((w) => ({ w })));
    G.tiles = words;
    bankEl.innerHTML = '';
    words.forEach((t, idx) => {
      const btn = document.createElement('button');
      btn.className = 'tile';
      btn.textContent = t.w;
      btn.addEventListener('click', () => onTile(idx));
      bankEl.appendChild(btn);
      t.el = btn;
      t.used = false;
    });

    if (btnPeek) { btnPeek.disabled = false; btnPeek.textContent = '看答案'; }
    if (btnHint) { btnHint.disabled = false; btnHint.textContent = '提示'; }
    updateStats();
    renderSentence();
  }

  /* 句子：空格就地渲染，选中的词直接嵌进句子 */
  function renderSentence() {
    promptEl.innerHTML = '';
    let k = 0;
    G.segs.forEach((s) => {
      if (s.b) {
        const wi = G.filled[k++];
        if (wi === undefined) {
          const sp = document.createElement('span');
          sp.className = 'slot';
          promptEl.appendChild(sp);
        } else {
          const chip = document.createElement('span');
          chip.className = 'chip' + (G.hinted.has(wi) ? ' hinted' : '');
          chip.title = '点击取回';
          chip.innerHTML = `<span>${esc(G.tiles[wi].w)}</span><i class="x">×</i>`;
          chip.addEventListener('click', () => takeBack(wi));
          const wrap = document.createElement('span');
          wrap.className = 'slot done';
          wrap.appendChild(chip);
          promptEl.appendChild(wrap);
        }
      } else {
        s.v.split('\n').forEach((part, pi) => {
          if (pi) promptEl.appendChild(document.createElement('br'));
          if (part) promptEl.appendChild(document.createTextNode(part));
        });
      }
    });
    // 下一个待填空格高亮
    const empty = promptEl.querySelector('.slot:not(.done)');
    if (empty) empty.classList.add('on');
    if (btnAttack) btnAttack.disabled = G.filled.length < G.nSlots || G.inputLock;
  }

  function updateStats() {
    const acc = G.answered ? Math.round(G.correct / G.answered * 100) : 100;
    $('#statStreak').textContent = G.streak;
    $('#statAcc').textContent = acc + '%';
    $('#statRound').textContent = G.round;
  }

  function takeBack(wi) {
    if (G.inputLock || !G.q) return;
    const at = G.filled.indexOf(wi);
    if (at < 0) return;
    G.filled.splice(at, 1);
    G.tiles[wi].used = false;
    G.tiles[wi].el.classList.remove('used', 'pop');
    SFX.click();
    renderSentence();
  }

  function clearAll() {
    if (G.inputLock || !G.q) return;
    G.filled = [];
    G.hinted = new Set();
    G.tiles.forEach(t => { t.used = false; t.el.classList.remove('used', 'pop'); });
    SFX.click();
    promptEl.classList.remove('bad');
    renderSentence();
  }

  function onTile(idx) {
    if (!G.q || G.inputLock) return;
    const t = G.tiles[idx];
    if (t.used) return;
    if (G.filled.length >= G.nSlots) return;
    t.used = true;
    t.el.classList.add('used');
    void t.el.offsetWidth;
    t.el.classList.remove('pop');
    t.el.classList.add('pop');
    G.filled.push(idx);
    SFX.click();
    renderSentence();
  }

  /* 正确解（词块下标序列），供「看答案 / 提示」共用 */
  function solutionOrder() {
    if (G.sol) return G.sol;
    const target = norm(G.q.a);
    const seqText = (arr) => {
      const out = []; let k = 0;
      for (const s of G.segs) {
        if (!s.inc) continue;
        if (s.b) { if (k >= arr.length) break; out.push(G.tiles[arr[k++]].w); }
        else out.push(s.v);
      }
      return norm(out.join(' '));
    };
    const res = [], used = {};
    const go = () => {
      if (res.length === G.nSlots) return seqText(res) === target;
      for (let i = 0; i < G.tiles.length; i++) {
        if (used[i]) continue;
        used[i] = 1; res.push(i);
        if (target.startsWith(seqText(res)) && go()) return true;
        used[i] = 0; res.pop();
      }
      return false;
    };
    G.sol = go() && res.length ? res.slice() : null;
    return G.sol;
  }

  /* 提示：给出下一个空格的正确单词 */
  function useHint() {
    if (!G.q || G.inputLock || G.filled.length >= G.nSlots) return;
    const sol = solutionOrder();
    if (!sol) return;
    const slot = G.filled.length;
    let wi = sol[slot];
    if (wi === undefined || G.tiles[wi].used) {
      const rest = sol.filter(i => !G.tiles[i].used);
      if (!rest.length) return;
      wi = rest[0];
    }
    G.tiles[wi].used = true;
    G.tiles[wi].el.classList.add('used');
    G.filled.push(wi);
    G.hinted.add(wi);
    G.hints++;
    if (G.cur) G.cur.hints = G.hints;
    SFX.click();
    renderSentence();
    feedbackEl.textContent = `提示：${G.tiles[wi].w} · 本题已提示 ${G.hints} 次`;
    feedbackEl.className = 'on hintTxt';
    if (btnHint) btnHint.textContent = `提示 ${G.hints}`;
  }

  /* 看答案：直接填入正确顺序，但本题不再造成伤害 */
  function peekAnswer() {
    if (!G.q || G.inputLock || G.peeked) return;
    const res = solutionOrder();
    if (!res) return;
    G.peeked = true;
    G.hinted = new Set();
    G.filled = res.slice();
    G.tiles.forEach((t, i) => {
      t.used = res.indexOf(i) >= 0;
      t.el.classList.toggle('used', t.used);
    });
    promptEl.classList.remove('bad');
    renderSentence();
    feedbackEl.textContent = '答案已显示 · 本题不计伤害';
    feedbackEl.className = 'on';
    SFX.click();
    if (btnPeek) { btnPeek.disabled = true; btnPeek.textContent = '已显示'; }
    btnAttack.disabled = false;
  }

  function buildSentence(picks) {
    const out = [];
    let k = 0;
    for (const s of G.segs) {
      if (!s.inc) continue;
      if (s.b) out.push(picks[k++]);
      else out.push(s.v);
    }
    return norm(out.join(' '));
  }

  function submitAnswer() {
    if (!G.q || G.inputLock || G.filled.length < G.nSlots) return;
    G.inputLock = true;
    G.tries++;
    if (tryEl) tryEl.textContent = String(G.tries);
    if (btnAttack) btnAttack.disabled = true;
    const picks = G.filled.map(i => G.tiles[i].w);
    if (buildSentence(picks) === norm(G.q.a)) onCorrect();
    else onWrong();
  }

  /* ---------------- 答题结果 ---------------- */
  async function onCorrect() {
    if (G.peeked) {
      // 看过答案：正确但不造成伤害，直接进入下一题
      G.streak = 0;
      G.answered++;
      updateStats();
      promptEl.classList.remove('bad');
      promptEl.classList.add('good');
      feedbackEl.textContent = '看过答案 · 本题空挥';
      feedbackEl.className = 'on';
      showCombo(true);
      G.p2.play('guard');
      SFX.block();
      dmgPopup(G.p2.x - 34, G.p2.ground - 168, 'NO DMG', '#9fe8ff');
      await sleep(900);
      feedbackEl.className = '';
      promptEl.classList.remove('good');
      G.inputLock = false;
      nextQuestion();
      return;
    }
    G.streak++;
    G.bestStreak = Math.max(G.bestStreak, G.streak);
    G.answered++; G.correct++;
    promptEl.classList.remove('bad');
    promptEl.classList.add('good');
    feedbackEl.className = 'on good';
    SFX.correct();
    showCombo();
    updateStats();

    // 招式由题目难度决定，连击只额外加成伤害
    const mv = MOVES[G.diff || 1];
    const bonus = Math.min(80, (G.streak - 1) * 8);
    const dmg = mv.dmg + bonus;
    feedbackEl.textContent = `HIT! ${mv.name}`;
    feedbackEl.className = 'on good';

    G.state = 'attack';
    await attackSequence(mv.tier, dmg);
    feedbackEl.className = '';
    if (G.hp2 <= 0) { await doKO(1); return; }
    G.state = 'fight';
    G.inputLock = false;
    nextQuestion();
  }

  async function onWrong() {
    G.streak = 0;
    G.answered++;
    if (G.cur) G.cur.wrong++;
    updateStats();
    promptEl.classList.remove('good');
    promptEl.classList.add('bad');
    feedbackEl.textContent = 'MISS · 空挥 无伤害';
    feedbackEl.className = 'on bad';
    SFX.wrong();
    quizEl.classList.add('shake');
    setTimeout(() => quizEl.classList.remove('shake'), 420);

    // 对手防御，不受伤
    G.p2.play('guard');
    shieldFx(G.p2.x - 26, G.p2.ground - 128);
    SFX.block();
    dmgPopup(G.p2.x - 34, G.p2.ground - 168, 'BLOCKED', '#9fe8ff');
    showCombo(true);
    await sleep(820);
    feedbackEl.className = '';
    promptEl.classList.remove('bad');
    G.filled = [];
    G.tiles.forEach(t => { t.used = false; t.el.classList.remove('used', 'pop'); });
    renderSentence();
    G.inputLock = false;
  }

  function showCombo(reset = false) {
    if (reset || G.streak < 2) {
      combo1El.classList.remove('on');
      return;
    }
    combo1El.innerHTML = `${G.streak} <b>HIT</b>`;
    combo1El.classList.add('on');
  }

  /* ---------------- 出招（三档，视觉各不相同） ---------------- */
  async function attackSequence(tier, dmg) {
    const p1 = G.p1, p2 = G.p2;

    if (tier === 2) {
      /* 困难题：超必杀「超能力球」——蓄力光环 + 飞行弹道 + 紫色爆发 + 全屏闪白 */
      G.state = 'attack';
      p1.play('special');
      SFX.charge();
      announce('PSYCHO BALL', { small: true, hold: 780 });
      chargeFx(p1.x + 40, p1.ground - 150);
      await sleep(470);
      SFX.release();
      flash(0.25);
      const from = p1.handWorld(true);
      const target = [p2.x - 30, p2.ground - 150];
      await new Promise(res => { launchOrb(from, target, 330, res); });
      impactHit(target[0], target[1], 2.2, 'cool');
      burst(target[0], target[1], 1.5, 'warm');
      p2.flash();
      applyDamage(dmg, 2);
      p2.play('hitBig');
      p2.knock(15);
      SFX.hit(1.6);
      shake(2);
      flash(0.62);
      dmgPopup(target[0], target[1] - 34, '-' + dmg, '#d9a6ff', 40);
      moveLabel(p1.x + 70, p1.ground - 250, '超必杀·超能力球', '#d9a6ff');
      await sleep(560);
    } else if (tier === 1) {
      /* 中等题：重击「凤凰脚」——中距离突进 + 速度线 + 橙色冲击 */
      const dashX = p2.x - 214;
      p1.play('walkIn');
      SFX.step();
      dust(p1.x, p1.ground, 6);
      await tw(p1, 'x', dashX, 140, 'out');
      p1.play('kick');
      SFX.swing();
      await sleep(p1.hitTime('kick'));
      const hp = p1.pointWorld('footF');
      p2.flash();
      impactHit(hp[0], hp[1], 1.45);
      applyDamage(dmg, 1);
      p2.play('hitBig');
      p2.knock(9);
      SFX.hit(1.35);
      shake(1.35);
      flash(0.3);
      dmgPopup(hp[0], hp[1] - 26, '-' + dmg, '#ffd24a', 32);
      speedLines(hp[0] + 18, hp[1], 1, 1.2);
      moveLabel(p1.x + 46, p1.ground - 236, '凤凰脚', '#ffd24a');
      await sleep(360);
      p1.play('walkIn');
      dust(p1.x, p1.ground, 5);
      await tw(p1, 'x', p1.x0, 240, 'inOut');
    } else {
      /* 简单题：轻击「掌打」——短促突进 + 小火花，无花哨特效 */
      const dashX = p2.x - 204;
      p1.play('walkIn');
      SFX.step();
      dust(p1.x, p1.ground, 4);
      await tw(p1, 'x', dashX, 130, 'out');
      p1.play('jab');
      SFX.whoosh();
      await sleep(p1.hitTime('jab'));
      const hp = p1.pointWorld('handF');
      p2.flash();
      impactHit(hp[0], hp[1], 0.85);
      applyDamage(dmg, 0);
      p2.play('hit');
      p2.knock(5);
      SFX.hit(0.95);
      shake(0.7);
      dmgPopup(hp[0], hp[1] - 24, '-' + dmg, '#ffffff', 26);
      moveLabel(p1.x + 40, p1.ground - 228, '掌打', '#ffffff');
      await sleep(300);
      p1.play('walkIn');
      dust(p1.x, p1.ground, 3);
      await tw(p1, 'x', p1.x0, 230, 'inOut');
    }
  }

  /* 出招名（小字飘出） */
  function moveLabel(x, y, text, color) {
    const el = document.createElementNS(NS, 'text');
    el.textContent = text;
    el.setAttribute('x', x); el.setAttribute('y', y);
    el.setAttribute('text-anchor', 'middle');
    el.setAttribute('font-family', 'Impact, "Arial Black", sans-serif');
    el.setAttribute('font-size', '22');
    el.setAttribute('font-style', 'italic');
    el.setAttribute('letter-spacing', '1');
    el.setAttribute('fill', color);
    el.setAttribute('stroke', '#22060a');
    el.setAttribute('stroke-width', '3');
    el.setAttribute('paint-order', 'stroke');
    fxLayer.appendChild(el);
    addParticle({ el, x, y, vx: 0, vy: -1.1, life: 720, t: 0, r: 1, noPos: true });
  }

  /* 蓄力光环 */
  function chargeFx(x, y) {
    for (let i = 0; i < 3; i++) {
      const el = document.createElementNS(NS, 'circle');
      el.setAttribute('fill', 'none');
      el.setAttribute('stroke', '#b98cff');
      el.setAttribute('cx', x); el.setAttribute('cy', y);
      el.setAttribute('r', 66 + i * 12);
      el.setAttribute('opacity', .0);
      el.setAttribute('filter', 'url(#fGlow)');
      fxLayer.appendChild(el);
      setTimeout(() => el.remove(), 620);
      el.animate([{ opacity: 0, r: 70 - 18 }, { opacity: .85, offset: .6 }, { opacity: 0, r: 26 }],
        { duration: 520 + i * 60, delay: i * 60, easing: 'ease-in', fill: 'forwards' });
    }
  }

  /* 地面尘土 */
  function dust(x, y, n) {
    for (let i = 0; i < n; i++) {
      const el = document.createElementNS(NS, 'circle');
      el.setAttribute('fill', 'rgba(255,214,160,.5)');
      el.setAttribute('cx', x + (Math.random() - .5) * 30);
      el.setAttribute('cy', y - 2);
      el.setAttribute('r', 3 + Math.random() * 4);
      fxLayer.appendChild(el);
      addParticle({
        el, x: x + (Math.random() - .5) * 30, y: y - 2,
        vx: (Math.random() - .5) * 2.2, vy: -Math.random() * 1.4,
        g: 0.03, r: +(3 + Math.random() * 4), life: 380 + Math.random() * 200, t: 0, noPos: false
      });
    }
  }

  function impactHit(x, y, power, kind = 'warm') {
    if (kind === 'cool') {
      burst(x, y, power, 'cool');
      burst(x, y, power * .8, 'warm');
    } else {
      burst(x, y, power, 'warm');
      burst(x, y, power * .55, 'cool');
    }
  }

  function applyDamage(dmg, tier) {
    G.hp2 = Math.max(0, G.hp2 - dmg);
    syncHP();
    if (G.hp2 <= 0) timerBox.classList.remove('warn');
  }

  /* ---------------- KO / 回合 ---------------- */
  async function doKO(winner) {
    G.state = 'roundEnd';
    G.inputLock = true;
    const loser = winner === 1 ? G.p2 : G.p1;
    loser.play('ko');
    SFX.ko();
    announce('K.O.', { hold: 1500 });
    shake(2);
    flash(0.8);
    impactHit(loser.x - 20 * (winner === 1 ? 1 : -1), loser.ground - 130, 2);
    await sleep(700);
    const winr = winner === 1 ? G.p1 : G.p2;
    winr.play('victory');
    await sleep(1100);
    await finishRound(winner);
  }

  async function onTimeUp() {
    if (G.state !== 'fight') return;
    G.state = 'roundEnd';
    G.inputLock = true;
    SFX.timeup();
    announce('TIME UP', { hold: 1300 });
    shake(1);
    await sleep(900);
    const winner = G.hp1 === G.hp2 ? 0 : (G.hp1 > G.hp2 ? 1 : 2);
    if (winner) {
      const winr = winner === 1 ? G.p1 : G.p2;
      const loser = winner === 1 ? G.p2 : G.p1;
      loser.play('hitBig');
      winr.play('victory');
    }
    await sleep(900);
    await finishRound(winner);
  }

  async function finishRound(winner) {
    if (winner === 1) G.wins1++;
    if (winner === 2) G.wins2++;
    paintPips();
    await sleep(400);
    if (G.wins1 >= 2 || G.wins2 >= 2) return endMatch(G.wins1 >= 2 ? 1 : 2);
    G.round++;
    await startRound(G.round, true);
  }

  function paintPips() {
    const map = [
      ['#pip1a', '#pip1b', G.wins1, 'p1win'],
      ['#pip2a', '#pip2b', G.wins2, 'p2win']
    ];
    map.forEach(([a, b, n, cls]) => {
      [a, b].forEach((sel, i) => {
        const el = $(sel);
        el.className = 'pip' + (i < n ? ' ' + cls : '');
      });
    });
  }

  function resetFighters() {
    G.p1.x = 300; G.p2.x = 700;
    G.p1.offX = 0; G.p1.offVX = 0; G.p1.anim = null; G.p1.animT = 0;
    G.p2.offX = 0; G.p2.offVX = 0; G.p2.anim = null; G.p2.animT = 0;
    G.p1.bodyRot = 0; G.p2.bodyRot = 0;
    G.p1.g.style.filter = ''; G.p2.g.style.filter = '';
    G.p1.play('idle'); G.p2.play('idle');
  }

  /* ---------------- 回合开场 ---------------- */
  async function startRound(n, fast) {
    G.state = 'intro';
    G.inputLock = true;
    G.timer = 99; G.timerAcc = 0;
    timerEl.textContent = '99';
    timerBox.classList.remove('warn');
    G.hp1 = MAXHP; G.hp2 = MAXHP;
    syncHP();
    resetFighters();
    $('#statRound').textContent = n;
    showCombo(true);

    quizEl.classList.add('locked');

    if (!fast) {
      // 开场：幕布拉开 + 双方登场
      const curtain = $('#curtain');
      curtain.classList.remove('open');
      $('#vsBadge').classList.remove('on');
      await sleep(450);
      curtain.classList.add('open');
      $('#vsBadge').classList.add('on');
      SFX.bell();
      SFX.say('The King of Questions');
      G.p1.x = 180; G.p2.x = 820;
      await tw(G.p1, 'x', 300, 620, 'out');
      await sleep(120);
      await tw(G.p2, 'x', 700, 620, 'out');
      await sleep(260);
      $('#vsBadge').classList.remove('on');
    }

    announce(`ROUND ${n}`, { hold: 780 });
    await sleep(560);
    SFX.bell();
    SFX.say('Ready');
    announce('READY?', { hold: 620 });
    await sleep(620);

    announce('FIGHT!', { hold: 820 });
    SFX.gong();
    SFX.say('Fight!', { rate: 0.8, pitch: 0.7 });
    flash(0.75);
    shake(2.2);
    burst(500, 210, 1.6, 'warm');
    await sleep(520);

    quizEl.classList.remove('locked');
    G.state = 'fight';
    G.inputLock = false;
    if (G.q) renderQuestion(); else nextQuestion();
  }

  /* ---------------- 比赛结束 ---------------- */
  async function endMatch(winner, reason) {
    G.state = 'matchEnd';
    G.inputLock = true;
    const clear = reason === 'clear';
    const win = winner === 1 ? G.p1 : G.p2;
    win.play('victory');
    if (clear) {
      announce('ALL CLEAR', { hold: 2600 });
      SFX.say('All clear!', { rate: .86 });
    } else {
      announce(winner === 1 ? 'YOU WIN' : 'YOU LOSE', { hold: 2600 });
      SFX.say(winner === 1 ? 'You win!' : 'You lose', { rate: .8 });
    }
    await sleep(1400);

    const acc = G.answered ? Math.round(G.correct / G.answered * 100) : 0;
    ovCard.innerHTML = `
      <div class="ovTitle">${clear ? 'ALL CLEAR' : (winner === 1 ? 'YOU WIN' : 'YOU LOSE')}</div>
      <div class="matchResult">${clear
        ? `选中的题已全部练完 · 共 ${G.log.length} 题，无重复出题`
        : `${winner === 1 ? '麻宫雅典娜 胜利' : '不知火舞 胜利'} · 比分 ${G.wins1} : ${G.wins2}`}</div>
      <div class="scoreLine">
        <div>答题 <span>${G.answered}</span></div>
        <div>正确 <span>${G.correct}</span></div>
        <div>正确率 <span>${acc}%</span></div>
        <div>最高连击 <span>${G.bestStreak}</span></div>
      </div>
      <div class="rvHead">
        <span class="rvTitle">刚练过的句子</span>
        <span class="rvCount" id="rvCount"></span>
        <button class="rvFilter" id="rvFilter">只看收藏</button>
      </div>
      <ul class="rvList" id="rvList"></ul>
      <button class="startBtn" id="againBtn">AGAIN</button>
      <div class="ovFoot">题库：托福 Build a Sentence · 共 ${BANK.length} 题 · 收藏保存在本机浏览器</div>
    `;

    let onlyFav = false;
    const listEl = $('#rvList');
    const countEl = $('#rvCount');
    const filterBtn = $('#rvFilter');

    const drawReview = () => {
      const isFav = (e) => FAV.has(QIDX.get(e.q));
      const rows = G.log.filter(e => !onlyFav || isFav(e)).slice().reverse();
      countEl.textContent = `共 ${G.log.length} 句 · 已收藏 ${G.log.filter(isFav).length}`;
      filterBtn.classList.toggle('on', onlyFav);
      filterBtn.textContent = onlyFav ? '显示全部' : '只看收藏';
      if (!rows.length) {
        listEl.innerHTML = `<li class="rvEmpty">${onlyFav ? '还没有收藏的句子，点 ☆ 收藏喜欢的题目' : '暂无记录'}</li>`;
        return;
      }
      listEl.innerHTML = rows.map(e => {
        const fav = isFav(e);
        const ctx = (e.q.p.split('\n')[0] || '').trim();
        const multi = e.q.p.split('\n').length > 1;
        const h = e.hints || 0;
        const hCls = h >= 2 ? ' hint2' : (h === 1 ? ' hint1' : '');
        return `<li class="rv${fav ? ' faved' : ''}${hCls}">
          <button class="rvFav" data-k="${QIDX.get(e.q)}" title="${fav ? '取消收藏' : '收藏这句'}">${fav ? '★' : '☆'}</button>
          <div class="rvBody">
            <div class="rvMeta">
              <span class="rvLv l${e.lvl}">${'★'.repeat(e.lvl)}</span>
              <span class="rvNo">第 ${e.no} 题</span>
              <span class="rvRes ${e.wrong ? 'mis' : 'ok'}">${e.wrong ? `错 ${e.wrong} 次后命中` : '一次命中'}</span>
              ${h ? `<span class="rvHint">提示 ${h} 次</span>` : ''}
            </div>
            ${multi && ctx ? `<div class="rvCtx">${esc(ctx)}</div>` : ''}
            <div class="rvAns">${esc(e.q.a)}</div>
          </div>
        </li>`;
      }).join('');

      listEl.querySelectorAll('.rvFav').forEach(btn => {
        btn.addEventListener('click', () => {
          const k = Number(btn.dataset.k);
          if (FAV.has(k)) FAV.delete(k); else FAV.add(k);
          saveFav();
          SFX.click();
          drawReview();
        });
      });
    };
    drawReview();
    filterBtn.addEventListener('click', () => { onlyFav = !onlyFav; SFX.click(); drawReview(); });

    overlay.classList.remove('hide');
    $('#againBtn').addEventListener('click', () => {
      overlay.classList.add('hide');
      resetMatch();
    });
  }

  function resetMatch() {
    G.round = 1; G.wins1 = 0; G.wins2 = 0;
    G.streak = 0; G.bestStreak = 0; G.answered = 0; G.correct = 0;
    G.q = null; G.qNo = 0; G.timer = 99;
    G.log = []; G.cur = null;
    G.queue = []; G.qi = 0;                    // 重开时重新组题，避免继承已练完的队列
    paintPips();
    updateStats();
    startRound(1, false);
  }

  /* ---------------- 交互绑定 ---------------- */
  if (btnAttack) btnAttack.addEventListener('click', () => submitAnswer());
  if (btnClear) btnClear.addEventListener('click', () => clearAll());
  if (btnPeek) btnPeek.addEventListener('click', () => peekAnswer());
  if (btnHint) btnHint.addEventListener('click', () => useHint());
  $('#btnSound').addEventListener('click', (e) => {
    const m = SFX.toggleMute();
    G.soundOn = !m;
    e.currentTarget.textContent = m ? '🔇 静音' : '🔊 音效';
    if (!m) SFX.click();
  });

  document.addEventListener('pointerdown', () => SFX.unlock(), { once: true });

  $('#startBtn').addEventListener('click', () => {
    SFX.unlock();
    SFX.bgmStart();
    overlay.classList.add('hide');
    startRound(1, false);
  });

  /* ---------------- 启动 ---------------- */
  /* 初始界面：选择题库（全部 / 收藏 / 各分类，多选取并集） */
  const modeAllBtn = $('#modeAll'), modeFavBtn = $('#modeFav'), modeTip = $('#modeTip');
  const catsBox = $('#ovCats');
  const catToggle = $('#catToggle');
  let catsOpen = false;
  const CAT_LABEL = { '__none': '未分类' };

  if (catsBox) {
    catsBox.innerHTML = [...CAT_MAP.entries()].map(([k, arr]) =>
      `<button class="cat" data-k="${esc(k)}">${esc(CAT_LABEL[k] || k)}<b>${arr.length}</b></button>`
    ).join('');
    catsBox.querySelectorAll('.cat').forEach(btn => {
      btn.addEventListener('click', () => { togglePick(btn.dataset.k); SFX.click(); });
    });
    if (catToggle) catToggle.addEventListener('click', () => {
      catsOpen = !catsOpen;
      SFX.click();
      refreshModes();
    });
  }

  function togglePick(k) {
    if (k === '__all') {
      G.picks = new Set(['__all']);
    } else {
      G.picks.delete('__all');
      if (G.picks.has(k)) G.picks.delete(k); else G.picks.add(k);
      if (!G.picks.size) G.picks.add('__all');
    }
    refreshModes();
  }

  function refreshModes() {
    const n = favIdx().length;
    if (!n) G.picks.delete('__fav');
    if (!G.picks.size) G.picks.add('__all');
    $('#cntAll').textContent = `${BANK.length} 题`;
    $('#cntFav').textContent = `${n} 题`;
    modeFavBtn.disabled = n === 0;
    modeAllBtn.classList.toggle('on', G.picks.has('__all'));
    modeFavBtn.classList.toggle('on', G.picks.has('__fav'));
    if (catsBox) {
      catsBox.classList.toggle('open', catsOpen);
      catsBox.querySelectorAll('.cat').forEach(b => b.classList.toggle('on', G.picks.has(b.dataset.k)));
    }
    if (catToggle) {
      const nSel = [...G.picks].filter(k => k !== '__all' && k !== '__fav').length;
      catToggle.textContent = catsOpen
        ? '收起知识点分类 ▴'
        : (nSel ? `按知识点筛选 · 已选 ${nSel} 个 ▾` : `按知识点筛选 · ${CAT_MAP.size} 类 ▾`);
      catToggle.classList.toggle('on', catsOpen || nSel > 0);
    }

    const pool = sourceIdx();
    if (G.picks.has('__all')) {
      modeTip.textContent = n === 0
        ? `全部 ${BANK.length} 题随机出题。（收藏夹为空：打完一局可在结算页 ☆ 收藏）`
        : `全部 ${BANK.length} 题随机出题。`;
    } else {
      const names = [...G.picks].map(k => k === '__fav' ? `收藏(${n})` : (CAT_LABEL[k] || k));
      modeTip.textContent = `已选 ${pool.length} 题：${names.join(' + ')}（并集出题）`;
    }
  }
  if (modeAllBtn) {
    modeAllBtn.addEventListener('click', () => { togglePick('__all'); SFX.click(); });
    modeFavBtn.addEventListener('click', () => {
      if (!favIdx().length) return;
      togglePick('__fav'); SFX.click();
    });
    refreshModes();
  }

  paintPips();
  syncHP();
  requestAnimationFrame(loop);
})();
