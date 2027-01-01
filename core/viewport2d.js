/**
 * RDK.PG Interactive 2D Viewport (Zero-dependency Canvas 2D)
 * - Smooth 1-finger drag pan + 2-finger pinch-to-zoom (never zooms the browser page).
 * - Mouse wheel zoom toward cursor + double-tap Fit <-> 2x toggle.
 * - Optional crisp nearest-neighbor pixel rendering for retro PSX textures/sprites.
 * - Live pixel readout (x, y, hex, alpha) for inspection & future 2D Editor tools.
 */

import { normalizeSpriteAnimation } from './material_animation.js';

export class RdkViewport2D {
  constructor(stageEl, { onPixelReadout, onZoomChange, onSpriteFrameChange, transparentBackground = false } = {}) {
    this.stageEl = stageEl;
    this.onPixelReadout = onPixelReadout || (() => {});
    this.onZoomChange = onZoomChange || (() => {});
    this.onSpriteFrameChange = onSpriteFrameChange || (() => {});
    this.transparentBackground = Boolean(transparentBackground);

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'vp2d-canvas';
    this.canvas.style.touchAction = 'none';
    this.ctx = this.canvas.getContext('2d');
    this.stageEl.innerHTML = '';
    this.stageEl.appendChild(this.canvas);

    this.sourceCanvas = null;
    this.sourceData = null;
    this.pixelated = true;
    this.scale = 1;
    this.minScale = 0.25;
    this.maxScale = 24;
    this.tx = 0;
    this.ty = 0;
    this.mode = 'fit';

    this.pointers = new Map();
    this.lastPinchDist = 0;
    this.lastPinchCenter = null;
    this.lastTapTime = 0;
    this._raf = 0;
    this._checkerPattern = null;
    this._checkerColorKey = '';
    this._themeStyles = null;
    this._themeKey = '';
    this.spriteAnim = null;
    this.spriteFrameIdx = 0;
    this.spritePlaying = false;
    this._spriteTimer = 0;

    this._bindEvents();
    this.resizeObs = new ResizeObserver(() => {
      this._resizeCanvas();
      if (this.mode === 'fit') this.fit();
      else this.requestDraw();
    });
    this.resizeObs.observe(this.stageEl);
    this._resizeCanvas();
  }

