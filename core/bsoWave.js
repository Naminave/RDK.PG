/**
 * Ambient Harmonic Fluid Wave Canvas for RDK.PG Audio / BSO surfaces.
 * Modeled on RDK Hub's GeminiFluidWaveEffect.tsx (ps3_gold palette) with
 * automatic pause under hidden tabs or .rdk-perf-no-anim performance profile.
 */

export class BsoFluidWave {
  constructor(canvasEl) {
    this.canvas = canvasEl;
    this.playing = false;
    this.rafId = 0;
    this.phase = 0;
    this._lastTs = 0;
    this._w = 300;
    this._h = 80;
    this._dpr = 1;
    this._ctx = canvasEl ? canvasEl.getContext('2d') : null;
    this._sizeDirty = true;
    this._themeKey = '';
    this._colors = null;
    this._resizeObs = null;
    if (this.canvas && typeof ResizeObserver === 'function') {
      this._resizeObs = new ResizeObserver((entries) => {
        const entry = entries?.[0];
        if (entry?.contentRect) {
          this._applyDimensions(entry.contentRect.width, entry.contentRect.height);
        } else {
          this._sizeDirty = true;
        }
        if (!this.playing) this.drawStatic();
      });
      this._resizeObs.observe(this.canvas);
    }
  }

  setPlaying(active) {
    const next = Boolean(active);
    if (next === this.playing) return;
    this.playing = next;
    if (next) {
      this._start();
    } else {
      this._stop();
      this.drawStatic();
    }
  }

  _isReducedMotion() {
    if (typeof document !== 'undefined' && document.documentElement.classList.contains('rdk-perf-no-anim')) {
      return true;
    }
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  }

  _applyDimensions(rawW, rawH) {
    if (!this.canvas) return null;
    const w = Math.max(120, Math.floor(rawW || this.canvas.clientWidth || this.canvas.width || 300));
    const h = Math.max(36, Math.floor(rawH || this.canvas.clientHeight || this.canvas.height || 80));
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const tw = Math.floor(w * dpr);
    const th = Math.floor(h * dpr);
    if (this.canvas.width !== tw || this.canvas.height !== th) {
      this.canvas.width = tw;
      this.canvas.height = th;
    }
    const ctx = this._ctx || (this._ctx = this.canvas.getContext('2d'));
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._w = w;
    this._h = h;
    this._dpr = dpr;
    this._sizeDirty = false;
    return { ctx, w, h };
  }

  _syncSize() {
    if (!this.canvas) return null;
    if (!this._sizeDirty && this._ctx) {
      return { ctx: this._ctx, w: this._w, h: this._h };
    }
    return this._applyDimensions(this.canvas.clientWidth, this.canvas.clientHeight);
  }

  _getWaveColors() {
    const root = document.documentElement;
    const key = `${root.dataset.theme || ''}|${root.dataset.palette || ''}|${root.dataset.tone || ''}|${root.style.getPropertyValue('--wave-c1') || ''}`;
    if (this._colors && this._themeKey === key) return this._colors;
    const isLight = root.dataset.theme === 'light';
    const cs = getComputedStyle(root);
    const c1 = cs.getPropertyValue('--wave-c1').trim() || (isLight ? 'rgba(180, 83, 9, 0.16)' : 'rgba(245, 158, 11, 0.22)');
    const c2 = cs.getPropertyValue('--wave-c2').trim() || (isLight ? 'rgba(217, 119, 6, 0.12)' : 'rgba(251, 191, 36, 0.16)');
    const c3 = cs.getPropertyValue('--wave-c3').trim() || (isLight ? 'rgba(245, 158, 11, 0.08)' : 'rgba(253, 230, 138, 0.09)');
    this._colors = [c1, c2, c3];
    this._themeKey = key;
    return this._colors;
  }

  _drawFrame(phase) {
    const info = this._syncSize();
    if (!info) return;
    const { ctx, w, h } = info;
    ctx.clearRect(0, 0, w, h);

    const colors = this._getWaveColors();
    const waves = [
      { amp: h * 0.18, freq: 0.015, speed: 1.0, yBase: h * 0.54, col: colors[0] },
      { amp: h * 0.13, freq: 0.022, speed: -1.35, yBase: h * 0.62, col: colors[1] },
      { amp: h * 0.09, freq: 0.031, speed: 1.8, yBase: h * 0.70, col: colors[2] },
    ];

    for (const wave of waves) {
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let x = 0; x <= w; x += 6) {
        const y = wave.yBase +
          Math.sin(x * wave.freq + phase * wave.speed) * wave.amp +
          Math.cos(x * wave.freq * 0.6 - phase * wave.speed * 0.7) * (wave.amp * 0.45);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fillStyle = wave.col;
      ctx.fill();
    }
  }

  drawStatic() {
    this._drawFrame(0.8);
  }

  _start() {
    if (this._isReducedMotion() || !this.canvas) {
      this.drawStatic();
      return;
    }
    if (this.rafId) return;
    this._lastTs = performance.now();
    const step = (now) => {
      if (!this.playing) {
        this.rafId = 0;
        return;
      }
      if (!document.hidden && !this._isReducedMotion()) {
        const dt = Math.min(0.06, (now - this._lastTs) / 1000);
        this.phase += dt * 1.9;
        this._drawFrame(this.phase);
      }
      this._lastTs = now;
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  _stop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  dispose() {
    this.playing = false;
    this._stop();
    this._resizeObs?.disconnect();
    this._resizeObs = null;
  }
}
