/* ============================================================
   fighters.js —— 立绘驱动的 2D 角色
   用雅典娜 / 不知火舞 的插画（待机 + 出招）配合位移、倾斜、
   挤压拉伸与换图来还原街机打击动感。
   ============================================================ */
const FFIGHT = (() => {
  const NS = 'http://www.w3.org/2000/svg';

  // 立绘资源与宽高比（若提供 window.ART_DATA 则改用内嵌 base64，便于单页发布）
  const D = (typeof window !== 'undefined' && window.ART_DATA) || {};
  const src = (k, w, f) => (D[k] && D[k][w]) || f;
  const ART = {
    athena: {
      idle: src('athena', 'idle', 'assets/athena_idle.png'), arI: 640 / 1134,
      atk: src('athena', 'atk', 'assets/athena_atk.png'), arA: 640 / 945,
      h: 300
    },
    mai: {
      idle: src('mai', 'idle', 'assets/mai_idle.png'), arI: 640 / 966,
      atk: src('mai', 'atk', 'assets/mai_atk.png'), arA: 640 / 802,
      h: 292
    }
  };

  /* 姿势参数：x/y 位移、rot 倾斜、sx/sy 挤压、img 换图(0 待机 / 1 出招) */
  const B = { x: 0, y: 0, rot: 0, sx: 1, sy: 1, img: 0 };
  const P = (o) => Object.assign({}, B, o);

  const EASE = {
    linear: t => t,
    in: t => t * t * t,
    out: t => 1 - Math.pow(1 - t, 3),
    inOut: t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2,
    outBack: t => { const c1 = 2.2, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); }
  };

  const toFrames = (list) => list.map(f => ({ t: f.t, p: P(f.p), e: f.e || 'inOut' }));

  const ANIMS = {
    /* 轻击：冲刺 + 换出招立绘 */
    jab: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 70, p: { x: -10, rot: 3, sy: 0.97 }, e: 'out' },
        { t: 150, p: { x: 58, rot: -6, sx: 1.06, sy: 0.95, img: 1 }, e: 'in' },
        { t: 250, p: { x: 52, rot: -5, sx: 1.04, sy: 0.97, img: 1 }, e: 'linear' },
        { t: 470, p: {} }
      ]), hitAt: 150, dur: 470
    },
    /* 重击：大幅前冲 + 上扬 */
    kick: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 130, p: { x: -14, rot: 5, sy: 0.95 }, e: 'out' },
        { t: 265, p: { x: 86, y: -16, rot: -8, sx: 1.1, sy: 0.93, img: 1 }, e: 'in' },
        { t: 400, p: { x: 80, y: -10, rot: -7, sx: 1.06, sy: 0.96, img: 1 }, e: 'linear' },
        { t: 660, p: {} }
      ]), hitAt: 265, dur: 660
    },
    /* 超必杀：蓄力抖动 → 释放 */
    special: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 300, p: { x: -14, rot: 2, sy: 0.97 }, e: 'out' },
        { t: 380, p: { x: -10, rot: -2, sy: 1.03 }, e: 'linear' },
        { t: 460, p: { x: 16, rot: -4, sx: 1.05, sy: 0.96, img: 1 }, e: 'in' },
        { t: 860, p: { x: 12, rot: -3, sx: 1.03, sy: 0.98, img: 1 }, e: 'linear' },
        { t: 1120, p: {} }
      ]), hitAt: 460, dur: 1120
    },
    fan: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 130, p: { x: -12, rot: 4 }, e: 'out' },
        { t: 250, p: { x: 40, rot: -5, sx: 1.05, img: 1 }, e: 'in' },
        { t: 420, p: { x: 36, rot: -4, img: 1 }, e: 'linear' },
        { t: 660, p: {} }
      ]), hitAt: 250, dur: 660
    },
    hit: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 55, p: { x: -24, rot: 7, sy: 0.97 }, e: 'out' },
        { t: 210, p: { x: -18, rot: 5, sy: 0.99 }, e: 'linear' },
        { t: 400, p: {} }
      ]), dur: 400
    },
    hitBig: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 60, p: { x: -48, rot: 13, y: -6, sy: 0.96 }, e: 'out' },
        { t: 300, p: { x: -34, rot: 9, sy: 0.99 }, e: 'linear' },
        { t: 560, p: {} }
      ]), dur: 560
    },
    guard: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 70, p: { x: -14, rot: 5, sx: 0.98 }, e: 'outBack' },
        { t: 330, p: { x: -10, rot: 4 }, e: 'linear' },
        { t: 520, p: {} }
      ]), dur: 520
    },
    taunt: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 180, p: { x: 6, rot: -3, sy: 1.02 }, e: 'outBack' },
        { t: 700, p: { x: 4, rot: -2 }, e: 'linear' },
        { t: 900, p: {} }
      ]), dur: 900
    },
    victory: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 240, p: { y: -18, rot: -2, sy: 1.02 }, e: 'outBack' },
        { t: 1500, p: { y: -12, rot: -1 }, e: 'linear' }
      ]), dur: 1500
    },
    ko: {
      frames: toFrames([
        { t: 0, p: {} },
        { t: 90, p: { x: -30, rot: 10, y: -6 }, e: 'out' },
        { t: 300, p: { x: 30, rot: -38, y: -26 }, e: 'in' },
        { t: 620, p: { x: 70, rot: -78, y: 8, sy: 0.98 }, e: 'out' },
        { t: 1400, p: { x: 70, rot: -78, y: 8, sy: 0.98 }, e: 'linear' }
      ]), dur: 1400
    },
    walkIn: {
      frames: toFrames([
        { t: 0, p: { x: -12, rot: 3 } },
        { t: 200, p: { x: 12, rot: -3 } },
        { t: 400, p: {} }
      ]), dur: 400
    }
  };

  const FIST = '';

  class Fighter {
    constructor(cfg) {
      this.x0 = cfg.x;
      this.x = cfg.x;
      this.ground = cfg.ground || 372;
      this.facing = cfg.facing;
      this.kind = cfg.kind;
      this.art = ART[cfg.kind];
      this.layer = cfg.layer;
      this.shadowEl = cfg.shadow;
      this.offX = 0; this.offVX = 0;
      this.anim = null; this.animName = 'idle'; this.animT = 0;
      this.tick = Math.random() * 900;
      this.bodyRot = 0;
      this.pose = P({});
      this.build();
    }

    build() {
      const g = this.g = document.createElementNS(NS, 'g');
      const a = this.art;
      const w = a.h * a.arI;
      this.img = document.createElementNS(NS, 'image');
      this.img.setAttribute('href', a.idle);
      this.img.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', a.idle);
      this.img.setAttribute('x', (-w / 2).toFixed(1));
      this.img.setAttribute('y', (-a.h).toFixed(1));
      this.img.setAttribute('width', w.toFixed(1));
      this.img.setAttribute('height', a.h);
      this.img.setAttribute('preserveAspectRatio', 'xMidYMax meet');
      this.img.style.pointerEvents = 'none';
      g.appendChild(this.img);
      this.layer.appendChild(g);
      this.curImg = 0;
      this.setTransform();
    }

    play(name) {
      const a = ANIMS[name];
      if (!a) return 0;
      this.anim = a; this.animName = name; this.animT = 0;
      return a.dur;
    }
    get busy() { return !!this.anim; }
    hitTime(name) { return ANIMS[name] ? ANIMS[name].hitAt || 0 : 0; }

    sample(dt) {
      this.tick += dt;
      if (this.anim) {
        this.animT += dt;
        if (this.animT >= this.anim.dur) { this.anim = null; this.animName = 'idle'; }
      }

      let po;
      if (this.anim) {
        const fr = this.anim.frames;
        let i = 0;
        while (i < fr.length - 2 && this.animT > fr[i + 1].t) i++;
        const a = fr[i], b = fr[i + 1] || a;
        const span = Math.max(1, b.t - a.t);
        let k = Math.min(1, Math.max(0, (this.animT - a.t) / span));
        k = (EASE[b.e] || EASE.inOut)(k);
        po = {};
        for (const key in a.p) po[key] = a.p[key] + (b.p[key] - a.p[key]) * k;
      } else {
        // 待机呼吸 / 前后晃动
        const s = Math.sin(this.tick / 520), s2 = Math.sin(this.tick / 330 + 0.7);
        po = P({
          y: s * 2.6,
          rot: s * 0.8,
          sy: 1 + s * 0.008,
          sx: 1 - s * 0.006,
          img: 0
        });
        po.x = s2 * 0.8;
      }

      // 击退弹簧
      this.offVX += -this.offX * 0.085;
      this.offX += this.offVX;
      this.offVX *= 0.90;
      if (Math.abs(this.offX) < 0.06 && Math.abs(this.offVX) < 0.06) { this.offX = 0; this.offVX = 0; }

      this.pose = po;
      this.bodyRot = po.rot;
      const want = Math.round(po.img);
      if (want !== this.curImg) {
        this.curImg = want;
        const src = want ? this.art.atk : this.art.idle;
        this.img.setAttribute('href', src);
        this.img.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', src);
        const ar = want ? this.art.arA : this.art.arI;
        const w = this.art.h * ar;
        this.img.setAttribute('x', (-w / 2).toFixed(1));
        this.img.setAttribute('width', w.toFixed(1));
      }
      this.setTransform();
    }

    setTransform() {
      const po = this.pose || P({});
      const px = this.x + this.offX + po.x * this.facing;
      const py = this.ground + po.y;
      const rot = po.rot * this.facing;
      this.g.setAttribute('transform',
        `translate(${px.toFixed(2)},${py.toFixed(2)}) rotate(${rot.toFixed(2)}) scale(${(this.facing * po.sx).toFixed(3)},${po.sy.toFixed(3)})`);
      if (this.shadowEl) {
        this.shadowEl.setAttribute('cx', (this.x + this.offX).toFixed(1));
        this.shadowEl.setAttribute('rx', '62');
        this.shadowEl.setAttribute('ry', '11');
      }
    }

    /* 用于特效定位：正面手 / 脚的大致位置（舞台坐标） */
    pointWorld(which) {
      const po = this.pose || P({});
      const f = this.facing;
      const bx = this.x + this.offX + po.x * f;
      if (which === 'footF') return [bx + 62 * f, this.ground - 18];
      if (which === 'footB') return [bx - 40 * f, this.ground - 12];
      if (which === 'handB') return [bx - 34 * f, this.ground - 150];
      return [bx + 76 * f, this.ground - 152];
    }
    handWorld(front = true) { return this.pointWorld(front ? 'handF' : 'handB'); }

    knock(force) { this.offVX += force * this.facing * 0.9; }

    flash() {
      this.g.style.filter = 'brightness(1.7) saturate(1.15)';
      setTimeout(() => { this.g.style.filter = ''; }, 80);
    }
  }

  return { Fighter, ANIMS, ART, RIG: {}, POSE: {} };
})();