  _resizeCanvas() {
    const w = Math.max(1, this.stageEl.clientWidth);
    const h = Math.max(1, this.stageEl.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.dpr = dpr;
    this.vw = w;
    this.vh = h;
    this._checkerPattern = null;
  }

  _ensureThemeStyles() {
    const root = document.documentElement;
    const key = `${root.dataset.theme || ''}|${root.dataset.palette || ''}|${root.dataset.tone || ''}|${root.style.getPropertyValue('--bg-input') || ''}`;
    if (this._themeStyles && this._themeKey === key) return this._themeStyles;
    const styles = getComputedStyle(this.stageEl);
    this._themeStyles = {
      bgInput: styles.getPropertyValue('--bg-input').trim() || '#0e1015',
      borderStrong: styles.getPropertyValue('--border-strong').trim() || 'rgba(255,255,255,0.12)',
      checkerA: styles.getPropertyValue('--checker-a').trim() || '#1b1f27',
      checkerB: styles.getPropertyValue('--checker-b').trim() || '#12151b',
    };
    this._themeKey = key;
    this._checkerPattern = null;
    return this._themeStyles;
  }

  _ensureChecker() {
    const { checkerA, checkerB } = this._ensureThemeStyles();
    const colorKey = `${checkerA}|${checkerB}`;
    if (this._checkerPattern && this._checkerColorKey === colorKey) return this._checkerPattern;

    const p = document.createElement('canvas');
    p.width = 16; p.height = 16;
    const c = p.getContext('2d');
    c.fillStyle = checkerA;
    c.fillRect(0, 0, 16, 16);
    c.fillStyle = checkerB;
    c.fillRect(0, 0, 8, 8);
    c.fillRect(8, 8, 8, 8);
    this._checkerPattern = this.ctx.createPattern(p, 'repeat');
    this._checkerColorKey = colorKey;
    return this._checkerPattern;
  }

  setImage(sourceCanvas) {
    this.clearSpriteAnimation();
    this.sourceCanvas = sourceCanvas || null;
    this.sourceData = null;
    this._resizeCanvas();
    this.fit();
  }

  /**
   * Play a normalized 2D sprite animation (.SPR, .ANM, flipbook, or sprite sheet)
   * without format-specific logic in the host.
   */
  setSpriteAnimation(rawAnim, { autoPlay = true } = {}) {
    this.clearSpriteAnimation();
    const anim = normalizeSpriteAnimation(rawAnim);
    if (!anim) return null;
    this.spriteAnim = anim;
    this.spriteFrameIdx = 0;
    this._renderSpriteFrame(0);
    if (autoPlay && anim.frames.length > 1) {
      this.setSpritePlaying(true);
    }
    return anim;
  }

  _renderSpriteFrame(index) {
    const anim = this.spriteAnim;
    if (!anim || !anim.frames.length) return;
    const fi = Math.max(0, Math.min(anim.frames.length - 1, index | 0));
    const frame = anim.frames[fi];
    this.spriteFrameIdx = fi;
    if (frame.canvas) {
      this.sourceCanvas = frame.canvas;
    } else if (anim.atlasCanvas && typeof document !== 'undefined') {
      const cache = anim._frameCanvases || (anim._frameCanvases = new Array(anim.frames.length));
      let cvs = cache[fi];
      if (!cvs) {
        cvs = document.createElement('canvas');
        cvs.width = frame.w;
        cvs.height = frame.h;
        const ctx = cvs.getContext('2d');
        if (ctx) {
          ctx.drawImage(anim.atlasCanvas, frame.x, frame.y, frame.w, frame.h, 0, 0, frame.w, frame.h);
        }
        cache[fi] = cvs;
      }
      this.sourceCanvas = cvs;
    }
    // Defer getImageData readback until _samplePixel() actually inspects a pixel.
    this.sourceData = null;
    if (this.mode === 'fit') this.fit();
    else this.requestDraw();
    this._emitSpriteState();
  }

  _emitSpriteState() {
    this.onSpriteFrameChange(
      this.spriteAnim
        ? {
            id: this.spriteAnim.id,
            frameIdx: this.spriteFrameIdx,
            frameCount: this.spriteAnim.frames.length,
            playing: this.spritePlaying,
            fps: this.spriteAnim.fps,
          }
        : null,
    );
  }

  setSpriteFrame(index) {
    this.setSpritePlaying(false);
    this._renderSpriteFrame(index);
  }

  setSpritePlaying(playing) {
    this.spritePlaying = Boolean(playing);
    if (this._spriteTimer) {
      clearTimeout(this._spriteTimer);
      this._spriteTimer = 0;
    }
    if (!this.spritePlaying || !this.spriteAnim || this.spriteAnim.frames.length < 2) {
      this._emitSpriteState();
      return;
    }
    this._emitSpriteState();
    const schedule = () => {
      if (!this.spritePlaying || !this.spriteAnim) return;
      const cur = this.spriteAnim.frames[this.spriteFrameIdx];
      const delay = Math.max(16, cur?.durationMs || 83);
      this._spriteTimer = setTimeout(() => {
        if (!this.spritePlaying || !this.spriteAnim) return;
        if (typeof document !== 'undefined' && document.hidden) {
          schedule();
          return;
        }
        const next = this.spriteFrameIdx + 1;
        if (next >= this.spriteAnim.frames.length) {
          if (!this.spriteAnim.loop) {
            this.spritePlaying = false;
            this._emitSpriteState();
            return;
          }
          this._renderSpriteFrame(0);
        } else {
          this._renderSpriteFrame(next);
        }
        schedule();
      }, delay);
    };
    schedule();
  }

  clearSpriteAnimation() {
    const hadAnim = Boolean(this.spriteAnim);
    this.spritePlaying = false;
    if (this._spriteTimer) {
      clearTimeout(this._spriteTimer);
      this._spriteTimer = 0;
    }
    this.spriteAnim = null;
    this.spriteFrameIdx = 0;
    if (hadAnim) this._emitSpriteState();
  }

  setPixelated(val) {
    this.pixelated = Boolean(val);
    this.requestDraw();
  }

  fit() {
    this.mode = 'fit';
    if (!this.sourceCanvas || !this.vw || !this.vh) {
      this.requestDraw();
      return;
    }
    const pad = 20;
    const aw = Math.max(16, this.vw - pad * 2);
    const ah = Math.max(16, this.vh - pad * 2);
    const sx = aw / this.sourceCanvas.width;
    const sy = ah / this.sourceCanvas.height;
    this.scale = Math.max(this.minScale, Math.min(this.maxScale, Math.min(sx, sy)));
    this.tx = (this.vw - this.sourceCanvas.width * this.scale) * 0.5;
    this.ty = (this.vh - this.sourceCanvas.height * this.scale) * 0.5;
    this.onZoomChange('fit', this.scale);
    this.requestDraw();
  }

  setZoom(zoom) {
    if (zoom === 'fit') {
      this.fit();
      return;
    }
    const next = Math.max(this.minScale, Math.min(this.maxScale, Number(zoom) || 1));
    this.mode = 'manual';
    this._zoomAt(next, this.vw * 0.5, this.vh * 0.5);
    this.onZoomChange(String(zoom), this.scale);
  }

  _zoomAt(nextScale, cx, cy) {
    const clamped = Math.max(this.minScale, Math.min(this.maxScale, nextScale));
    const ratio = clamped / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = clamped;
    this._clampPan();
    this.requestDraw();
  }

  _clampPan() {
    if (!this.sourceCanvas) return;
    const iw = this.sourceCanvas.width * this.scale;
    const ih = this.sourceCanvas.height * this.scale;
    const margin = 48;
    const minTx = Math.min(margin, this.vw - iw - margin);
    const maxTx = Math.max(this.vw - margin, margin);
    const minTy = Math.min(margin, this.vh - ih - margin);
    const maxTy = Math.max(this.vh - margin, margin);
    this.tx = Math.max(minTx, Math.min(maxTx, this.tx));
    this.ty = Math.max(minTy, Math.min(maxTy, this.ty));
  }

  _samplePixel(clientX, clientY) {
    if (!this.sourceCanvas) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = Math.floor((clientX - rect.left - this.tx) / this.scale);
    const y = Math.floor((clientY - rect.top - this.ty) / this.scale);
    if (x < 0 || y < 0 || x >= this.sourceCanvas.width || y >= this.sourceCanvas.height) {
      this.onPixelReadout(null);
      return;
    }
    if (!this.sourceData) {
      try {
        this.sourceData = this.sourceCanvas.getContext('2d')?.getImageData(0, 0, this.sourceCanvas.width, this.sourceCanvas.height) || null;
      } catch {
        this.sourceData = null;
      }
    }
    if (!this.sourceData) return;
    const i = (y * this.sourceCanvas.width + x) * 4;
    const d = this.sourceData.data;
    const hex = `#${[d[i], d[i + 1], d[i + 2]].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
    this.onPixelReadout({ x, y, r: d[i], g: d[i + 1], b: d[i + 2], a: d[i + 3], hex });
  }

  _bindEvents() {
    const el = this.canvas;
    const localPt = (ev) => {
      const r = el.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    };

    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture?.(e.pointerId);
      const pt = localPt(e);
      this.pointers.set(e.pointerId, pt);

      if (this.pointers.size === 1) {
        const now = performance.now();
        if (now - this.lastTapTime < 280) {
          if (this.mode === 'fit') this._zoomAt(Math.max(2, this.scale * 2), pt.x, pt.y);
          else this.fit();
          this.mode = this.mode === 'fit' ? 'fit' : 'manual';
          this.lastTapTime = 0;
        } else {
          this.lastTapTime = now;
        }
        this._samplePixel(e.clientX, e.clientY);
      } else if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        this.lastPinchDist = Math.hypot(b.x - a.x, b.y - a.y);
        this.lastPinchCenter = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
      }
    });

    el.addEventListener('pointermove', (e) => {
      if (!this.pointers.has(e.pointerId)) {
        this._samplePixel(e.clientX, e.clientY);
        return;
      }
      e.preventDefault();
      const prev = this.pointers.get(e.pointerId);
      const cur = localPt(e);
      this.pointers.set(e.pointerId, cur);

      if (this.pointers.size === 1) {
        this.mode = 'manual';
        this.tx += cur.x - prev.x;
        this.ty += cur.y - prev.y;
        this._clampPan();
        this.requestDraw();
      } else if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        const dist = Math.hypot(b.x - a.x, b.y - a.y);
        const center = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
        if (this.lastPinchDist > 4) {
          this.mode = 'manual';
          if (this.lastPinchCenter) {
            this.tx += center.x - this.lastPinchCenter.x;
            this.ty += center.y - this.lastPinchCenter.y;
          }
          this._zoomAt(this.scale * (dist / this.lastPinchDist), center.x, center.y);
          this.onZoomChange('custom', this.scale);
        }
        this.lastPinchDist = dist;
        this.lastPinchCenter = center;
      }
    });

    const endPtr = (e) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) {
        this.lastPinchDist = 0;
        this.lastPinchCenter = null;
      }
    };
    el.addEventListener('pointerup', endPtr);
    el.addEventListener('pointercancel', endPtr);
    el.addEventListener('pointerleave', () => this.onPixelReadout(null));

    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const pt = localPt(e);
      const factor = Math.exp(-e.deltaY * 0.0018);
      this.mode = 'manual';
      this._zoomAt(this.scale * factor, pt.x, pt.y);
      this.onZoomChange('custom', this.scale);
    }, { passive: false });
  }

  requestDraw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._draw();
    });
  }

  _draw() {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const theme = this._ensureThemeStyles();
    if (this.transparentBackground) {
      ctx.clearRect(0, 0, this.vw, this.vh);
    } else {
      ctx.fillStyle = theme.bgInput;
      ctx.fillRect(0, 0, this.vw, this.vh);
    }
    if (!this.sourceCanvas) return;

    const drawW = this.sourceCanvas.width * this.scale;
    const drawH = this.sourceCanvas.height * this.scale;

    ctx.save();
    ctx.translate(this.tx, this.ty);
    const pat = this.transparentBackground ? null : this._ensureChecker();
    if (pat) {
      ctx.fillStyle = pat;
      ctx.fillRect(0, 0, drawW, drawH);
    }
    ctx.imageSmoothingEnabled = !this.pixelated;
    ctx.drawImage(this.sourceCanvas, 0, 0, drawW, drawH);
    ctx.strokeStyle = theme.borderStrong;
    ctx.lineWidth = 1;
    ctx.strokeRect(0, 0, drawW, drawH);
    ctx.restore();
  }

  dispose() {
    this.clearSpriteAnimation();
    this.resizeObs.disconnect();
    if (this._raf) cancelAnimationFrame(this._raf);
  }
}
