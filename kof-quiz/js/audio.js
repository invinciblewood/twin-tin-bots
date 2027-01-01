/* ============================================================
   音效引擎 —— 全部用 WebAudio 实时合成，无外部资源
   ============================================================ */
const SFX = (() => {
  let ctx = null, master = null, sfxGain = null, bgmGain = null;
  let muted = false, unlocked = false;
  let noiseBuf = null;
  let bgmOn = false, bgmStep = 0, bgmNext = 0, bgmTimer = null;

  function init() {
    if (ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0.85;
    master.connect(ctx.destination);

    sfxGain = ctx.createGain();
    sfxGain.gain.value = 1;
    sfxGain.connect(master);

    bgmGain = ctx.createGain();
    bgmGain.gain.value = 0.0;
    bgmGain.connect(master);

    // 噪声缓冲
    const len = ctx.sampleRate * 1.2;
    noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  }

  function unlock() {
    init();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume();
    unlocked = true;
  }

  const now = () => ctx.currentTime;

  function tone(o) {
    if (!ctx || muted) return;
    const t0 = now() + (o.delay || 0);
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(Math.max(20, o.f0), t0);
    if (o.f1 != null) {
      if (o.curve === 'exp') osc.frequency.exponentialRampToValueAtTime(Math.max(20, o.f1), t0 + o.dur);
      else osc.frequency.linearRampToValueAtTime(Math.max(20, o.f1), t0 + o.dur);
    }
    const peak = o.gain == null ? 0.25 : o.gain;
    const a = o.attack == null ? 0.006 : o.attack;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peak, t0 + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + o.dur);
    let node = osc;
    if (o.lp) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.setValueAtTime(o.lp, t0);
      node.connect(f); node = f;
    }
    node.connect(g); g.connect(o.bus || sfxGain);
    osc.start(t0); osc.stop(t0 + o.dur + 0.05);
  }

  function noise(o) {
    if (!ctx || muted || !noiseBuf) return;
    const t0 = now() + (o.delay || 0);
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    const bp = ctx.createBiquadFilter();
    bp.type = o.ftype || 'bandpass';
    bp.Q.value = o.q == null ? 1.2 : o.q;
    bp.frequency.setValueAtTime(o.f0, t0);
    if (o.f1 != null) bp.frequency.exponentialRampToValueAtTime(Math.max(60, o.f1), t0 + o.dur);
    const g = ctx.createGain();
    const peak = o.gain == null ? 0.3 : o.gain;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peak, t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + o.dur);
    src.connect(bp); bp.connect(g); g.connect(o.bus || sfxGain);
    src.start(t0); src.stop(t0 + o.dur + 0.05);
  }

  /* ---------- 招式音效 ---------- */
  const api = {
    unlock,
    get muted() { return muted; },
    toggleMute() {
      muted = !muted;
      if (master) master.gain.value = muted ? 0 : 0.85;
      return muted;
    },

    whoosh() {
      noise({ ftype: 'bandpass', f0: 1400, f1: 320, dur: 0.19, gain: 0.16, q: 2.4 });
    },
    swing() {
      noise({ ftype: 'bandpass', f0: 2600, f1: 500, dur: 0.24, gain: 0.14, q: 3 });
    },
    hit(power = 1) {
      const p = Math.min(1.6, power);
      noise({ ftype: 'lowpass', f0: 1800 * p, f1: 220, dur: 0.16, gain: 0.26 * p, q: 0.9 });
      tone({ type: 'sine', f0: 190, f1: 52, dur: 0.22, gain: 0.42 * p, curve: 'exp' });
      tone({ type: 'square', f0: 330, f1: 120, dur: 0.08, gain: 0.10 * p, curve: 'exp' });
      if (p > 1.1) {
        tone({ type: 'sawtooth', f0: 90, f1: 40, dur: 0.42, gain: 0.22, curve: 'exp' });
        noise({ ftype: 'highpass', f0: 4000, dur: 0.28, gain: 0.12 });
      }
    },
    block() {
      tone({ type: 'square', f0: 1500, f1: 900, dur: 0.09, gain: 0.10, curve: 'exp' });
      noise({ ftype: 'highpass', f0: 2600, dur: 0.12, gain: 0.15 });
      tone({ type: 'triangle', f0: 400, f1: 260, dur: 0.16, gain: 0.12, curve: 'exp' });
    },
    charge() {
      tone({ type: 'sawtooth', f0: 150, f1: 900, dur: 0.55, gain: 0.13, attack: 0.12, curve: 'exp', lp: 3600 });
      tone({ type: 'square', f0: 300, f1: 1800, dur: 0.55, gain: 0.05, attack: 0.14, curve: 'exp' });
      noise({ ftype: 'bandpass', f0: 600, f1: 4200, dur: 0.55, gain: 0.10, q: 4 });
    },
    release() {
      tone({ type: 'sawtooth', f0: 1200, f1: 180, dur: 0.42, gain: 0.22, curve: 'exp', lp: 5000 });
      noise({ ftype: 'bandpass', f0: 3000, f1: 400, dur: 0.45, gain: 0.20, q: 1.4 });
    },
    fan() {
      noise({ ftype: 'bandpass', f0: 900, f1: 3600, dur: 0.22, gain: 0.16, q: 1.6 });
      tone({ type: 'triangle', f0: 700, f1: 1500, dur: 0.18, gain: 0.10 });
    },
    dodge() {
      noise({ ftype: 'bandpass', f0: 500, f1: 1800, dur: 0.2, gain: 0.08, q: 2 });
    },
    correct() {
      const seq = [784, 988, 1319];
      seq.forEach((f, i) => tone({ type: 'triangle', f0: f, dur: 0.18, gain: 0.16, delay: i * 0.055 }));
      tone({ type: 'sine', f0: 2093, dur: 0.3, gain: 0.08, delay: 0.16 });
    },
    wrong() {
      tone({ type: 'square', f0: 260, f1: 130, dur: 0.18, gain: 0.14, curve: 'exp' });
      tone({ type: 'square', f0: 200, f1: 100, dur: 0.24, gain: 0.12, curve: 'exp', delay: 0.09 });
    },
    click() {
      tone({ type: 'square', f0: 880, f1: 620, dur: 0.045, gain: 0.07 });
    },
    bell() { // READY
      tone({ type: 'sine', f0: 1320, dur: 0.9, gain: 0.14, attack: 0.005 });
      tone({ type: 'sine', f0: 1980, dur: 0.7, gain: 0.07, attack: 0.005 });
      tone({ type: 'sine', f0: 2640, dur: 0.55, gain: 0.04, attack: 0.005 });
    },
    gong() {
      tone({ type: 'sine', f0: 110, f1: 70, dur: 1.6, gain: 0.3, curve: 'exp' });
      tone({ type: 'sine', f0: 220, dur: 1.2, gain: 0.1 });
      noise({ ftype: 'lowpass', f0: 900, f1: 120, dur: 0.9, gain: 0.14 });
    },
    ko() {
      tone({ type: 'sine', f0: 200, f1: 40, dur: 1.3, gain: 0.4, curve: 'exp' });
      tone({ type: 'sawtooth', f0: 150, f1: 45, dur: 1.0, gain: 0.16, curve: 'exp', lp: 900 });
      noise({ ftype: 'lowpass', f0: 2400, f1: 100, dur: 1.1, gain: 0.24 });
    },
    timeup() {
      tone({ type: 'square', f0: 620, dur: 0.16, gain: 0.12 });
      tone({ type: 'square', f0: 620, dur: 0.16, gain: 0.12, delay: 0.24 });
      tone({ type: 'square', f0: 420, dur: 0.4, gain: 0.14, delay: 0.48 });
    },
    step() {
      noise({ ftype: 'lowpass', f0: 400, f1: 120, dur: 0.09, gain: 0.08 });
    },

    /* 播报员（浏览器语音合成，不可用时静默） */
    say(text, opts = {}) {
      if (muted) return;
      try {
        if (!window.speechSynthesis) return;
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'en-US';
        u.rate = opts.rate || 0.86;
        u.pitch = opts.pitch || 0.55;
        u.volume = 0.95;
        const vs = window.speechSynthesis.getVoices().filter(v => /en/i.test(v.lang));
        const pick = vs.find(v => /male|david|alex|daniel|google us/i.test(v.name)) || vs[0];
        if (pick) u.voice = pick;
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(u);
      } catch (e) { /* noop */ }
    },

    /* ---------- BGM ---------- */
    bgmStart() {
      init(); if (!ctx) return;
      bgmOn = true;
      bgmGain.gain.cancelScheduledValues(now());
      bgmGain.gain.setValueAtTime(bgmGain.gain.value, now());
      bgmGain.gain.linearRampToValueAtTime(muted ? 0 : 0.5, now() + 1.2);
      bgmStep = 0; bgmNext = now() + 0.06;
      if (bgmTimer) clearInterval(bgmTimer);
      bgmTimer = setInterval(bgmSched, 32);
    },
    bgmStop() {
      bgmOn = false;
      if (bgmGain) bgmGain.gain.linearRampToValueAtTime(0, now() + 0.4);
      if (bgmTimer) { clearInterval(bgmTimer); bgmTimer = null; }
    }
  };

  /* 简单街机风 8-bit 循环 */
  const BASS = [55, 55, 82.4, 55, 61.7, 61.7, 92.5, 61.7, 55, 55, 82.4, 73.4, 65.4, 65.4, 98, 73.4];
  const ARP  = [440, 523, 659, 523, 494, 587, 740, 587, 440, 523, 659, 784, 392, 494, 587, 494];
  const STEP = 0.132;

  function bgmSched() {
    if (!ctx || !bgmOn) return;
    while (bgmNext < ctx.currentTime + 0.16) {
      const s = bgmStep % 16;
      const t = bgmNext;
      const g = bgmGain;
      // bass
      if (s % 2 === 0) playAt(BASS[s], t, 0.14, 'square', 0.055, g, 420);
      // arp
      playAt(ARP[s], t, 0.09, 'triangle', 0.022, g, 5200);
      // hats
      if (s % 4 === 2) noiseAt(t, 0.045, 0.03, g);
      if (s % 8 === 0) noiseAt(t, 0.09, 0.05, g);
      bgmStep++;
      bgmNext += STEP;
    }
  }

  function playAt(freq, t, dur, type, gain, bus, lp) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    let n = osc;
    if (lp) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass'; f.frequency.setValueAtTime(lp, t);
      osc.connect(f); n = f;
    }
    n.connect(g); g.connect(bus);
    osc.start(t); osc.stop(t + dur + 0.02);
  }

  function noiseAt(t, dur, gain, bus) {
    if (!noiseBuf) return;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 6500;
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(hp); hp.connect(g); g.connect(bus);
    src.start(t); src.stop(t + dur + 0.02);
  }

  return api;
})();
