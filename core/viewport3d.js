/**
 * Three.js 0.172.0 Viewport for RDK.PG (Performance-tuned)
 * - WebGPU renderer with automatic WebGL2 fallback and context-loss handling.
 * - Demand-driven rendering (idles at 0 GPU work when static .S3D/.WEC scene is still).
 * - Quaternion-guarded axes orientation hook (zero redundant DOM mutations).
 * - Conditional normal recomputation on animated .M3D frames (skips in unlit textured mode).
 * - Safe mobile DPR cap, shared wire overlay material, three-point studio lighting,
 *   optional vertex color support (GT3/GT4), Normals view, Bounding Box, and camera presets.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { applyFaceFramePatches, applyMaterialTrackFrame, shouldAdvanceAnimation } from './material_animation.js';
import { resolveM3DAsset } from './m3dAssetResolver.js';

const BACKDROP_THEMES = {
  dark: { bg: 0x09090b, gridMajor: 0x9aafbf, gridMinor: 0x526b7d },
  slate: { bg: 0x18181b, gridMajor: 0x8a9aa9, gridMinor: 0x53616d },
  light: { bg: 0xe6e8ec, gridMajor: 0x526174, gridMinor: 0x9aa7b6 },
};
const DEFAULT_ANIMATION_FPS = 20;

export class RdkViewport3D {
  constructor(mountEl, {
    onHudUpdate,
    onTexStrip,
    onAxesUpdate,
    onContextEvent,
    onInteractChange,
    alphaCanvas = false,
    showGridOnAlpha = false,
  } = {}) {
    this.mountEl = mountEl;
    this.onHudUpdate = onHudUpdate || (() => {});
    this.onTexStrip = onTexStrip || (() => {});
    this.onAxesUpdate = onAxesUpdate || (() => {});
    this.onContextEvent = onContextEvent || (() => {});
    this.onInteractChange = onInteractChange || (() => {});
    this.onMaterialTrackTick = null;
    this._loadSeq = 0;
    this.renderer = null;
    this.backend = 'WebGL2';
    this.backdropMode = 'dark';
    this.alphaCanvas = Boolean(alphaCanvas);
    this.showGridOnAlpha = Boolean(showGridOnAlpha);
    this.scene = new THREE.Scene();
    this.scene.background = this.alphaCanvas ? null : new THREE.Color(BACKDROP_THEMES.dark.bg);
    this.camera = new THREE.PerspectiveCamera(45, 1, 1, 40000);
    this.camera.position.set(600, 420, 750);
    this.controls = null;

    this.grid = this._buildGrid(this.backdropMode);
    this.scene.add(this.grid);

    // Three-point studio lighting (warm key + cool fill hemisphere + subtle rim)
    const hemi = new THREE.HemisphereLight(0xeef4ff, 0x2a2f38, 1.05);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xfff4e6, 0.95);
    key.position.set(480, 920, 620);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xb8dcff, 0.45);
    rim.position.set(-540, 380, -640);
    this.scene.add(rim);

    this.rootGroup = new THREE.Group();
    this.scene.add(this.rootGroup);
    this.wireOverlayGroup = new THREE.Group();
    this.wireOverlayGroup.visible = false;
    this.scene.add(this.wireOverlayGroup);
    this.wireLineMat = new THREE.LineBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.44 });
    this.highlightGroup = new THREE.Group();
    this.highlightGroup.visible = false;
    this.highlightGroup.renderOrder = 998;
    this.scene.add(this.highlightGroup);
    this.highlightMat = new THREE.MeshBasicMaterial({
      color: 0xfbbf24,
      wireframe: true,
      transparent: true,
      opacity: 0.78,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.highlightBoxHelper = null;
    this.highlightedObjects = [];
    this.highlightedObject = null;
    this.bboxHelper = null;
    this.safeInsets = { left: 0, top: 0, right: 0, bottom: 0 };

    this.texObjCache = new Map();
    this.matCache = new Map();
    this.s3dMeshCache = new Map();
    this.s3dAnimationCache = new Map();
    this.renderMode = 'textured';
    this.doubleSide = true;
    this.useVertexColors = true;
    this.showWireOverlay = false;
    this.showGrid = true;
    this.showBbox = false;

    this.activeAnimatedModel = null;
    this.activeS3DAnimations = [];
    this.animPlaying = true;
    this.animFps = DEFAULT_ANIMATION_FPS;
    this.animDefaultFps = DEFAULT_ANIMATION_FPS;
    this.animFrame = 0;
    this.animAcc = 0;
    this.lastTime = 0;
    this.rafId = 0;
    this.onAnimTick = null;
    this.resizeObs = null;
    this.resizeTimer = 0;
    this._width = 0;
    this._height = 0;
    this.session = null;
    this.config = null;
    this.currentBounds = new THREE.Box3();
    this.wireBuiltFor = null;
    this.curTag = null;
    this.camAnim = null;

    // Performance: demand-driven rendering + cached axes quaternion
    this._needsRender = true;
    this._flushFrames = 3;
    this._dampingActive = false;
    this._lastAxesQuat = new THREE.Quaternion(NaN, NaN, NaN, NaN);
    this._invCamQuat = new THREE.Quaternion();
    this._tmpVec = new THREE.Vector3();
  }

  getExportableRoot() {
    return this.rootGroup;
  }

  /**
   * Returns a cloned Object3D with clean, export-safe materials backed by real CanvasTexture maps
   * from session.getTextureCanvas(pg, clut). Guarantees textured GLB/OBJ+MTL exports even when
   * the viewport is currently set to Wireframe, Flat, or Normals mode.
   */
  buildTexturedExportClone() {
    if (!this.rootGroup?.children?.length) return null;
    const clone = this.rootGroup.clone(true);
    const localTex = new Map();
    const disposables = [];

    const getTex = (pg, clut) => {
      if (!this.session?.getTextureCanvas) return null;
      const key = `${pg}:${clut}`;
      if (localTex.has(key)) return localTex.get(key);
      const cvs = this.session.getTextureCanvas(pg, clut);
      if (!cvs) return null;
      const tex = new THREE.CanvasTexture(cvs);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.magFilter = THREE.NearestFilter;
      tex.minFilter = THREE.NearestFilter;
      tex.needsUpdate = true;
      localTex.set(key, tex);
      disposables.push(tex);
      return tex;
    };

    clone.traverse((node) => {
      if (!node.isMesh) return;
      const pm = node.userData?.psxMat;
      const tex = pm ? getTex(pm.pg, pm.clut) : null;
      const hasVCol = Boolean(node.geometry?.attributes?.color) && this.useVertexColors;
      const mat = new THREE.MeshStandardMaterial({
        map: tex || null,
        color: 0xffffff,
        roughness: 1.0,
        metalness: 0.0,
        vertexColors: hasVCol,
        alphaTest: tex ? 0.1 : 0,
        transparent: Boolean(pm?.semi),
        opacity: pm?.semi ? 0.72 : 1.0,
        side: this.doubleSide ? THREE.DoubleSide : THREE.FrontSide,
      });
      if (pm && tex) mat.userData.texKey = `${pm.pg}:${pm.clut}`;
      node.material = mat;
      disposables.push(mat);
    });

    return {
      object: clone,
      dispose: () => {
        for (const d of disposables) d?.dispose?.();
      },
    };
  }

  /**
   * Builds a lightweight standalone textured Group for the offscreen AssetPreviewRenderer
   * without sharing WebGL textures across renderer contexts.
   */
  async buildStandaloneS3DPreview(name, getCachedTexture = null) {
    const src = this.session?.raw || this.session;
    if (!src?.getS3D) return null;
    const parsed = await src.getS3D(name);
    if (!parsed) return null;
    const g = new THREE.Group();
    g.name = name;
    for (const b of parsed.buckets) {
      if (!b.pos?.length) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
      geo.computeVertexNormals();
      let tex = null;
      let sharedTex = false;
      if (typeof getCachedTexture === 'function' && src.getTextureCanvas) {
        tex = getCachedTexture(b.pg, b.clut, () => src.getTextureCanvas(b.pg, b.clut));
        sharedTex = Boolean(tex);
      } else if (src.getTextureCanvas) {
        const cvs = src.getTextureCanvas(b.pg, b.clut);
        if (cvs) {
          tex = new THREE.CanvasTexture(cvs);
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.magFilter = THREE.NearestFilter;
          tex.minFilter = THREE.NearestFilter;
        }
      }
      const mat = new THREE.MeshStandardMaterial({
        map: tex,
        color: tex ? 0xffffff : 0x94a3b8,
        roughness: 1,
        metalness: 0,
        alphaTest: tex ? 0.1 : 0,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData.cachedMat = false;
      mesh.userData.sharedTex = sharedTex;
      g.add(mesh);
    }
    return g;
  }

  /**
   * Returns a live Parent/Child scene graph tree for the Hierarchy panel.
   */
  getSceneGraph() {
    let seq = 0;
    const walk = (node, depth = 0) => {
      if (!node) return null;
      const id = `node-${seq++}`;
      const isMesh = Boolean(node.isMesh);
      let kind = isMesh ? 'mesh' : (depth === 0 ? 'root' : (node.userData?.nodeKind || 'group'));
      let meta = '';
      if (isMesh && node.geometry?.attributes?.position) {
        const verts = node.geometry.attributes.position.count;
        const pm = node.userData?.psxMat;
        meta = pm ? `${verts}v · P${pm.pg}` : `${verts}v`;
      } else if (node.userData?.meta) {
        meta = node.userData.meta;
      } else if (node.children?.length) {
        meta = `${node.children.length}`;
      }
      const children = [];
      for (const ch of (node.children || [])) {
        const mapped = walk(ch, depth + 1);
        if (mapped) children.push(mapped);
      }
      return {
        id,
        name: node.name || (isMesh ? `Part_${seq}` : (depth === 0 ? (this.curTag || 'Scene') : `Node_${seq}`)),
        kind,
        meta,
        visible: node.visible !== false,
        object: node,
        children,
      };
    };
    const rootChildren = [];
    for (const ch of (this.rootGroup?.children || [])) {
      const n = walk(ch, 1);
      if (n) rootChildren.push(n);
    }
    return rootChildren;
  }

  requestRender(flushCount = 1) {
    this._needsRender = true;
    if (flushCount > this._flushFrames) {
      this._flushFrames = flushCount;
    }
  }

  _buildGrid(mode) {
    const theme = BACKDROP_THEMES[mode] || BACKDROP_THEMES.dark;
    const g = new THREE.GridHelper(2400, 24, theme.gridMajor, theme.gridMinor);
    if (Array.isArray(g.material)) {
      g.material.forEach((m) => { m.depthWrite = false; });
    } else if (g.material) {
      g.material.depthWrite = false;
    }
    g.visible = this.showGrid !== false && (!this.alphaCanvas || this.showGridOnAlpha);
    return g;
  }

  async init(preferBackend = 'webgl2') {
    const isMobile = window.matchMedia?.('(max-width: 1023px), (pointer: coarse)').matches;
    const dprCap = isMobile ? 1.5 : 2;
    const theme = BACKDROP_THEMES[this.backdropMode] || BACKDROP_THEMES.dark;
    if (preferBackend === 'webgpu' && navigator.gpu) {
      try {
        const wg = await import('three/webgpu');
        // Mitigations for Dawn/Vulkan tile-cache & MSAA resolve corruption.
        const intDpr = Math.max(1, Math.min(2, Math.floor(window.devicePixelRatio || 1)));
        const r = new wg.WebGPURenderer({
          antialias: false,
          alpha: this.alphaCanvas,
          powerPreference: 'high-performance',
        });
        r.setPixelRatio(intDpr);
        r.autoClear = true;
        await r.init();
        if (typeof r.setClearColor === 'function') {
          r.setClearColor(theme.bg, this.alphaCanvas ? 0 : 1);
        }
        const dev = r.backend?.device;
        if (dev?.lost && typeof dev.lost.then === 'function') {
          dev.lost.then((info) => {
            if (info?.reason !== 'destroyed') this.onContextEvent('lost');
          });
        }
        this.renderer = r;
        this.backend = 'WebGPU';
      } catch {
        this.renderer = null;
      }
    }
    if (!this.renderer) {
      const isCompat = preferBackend === 'webgl-compat';
      this.renderer = new THREE.WebGLRenderer({
        antialias: !isMobile && !isCompat,
        alpha: this.alphaCanvas,
        powerPreference: isCompat ? 'low-power' : 'high-performance',
      });
      const rawDpr = Math.min(window.devicePixelRatio || 1, isCompat ? 1 : dprCap);
      this.renderer.setPixelRatio(rawDpr);
      this.renderer.autoClear = true;
      this.renderer.setClearColor(theme.bg, this.alphaCanvas ? 0 : 1);
      this.backend = isCompat ? 'WebGL (compat)' : 'WebGL2';
    }
    const dom = this.renderer.domElement;
    dom.style.touchAction = 'none';
    dom.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.onContextEvent('lost');
    });
    dom.addEventListener('webglcontextrestored', () => {
      this.onContextEvent('restored');
      this.requestRender();
    });

    this.mountEl.appendChild(dom);
    this.controls = new OrbitControls(this.camera, dom);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.09;
    this.controls.screenSpacePanning = true;
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN,
    };
    this.controls.addEventListener('start', () => {
      this.camAnim = null;
      this._dampingActive = true;
      this._needsRender = true;
      this.onInteractChange(true);
    });
    this.controls.addEventListener('change', () => {
      this._needsRender = true;
    });
    this.controls.addEventListener('end', () => {
      this._needsRender = true;
      this.onInteractChange(false);
    });

    this.resize();
    this.resizeObs = new ResizeObserver(() => this.scheduleResize());
    this.resizeObs.observe(this.mountEl);

    // Overwrite all double/triple-buffered swapchain frames whenever the window
    // moves, returns from background, or recovers from PiP / app switching.
    const flushAfterContextMove = () => {
      if (document.hidden) return;
      this.resize();
      this.requestRender(3);
    };
    document.addEventListener('visibilitychange', flushAfterContextMove);
    window.addEventListener('focus', flushAfterContextMove);
    window.addEventListener('pageshow', flushAfterContextMove);

    this.onHudUpdate({ backend: this.backend });
    this.lastTime = performance.now();
    const prevPos = new THREE.Vector3();
    const prevQuat = new THREE.Quaternion();

    const loop = (now) => {
      const ts = typeof now === 'number' ? now : performance.now();
      const dt = Math.min(0.1, (ts - this.lastTime) / 1000);
      this.lastTime = ts;

      let animated = false;
      const activeModel = this.activeAnimatedModel;
      if (activeModel && this.animPlaying
        && shouldAdvanceAnimation(activeModel.parsed, activeModel.materialTracks, this.session?.shouldAdvanceAnimation)) {
        this.animAcc += dt * this.animFps;
        const step = Math.floor(this.animAcc);
        if (step > 0) {
          this.animAcc -= step;
          if (activeModel.parsed.nFrames > 1) {
            this.animFrame = (this.animFrame + step) % activeModel.parsed.nFrames;
            this._applyM3DFrame(this.animFrame);
            if (this.onAnimTick) this.onAnimTick(this.animFrame, activeModel.parsed.nFrames);
          }
          for (const track of activeModel.materialTracks || []) {
            if (track.data.nFrames < 2) continue;
            track.frame = (track.frame + step) % track.data.nFrames;
            this._applyMaterialTrack(track.group, track.data, track.frame, false);
            this.onMaterialTrackTick?.(track.id, track.frame, track.data.nFrames);
          }
          animated = true;
        }
      } else if (this.activeS3DAnimations.length && this.animPlaying) {
        this.animAcc += dt * this.animFps;
        const step = Math.floor(this.animAcc);
        if (step > 0) {
          this.animAcc -= step;
          for (const track of this.activeS3DAnimations) {
            track.frame = (track.frame + step) % track.nFrames;
            this._applyS3DAnimationFrame(track, track.frame);
          }
          const primary = this.activeS3DAnimations[0];
          this.animFrame = primary.frame;
          this.onAnimTick?.(primary.frame, primary.nFrames);
          animated = true;
        }
      }
      if (this.activeAnimatedModel && this.activeAnimatedModel.autoBlink && this.activeAnimatedModel.eyeTrack) {
        if (this._updateAutoBlink(now / 1000)) animated = true;
      }
      if (this.camAnim) {
        this.camAnim.t = Math.min(1, this.camAnim.t + dt / this.camAnim.dur);
        const ease = 1 - Math.pow(1 - this.camAnim.t, 3);
        this.camera.position.lerpVectors(this.camAnim.fromPos, this.camAnim.toPos, ease);
        this.controls.target.lerpVectors(this.camAnim.fromTarget, this.camAnim.toTarget, ease);
        if (this.camAnim.t >= 1) this.camAnim = null;
        this._needsRender = true;
      }

      if (this._dampingActive || this._needsRender || this._flushFrames > 0 || animated) {
        if (this._flushFrames > 0) this._flushFrames--;
        prevPos.copy(this.camera.position);
        prevQuat.copy(this.camera.quaternion);
        this.controls.update();
        const camMoved =
          prevPos.distanceToSquared(this.camera.position) > 1e-5 ||
          prevQuat.angleTo(this.camera.quaternion) > 1e-4;
        if (!camMoved && !this.camAnim) {
          this._dampingActive = false;
        }
        this.renderer.render(this.scene, this.camera);
        this._emitAxesIfChanged();
        this._needsRender = false;
      }
    };
    if (typeof this.renderer.setAnimationLoop === 'function') {
      this.renderer.setAnimationLoop(loop);
    } else {
      const tick = (t) => {
        this.rafId = requestAnimationFrame(tick);
        loop(t);
      };
      this.rafId = requestAnimationFrame(tick);
    }
  }

  _emitAxesIfChanged() {
    if (
      !Number.isNaN(this._lastAxesQuat.x) &&
      this._lastAxesQuat.angleTo(this.camera.quaternion) < 1e-3
    ) {
      return;
    }
    this._lastAxesQuat.copy(this.camera.quaternion);
    this._invCamQuat.copy(this.camera.quaternion).invert();
    const project = (x, y, z) => {
      this._tmpVec.set(x, y, z).applyQuaternion(this._invCamQuat);
      return { x: this._tmpVec.x, y: -this._tmpVec.y, z: this._tmpVec.z };
    };
    this.onAxesUpdate({
      x: project(1, 0, 0),
      y: project(0, 1, 0),
      z: project(0, 0, 1),
    });
  }

  scheduleResize() {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = 0;
      this.resize();
    }, 80);
  }

  resize() {
    if (!this.renderer) return;
    const w = Math.floor(this.mountEl.clientWidth);
    const h = Math.floor(this.mountEl.clientHeight);
    if (w <= 0 || h <= 0) return;
    if (w === this._width && h === this._height) {
      this.requestRender();
      return;
    }
    this._width = w;
    this._height = h;
    this.camera.aspect = w / h;
    this._applyViewOffset();
    this.renderer.setSize(w, h, false);
    this.requestRender(3);
  }

  _getSafeRect() {
    const w = Math.max(1, this._width || this.mountEl?.clientWidth || 1);
    const h = Math.max(1, this._height || this.mountEl?.clientHeight || 1);
    const rawL = Math.max(0, Number(this.safeInsets?.left) || 0);
    const rawT = Math.max(0, Number(this.safeInsets?.top) || 0);
    const rawR = Math.max(0, Number(this.safeInsets?.right) || 0);
    const rawB = Math.max(0, Number(this.safeInsets?.bottom) || 0);
    // Clamp so the safe rect always preserves at least 120px (or 40% on tiny screens)
    const minW = Math.min(w, Math.max(120, Math.floor(w * 0.35)));
    const minH = Math.min(h, Math.max(120, Math.floor(h * 0.35)));
    let l = rawL, r = rawR, t = rawT, b = rawB;
    if (w - l - r < minW) {
      const avail = Math.max(0, w - minW);
      const scale = avail / Math.max(1, l + r);
      l *= scale;
      r *= scale;
    }
    if (h - t - b < minH) {
      const avail = Math.max(0, h - minH);
      const scale = avail / Math.max(1, t + b);
      t *= scale;
      b *= scale;
    }
    return {
      fullW: w,
      fullH: h,
      left: l,
      top: t,
      right: r,
      bottom: b,
      safeW: Math.max(1, w - l - r),
      safeH: Math.max(1, h - t - b),
    };
  }

  _applyViewOffset() {
    if (!this.camera) return;
    const rect = this._getSafeRect();
    const cx = rect.left + rect.safeW * 0.5;
    const cy = rect.top + rect.safeH * 0.5;
    const ox = rect.fullW * 0.5 - cx;
    const oy = rect.fullH * 0.5 - cy;
    if (Math.abs(ox) < 0.5 && Math.abs(oy) < 0.5) {
      this.camera.clearViewOffset();
    } else {
      this.camera.setViewOffset(rect.fullW, rect.fullH, ox, oy, rect.fullW, rect.fullH);
    }
    this.camera.updateProjectionMatrix();
  }

  setSafeInsets(insets = {}) {
    const next = {
      left: Math.max(0, Math.round(Number(insets.left) || 0)),
      top: Math.max(0, Math.round(Number(insets.top) || 0)),
      right: Math.max(0, Math.round(Number(insets.right) || 0)),
      bottom: Math.max(0, Math.round(Number(insets.bottom) || 0)),
    };
    const prev = this.safeInsets || { left: 0, top: 0, right: 0, bottom: 0 };
    if (
      next.left === prev.left &&
      next.top === prev.top &&
      next.right === prev.right &&
      next.bottom === prev.bottom
    ) {
      return;
    }
    this.safeInsets = next;
    this._applyViewOffset();
    this.requestRender(2);
  }

  _computeSafeDistanceForBox(box, viewDir) {
    const size = box.getSize(new THREE.Vector3());
    const ex = Math.max(size.x * 0.5, 20);
    const ey = Math.max(size.y * 0.5, 20);
    const ez = Math.max(size.z * 0.5, 20);
    const dir = viewDir.clone().normalize();
    const worldUp = Math.abs(dir.y) > 0.96
      ? new THREE.Vector3(0, 0, -1)
      : new THREE.Vector3(0, 1, 0);
    const right = new THREE.Vector3().crossVectors(worldUp, dir).normalize();
    const up = new THREE.Vector3().crossVectors(dir, right).normalize();

    const halfRight = Math.abs(right.x) * ex + Math.abs(right.y) * ey + Math.abs(right.z) * ez;
    const halfUp = Math.abs(up.x) * ex + Math.abs(up.y) * ey + Math.abs(up.z) * ez;
    const halfDepth = Math.abs(dir.x) * ex + Math.abs(dir.y) * ey + Math.abs(dir.z) * ez;

    const rect = this._getSafeRect();
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov || 45);
    const tanHalfYFull = Math.tan(fovRad * 0.5);
    const tanHalfY = Math.max(0.05, tanHalfYFull * (rect.safeH / rect.fullH));
    const tanHalfX = Math.max(0.05, tanHalfYFull * (rect.safeW / rect.fullH));
    const pad = 1.24;
    const distY = (halfUp * pad) / tanHalfY;
    const distX = (halfRight * pad) / tanHalfX;
    return Math.max(distX, distY) + halfDepth;
  }

  notifyHostTransfer() {
    if (!this.renderer) return;
    try {
      if (typeof this.controls?.disconnect === 'function' && typeof this.controls?.connect === 'function') {
        this.controls.disconnect();
        this.controls.connect();
      }
    } catch {}
    this.resize();
    this.requestRender(4);
    requestAnimationFrame(() => {
      this.resize();
      this.requestRender(3);
    });
  }

  _disposeCachedMaterials() {
    for (const mat of this.matCache.values()) {
      try { mat?.dispose?.(); } catch { /* ignore */ }
    }
    this.matCache.clear();
  }

  setSession(session, config) {
    this.clear();
    this.session = session;
    this.config = config;
    for (const tex of this.texObjCache.values()) tex.dispose();
    this.texObjCache.clear();
    this._disposeCachedMaterials();
    this.s3dMeshCache.clear();
    this.s3dAnimationCache.clear();
    this.requestRender();
  }

  clear() {
    while (this.rootGroup.children.length) this.rootGroup.remove(this.rootGroup.children[0]);
    while (this.wireOverlayGroup.children.length) {
      const c = this.wireOverlayGroup.children[0];
      if (c.geometry) c.geometry.dispose();
      this.wireOverlayGroup.remove(c);
    }
    this._clearBbox();
    this.highlightedObjects = [];
    this.highlightedObject = null;
    this._clearSelectionHighlight();
    this.activeAnimatedModel = null;
    this.activeS3DAnimations = [];
    this.wireBuiltFor = null;
    this.curTag = null;
    this.onTexStrip([]);
    this.requestRender();
  }

  _clearBbox() {
    if (this.bboxHelper) {
      this.scene.remove(this.bboxHelper);
      this.bboxHelper.geometry?.dispose?.();
      this.bboxHelper.material?.dispose?.();
      this.bboxHelper = null;
    }
  }

  _clearSelectionHighlight() {
    while (this.highlightGroup.children.length) {
      this.highlightGroup.remove(this.highlightGroup.children[0]);
    }
    this.highlightGroup.visible = false;
    if (this.highlightBoxHelper) {
      this.scene.remove(this.highlightBoxHelper);
      this.highlightBoxHelper.geometry?.dispose?.();
      this.highlightBoxHelper.material?.dispose?.();
      this.highlightBoxHelper = null;
    }
  }

  _isInRoot(obj) {
    let cur = obj;
    while (cur) {
      if (cur === this.rootGroup) return true;
      cur = cur.parent;
    }
    return false;
  }

  _syncSelectionHighlight() {
    this._clearSelectionHighlight();
    const targets = (this.highlightedObjects || []).filter((obj) => obj && this._isInRoot(obj));
    if (!targets.length) return;

    this.rootGroup.updateMatrixWorld(true);
    const hlHex = this.backdropMode === 'light' ? 0xd97706 : 0xfbbf24;
    this.highlightMat.color.setHex(hlHex);

    const seenMeshes = new Set();
    const combinedBox = new THREE.Box3();
    for (const target of targets) {
      target.traverse((m) => {
        if (!m.isMesh || !m.geometry || m.visible === false || seenMeshes.has(m)) return;
        seenMeshes.add(m);
        const overlay = new THREE.Mesh(m.geometry, this.highlightMat);
        overlay.matrixAutoUpdate = false;
        overlay.matrix.copy(m.matrixWorld);
        overlay.frustumCulled = false;
        overlay.renderOrder = 998;
        this.highlightGroup.add(overlay);
      });
      const b = new THREE.Box3().setFromObject(target);
      if (!b.isEmpty()) combinedBox.union(b);
    }
    this.highlightGroup.visible = this.highlightGroup.children.length > 0;

    if (!combinedBox.isEmpty()) {
      const boxHelper = new THREE.Box3Helper(combinedBox, hlHex);
      if (boxHelper.material) {
        boxHelper.material.depthTest = false;
        boxHelper.material.transparent = true;
        boxHelper.material.opacity = 0.92;
      }
      boxHelper.renderOrder = 999;
      this.highlightBoxHelper = boxHelper;
      this.scene.add(boxHelper);
    }
  }

  setHighlightedObject(obj = null) {
    this.setHighlightedObjects(obj ? [obj] : []);
  }

  setHighlightedObjects(objs = []) {
    const list = [];
    const seen = new Set();
    for (const obj of (Array.isArray(objs) ? objs : [])) {
      if (obj && !seen.has(obj)) {
        seen.add(obj);
        list.push(obj);
      }
    }
    this.highlightedObjects = list;
    this.highlightedObject = list[list.length - 1] || null;
    this._syncSelectionHighlight();
    this.requestRender(2);
  }

  focusObjects(objs = [], immediate = false) {
    const valid = (Array.isArray(objs) ? objs : []).filter((obj) => obj && this._isInRoot(obj));
    const box = new THREE.Box3();
    if (valid.length) {
      for (const obj of valid) {
        const b = new THREE.Box3().setFromObject(obj);
        if (!b.isEmpty()) box.union(b);
      }
    } else {
      box.setFromObject(this.rootGroup);
    }
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const dir = new THREE.Vector3(0.65, 0.45, 0.9).normalize();
    const dist = this._computeSafeDistanceForBox(box, dir);
    const toPos = center.clone().addScaledVector(dir, dist);
    this._applyViewOffset();
    this._animateCamera(toPos, center, immediate);
  }

  focusObject(obj = null, immediate = false) {
    this.focusObjects(obj ? [obj] : [], immediate);
  }

  _syncBbox() {
    this._clearBbox();
    if (!this.showBbox || !this.rootGroup.children.length) return;
    this.currentBounds.setFromObject(this.rootGroup);
    if (this.currentBounds.isEmpty()) return;
    const color = this.backdropMode === 'light' ? 0x0369a1 : 0x38bdf8;
    this.bboxHelper = new THREE.Box3Helper(this.currentBounds.clone(), color);
    this.scene.add(this.bboxHelper);
    this.requestRender();
  }

  _getThreeTex(pg, clut) {
    const key = `${pg}_${clut}`;
    if (this.texObjCache.has(key)) return this.texObjCache.get(key);
    const cvs = this.session?.getTextureCanvas(pg, clut);
    if (!cvs) return null;
    const tex = new THREE.CanvasTexture(cvs);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    this.texObjCache.set(key, tex);
    return tex;
  }

  _emitTexStrip() {
    const src = this.session?.raw || this.session;
    if (typeof src?.getTextureCanvas !== 'function') {
      this.onTexStrip([]);
      return;
    }
    const materials = new Map();
    this.rootGroup.traverse((obj) => {
      const psxMat = obj.userData?.psxMat;
      const uv = obj.geometry?.attributes?.uv;
      if (!obj.isMesh || !psxMat || !uv) return;
      if (uv.array.length % 6 !== 0) {
        throw new RangeError(`UV data for ${obj.name || 'mesh'} is not a sequence of triangles.`);
      }
      const key = `${psxMat.pg}:${psxMat.clut}`;
      if (!materials.has(key)) {
        materials.set(key, { pg: psxMat.pg, clut: psxMat.clut, uv: [] });
      }
      const item = materials.get(key);
      for (const value of uv.array) item.uv.push(value);
    });
    const thumbs = [...materials.values()].slice(0, 12).map((item) => ({
      label: `P${item.pg} · 0x${item.clut.toString(16).toUpperCase()}`,
      canvas: src.getTextureCanvas(item.pg, item.clut),
      uv: item.uv,
    })).filter((item) => item.canvas);
    this.onTexStrip(thumbs);
  }

  _getMaterialStateKey() {
    return `${this.renderMode}|${this.doubleSide ? 1 : 0}|${this.useVertexColors ? 1 : 0}|${this.backdropMode}`;
  }

  _makeMaterial(pg, clut, semi, hasVertexColors = false) {
    const side = this.doubleSide ? THREE.DoubleSide : THREE.FrontSide;
    const vCol = Boolean(hasVertexColors && this.useVertexColors);
    const cacheKey = `${this.renderMode}|${side}|${this.backdropMode}|${vCol ? 1 : 0}|${pg}|${clut}|${semi ? 1 : 0}`;
    const existing = this.matCache.get(cacheKey);
    if (existing) return existing;

    let mat;
    if (this.renderMode === 'wireframe') {
      const col = this.backdropMode === 'light' ? 0x0284c7 : 0x4cc9f0;
      mat = new THREE.MeshBasicMaterial({ color: col, wireframe: true, side });
    } else if (this.renderMode === 'normals') {
      mat = new THREE.MeshNormalMaterial({ side, flatShading: false });
    } else if (this.renderMode === 'flat') {
      if (vCol) {
        mat = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true, flatShading: true, side });
      } else {
        const hue = ((pg * 47 + clut * 13) % 360) / 360;
        const col = new THREE.Color().setHSL(hue, 0.42, 0.62);
        mat = new THREE.MeshLambertMaterial({ color: col, flatShading: true, side });
      }
    } else {
      const tex = this._getThreeTex(pg, clut);
      mat = new THREE.MeshBasicMaterial({
        map: tex || undefined,
        color: tex ? 0xffffff : 0x9aa4b2,
        vertexColors: vCol,
        alphaTest: semi ? 0.05 : 0.2,
        transparent: Boolean(semi),
        opacity: semi ? 0.72 : 1,
        side,
      });
    }
    this.matCache.set(cacheKey, mat);
    return mat;
  }

  _makeFloorMaterial(floor) {
    // Procedural WEC floor quads are coplanar with room rugs/decals; push them slightly back
    // in depth (and render first via renderOrder = -1) so level meshes never z-fight the floor.
    const floorOffset = { polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 4 };
    if (floor.color === null && !floor.hasColors) {
      const mat = this._makeMaterial(floor.tpage, floor.clut, floor.semi).clone();
      Object.assign(mat, floorOffset);
      return mat;
    }
    const side = this.doubleSide ? THREE.DoubleSide : THREE.FrontSide;
    if (this.renderMode === 'wireframe') {
      const color = this.backdropMode === 'light' ? 0x0284c7 : 0x4cc9f0;
      return new THREE.MeshBasicMaterial({ color, wireframe: true, side });
    }
    if (this.renderMode === 'normals') return new THREE.MeshNormalMaterial({ side, ...floorOffset });
    if (this.renderMode === 'flat') {
      return new THREE.MeshLambertMaterial(
        floor.hasColors
          ? { color: 0xFFFFFF, vertexColors: true, flatShading: true, side, ...floorOffset }
          : { color: floor.color, flatShading: true, side, ...floorOffset },
      );
    }
    return new THREE.MeshBasicMaterial(
      floor.hasColors
        ? { color: 0xFFFFFF, vertexColors: true, side, ...floorOffset }
        : { color: floor.color, side, ...floorOffset },
    );
  }

  _applyMaterialModes() {
    this.rootGroup.traverse((obj) => {
      if (!obj.isMesh) return;
      if (obj.userData.floorColor !== undefined) {
        if (obj.material && !obj.userData.cachedMat) obj.material.dispose();
        obj.material = this._makeFloorMaterial({
          color: obj.userData.floorColor,
          hasColors: Boolean(obj.userData.floorHasColors),
          tpage: obj.userData.psxMat?.pg,
          clut: obj.userData.psxMat?.clut,
          semi: obj.userData.psxMat?.semi,
        });
        obj.userData.cachedMat = false;
        return;
      }
      if (!obj.userData.psxMat) return;
      const { pg, clut, semi } = obj.userData.psxMat;
      const hasVCol = Boolean(obj.geometry?.attributes?.color);
      // Avoid disposing materials owned by shared matCache / cached .S3D groups
      if (obj.material && !obj.userData.cachedMat) {
        obj.material.dispose();
      }
      obj.material = this._makeMaterial(pg, clut, semi, hasVCol);
      obj.userData.cachedMat = true;
    });
    if (this.showWireOverlay) this._ensureWireOverlay();
    this.wireOverlayGroup.visible = this.showWireOverlay && this.renderMode !== 'wireframe';
    this.requestRender();
  }

  _ensureWireOverlay() {
    if (!this.curTag || this.wireBuiltFor === this.curTag) return;
    while (this.wireOverlayGroup.children.length) {
      const c = this.wireOverlayGroup.children[0];
      if (c.geometry) c.geometry.dispose();
      this.wireOverlayGroup.remove(c);
    }
    this.rootGroup.updateMatrixWorld(true);
    this.wireLineMat.color.setHex(this.backdropMode === 'light' ? 0x0f172a : 0x4cc9f0);
    this.wireLineMat.opacity = this.backdropMode === 'light' ? 0.35 : 0.42;
    const invRoot = new THREE.Matrix4().copy(this.rootGroup.matrixWorld).invert();
    this.rootGroup.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry) return;
      const edges = new THREE.EdgesGeometry(obj.geometry, 12);
      const ls = new THREE.LineSegments(edges, this.wireLineMat);
      ls.applyMatrix4(new THREE.Matrix4().multiplyMatrices(invRoot, obj.matrixWorld));
      this.wireOverlayGroup.add(ls);
    });
    this.wireBuiltFor = this.curTag;
    this.requestRender();
  }

  setRenderMode(mode) {
    this.renderMode = mode;
    if (this.activeAnimatedModel && (mode === 'flat' || mode === 'normals')) {
      this._applyM3DFrame(this.animFrame, true);
    }
    this._applyMaterialModes();
  }

  setDoubleSide(val) {
    this.doubleSide = val;
    this._applyMaterialModes();
  }

  setVertexColorsEnabled(val) {
    this.useVertexColors = Boolean(val);
    this._applyMaterialModes();
  }

  setGridVisible(val) {
    this.showGrid = val;
    this.grid.visible = val && (!this.alphaCanvas || this.showGridOnAlpha);
    this.requestRender();
  }

  setBboxVisible(val) {
    this.showBbox = Boolean(val);
    this._syncBbox();
  }

  setBackdropMode(mode) {
    const key = BACKDROP_THEMES[mode] ? mode : 'dark';
    this.backdropMode = key;
    this.scene.background = this.alphaCanvas ? null : new THREE.Color(BACKDROP_THEMES[key].bg);
    this.renderer?.setClearColor?.(BACKDROP_THEMES[key].bg, this.alphaCanvas ? 0 : 1);
    const old = this.grid;
    this.scene.remove(old);
    old.geometry?.dispose?.();
    if (Array.isArray(old.material)) old.material.forEach(m => m.dispose());
    else old.material?.dispose?.();
    this.grid = this._buildGrid(key);
    this.scene.add(this.grid);
    this.wireBuiltFor = null;
    if (this.showWireOverlay) this._ensureWireOverlay();
    this._applyMaterialModes();
    this._syncBbox();
    if (this.highlightedObject) this._syncSelectionHighlight();
  }

  setWireOverlay(val) {
    this.showWireOverlay = val;
    if (val) this._ensureWireOverlay();
    this.wireOverlayGroup.visible = val && this.renderMode !== 'wireframe';
    this.requestRender();
  }

  _animateCamera(toPos, toTarget, immediate = false) {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (immediate || reduced || !this.controls) {
      this.camAnim = null;
      this.controls.target.copy(toTarget);
      this.camera.position.copy(toPos);
      this.controls.update();
      this.requestRender();
      return;
    }
    this.camAnim = {
      fromPos: this.camera.position.clone(),
      toPos: toPos.clone(),
      fromTarget: this.controls.target.clone(),
      toTarget: toTarget.clone(),
      t: 0,
      dur: 0.24,
    };
    this.requestRender();
  }

  fitCamera(immediate = false) {
    this.currentBounds.setFromObject(this.rootGroup);
    if (this.currentBounds.isEmpty()) return;
    const center = this.currentBounds.getCenter(new THREE.Vector3());
    const size = this.currentBounds.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 120);
    this.camera.near = Math.max(1, maxDim / 500);
    this.camera.far = Math.max(20000, maxDim * 30);
    this._applyViewOffset();
    const dir = new THREE.Vector3(0.65, 0.45, 0.9).normalize();
    const dist = this._computeSafeDistanceForBox(this.currentBounds, dir);
    const toPos = center.clone().addScaledVector(dir, dist);
    this._animateCamera(toPos, center, immediate);
  }

  setCameraPreset(view = 'iso') {
    this.currentBounds.setFromObject(this.rootGroup);
    if (this.currentBounds.isEmpty()) return;
    const center = this.currentBounds.getCenter(new THREE.Vector3());
    const size = this.currentBounds.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 120);
    this.camera.near = Math.max(1, maxDim / 500);
    this.camera.far = Math.max(20000, maxDim * 30);
    this._applyViewOffset();
    let dir;
    if (view === 'front') dir = new THREE.Vector3(0, 0.08, 1).normalize();
    else if (view === 'side') dir = new THREE.Vector3(1, 0.08, 0).normalize();
    else if (view === 'top') dir = new THREE.Vector3(0, 1, 0.01).normalize();
    else dir = new THREE.Vector3(0.6, 0.42, 0.85).normalize();
    const dist = this._computeSafeDistanceForBox(this.currentBounds, dir);
    this._animateCamera(center.clone().addScaledVector(dir, dist), center, false);
  }

  _buildS3DGroup(parsed, cacheKey) {
    let cached = this.s3dMeshCache.get(cacheKey);
    if (!cached) {
      if (!parsed) throw new Error(`Missing parsed S3D data for ${cacheKey}.`);
      cached = new THREE.Group();
      cached.name = cacheKey;
      cached.userData.nodeKind = 'model';
      for (let bi = 0; bi < parsed.buckets.length; bi++) {
        const b = parsed.buckets[bi];
        if (!b.pos.length) continue;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
        geo.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
        const hasVCol = Boolean(b.color && b.color.length === b.pos.length);
        if (hasVCol) {
          geo.setAttribute('color', new THREE.Float32BufferAttribute(b.color, 3));
        }
        geo.computeVertexNormals();
        const mesh = new THREE.Mesh(geo, this._makeMaterial(b.pg, b.clut, b.semi, hasVCol));
        mesh.name = `${cacheKey}_p${b.pg}_c${b.clut.toString(16).toUpperCase()}_${bi}`;
        mesh.userData.psxMat = { pg: b.pg, clut: b.clut, semi: b.semi };
        mesh.userData.cachedMat = true;
        mesh.userData.s3dAnimationFace = b.animationFace || null;
        cached.add(mesh);
      }
      cached.userData._builtMatState = this._getMaterialStateKey();
      this.s3dMeshCache.set(cacheKey, cached);
    }
    if (parsed?.animation) this.s3dAnimationCache.set(cacheKey, parsed.animation);
    const matMatchesCurrent = cached.userData._builtMatState === this._getMaterialStateKey();
    const clone = cached.clone(true);
    clone.traverse((obj) => {
      if (obj.isMesh) obj.userData.cachedMat = true;
    });
    clone.userData._matFresh = matMatchesCurrent;
    const animationTrack = this._prepareS3DAnimation(
      clone,
      parsed?.animation || this.s3dAnimationCache.get(cacheKey),
    );
    if (animationTrack) clone.s3dAnimationTrack = animationTrack;
    return clone;
  }

  _prepareS3DAnimation(group, animation) {
    if (!animation || animation.nFrames < 2) return null;
    const faces = new Map();
    group.traverse((obj) => {
      const faceKey = obj.userData?.s3dAnimationFace;
      if (!obj.isMesh || !faceKey) return;
      obj.geometry = obj.geometry.clone();
      obj.material = obj.material.clone();
      obj.userData.cachedMat = false;
      const [kind, index] = faceKey.split(':');
      const psxMat = obj.userData.psxMat;
      faces.set(faceKey, {
        isQuad: kind === 'q',
        polyIdx: Number(index),
        geo: obj.geometry,
        mesh: obj,
        uvArr: obj.geometry.attributes.uv.array,
        def: { pg: psxMat.pg, clut: psxMat.clut, semi: psxMat.semi },
      });
    });
    const expectedFaces = animation.frames[0].triangles.length + animation.frames[0].quads.length;
    if (faces.size !== expectedFaces) {
      throw new Error(`S3D animation mesh mismatch: expected ${expectedFaces} faces, found ${faces.size}.`);
    }
    return { animation, faces, nFrames: animation.nFrames, frame: 0 };
  }

  _collectS3DAnimations(root = this.rootGroup) {
    const tracks = [];
    root.traverse((obj) => {
      if (obj.s3dAnimationTrack) tracks.push(obj.s3dAnimationTrack);
    });
    return tracks;
  }

  _applyS3DAnimationFrame(track, frameIdx) {
    if (!track?.animation?.frames?.length) return;
    const patchBuilder = this.session?.getS3DFramePatches || this.session?.raw?.getS3DFramePatches;
    if (typeof patchBuilder !== 'function') {
      throw new Error('Active session does not implement getS3DFramePatches().');
    }
    const patches = patchBuilder(track.animation, frameIdx);
    for (const patch of patches) {
      if (!track.faces.has(patch.faceKey)) {
        throw new Error(`Missing S3D animation face ${patch.isQuad ? 'FT4' : 'FT3'} ${patch.polyIdx}.`);
      }
    }
    applyFaceFramePatches({ faces: track.faces }, patches, (face, pg, clut) => {
      const material = face.mesh.material;
      if (this.renderMode === 'textured' && material?.isMeshBasicMaterial) {
        const texture = this._getThreeTex(pg, clut);
        material.map = texture || null;
        material.color.setHex(texture ? 0xFFFFFF : 0x9AA4B2);
        material.needsUpdate = true;
      } else if (this.renderMode === 'flat' && material?.isMeshLambertMaterial
        && !face.mesh.geometry.attributes.color) {
        const hue = ((pg * 47 + clut * 13) % 360) / 360;
        material.color.setHSL(hue, 0.42, 0.62);
      }
    });
  }

  _addWecFloors(roomGroup, room) {
    const floors = room.floors || room.surfaces || [];
    for (const [index, floor] of floors.entries()) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(floor.vertices.flat(), 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(floor.uv.flat(), 2));
      const hasColors = Array.isArray(floor.colors) && floor.colors.length === floor.vertices.length * 3;
      if (hasColors) {
        geo.setAttribute('color', new THREE.Float32BufferAttribute(floor.colors, 3));
      }
      geo.setIndex(floor.indices);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, this._makeFloorMaterial({ ...floor, hasColors }));
      mesh.name = `${room.shell || `Room_${room.index}`}_${floor.label || `Floor_${index + 1}`}`;
      mesh.renderOrder = -1;
      mesh.userData.nodeKind = 'floor';
      mesh.userData.meta = floor.type;
      mesh.userData.floorColor = floor.color;
      mesh.userData.floorHasColors = hasColors;
      mesh.userData.cachedMat = false;
      if (floor.color === null && !hasColors) {
        mesh.userData.psxMat = { pg: floor.tpage, clut: floor.clut, semi: floor.semi };
      }
      roomGroup.add(mesh);
    }
  }

  async showS3D(entryOrName) {
    if (!this.session) return null;
    const name = typeof entryOrName === 'string' ? entryOrName : (entryOrName?.name || entryOrName?.path || '');
    if (!name) return null;
    const format = typeof entryOrName === 'object' && entryOrName?.format
      ? String(entryOrName.format).replace(/^\./, '').toUpperCase()
      : 'S3D';
    const seq = ++this._loadSeq;
    const src = this.session.raw || this.session;
    const parsed = await src.getS3D(name);
    if (!parsed || seq !== this._loadSeq) return null;
    this.clear();
    const grp = this._buildS3DGroup(parsed, name);
    this.rootGroup.add(grp);
    this.curTag = `s3d:${name}`;
    if (!grp.userData._matFresh) {
      this._applyMaterialModes();
    } else {
      if (this.showWireOverlay) this._ensureWireOverlay();
      this.wireOverlayGroup.visible = this.showWireOverlay && this.renderMode !== 'wireframe';
    }
    this.activeS3DAnimations = this._collectS3DAnimations(grp);
    this.animFrame = 0;
    this.animAcc = 0;
    this.animPlaying = true;
    this.animDefaultFps = DEFAULT_ANIMATION_FPS;
    this.animFps = this.animDefaultFps;
    for (const track of this.activeS3DAnimations) this._applyS3DAnimationFrame(track, 0);
    this._syncBbox();
    this.fitCamera(true);
    const hasVCol = parsed.buckets.some(b => b.color && b.color.length === b.pos.length);
    this._emitTexStrip();
    this.onHudUpdate({ selection: `.${format} ${name} · ${parsed.vCnt}v · ${parsed.ft3} FT3 · ${parsed.ft4} FT4 · ${parsed.gt3} GT3 · ${parsed.gt4} GT4${hasVCol ? ' · RGB' : ''}` });
    return parsed;
  }

  async showM3D(item) {
    if (!this.session) return null;
    const seq = ++this._loadSeq;
    const src = this.session.raw || this.session;
    const modelItem = resolveM3DAsset(src, item);
    const parsed = src.loadM3D(modelItem);
    if (!parsed) {
      throw new Error(`Unable to parse M3D asset "${modelItem.key || modelItem.label}".`);
    }
    if (seq !== this._loadSeq) return null;
    this.clear();
    const [hx, hy, hz] = this.config?.textures?.coordinate_handedness || [1, -1, -1];
    const matScale = this.config?.models?.m3d?.matrix_scale ?? 4096.0;
    const vctRgb = parsed.vct?.rgb;
    const vctScale = this.config?.models?.vct?.color_scale ?? 128;
    const hasVct = Boolean(vctRgb && vctRgb.length === parsed.vct.count * 3);

    const eyeTrack = modelItem.actorInfo?.eyes_m3a ? await src.getM3A(modelItem.actorInfo.eyes_m3a) : null;
    const mouthTrack = modelItem.actorInfo?.mouth_m3a ? await src.getM3A(modelItem.actorInfo.mouth_m3a) : null;
    const materialTracks = [];
    for (const track of modelItem.actorInfo?.m3a_tracks || []) {
      const trackData = await src.getM3A(track.file);
      if (!trackData) throw new Error(`Unable to load configured material track ${track.file} for ${modelItem.key || modelItem.label}.`);
      materialTracks.push({ ...track, data: trackData, frame: 0, group: null });
    }
    if (seq !== this._loadSeq) return null;
    const faceKey = (isQuad, polyIdx) => `${isQuad ? 'q' : 't'}:${polyIdx}`;
    const getAnimatedFaces = (trackData) => new Set([
      ...(trackData?.baseTris || []).map(p => faceKey(false, p.polyIdx)),
      ...(trackData?.baseQuads || []).map(p => faceKey(true, p.polyIdx)),
    ]);
    const eyesFaces = getAnimatedFaces(eyeTrack);
    const mouthFaces = getAnimatedFaces(mouthTrack);
    const trackFaces = new Set(materialTracks.flatMap((track) => [...getAnimatedFaces(track.data)]));

    const faceLookup = new Map();
    for (const b of parsed.buckets) {
      for (const pr of b.polyRefs) {
        const key = faceKey(pr.isQuad, pr.polyIdx);
        if (eyesFaces.has(key) || mouthFaces.has(key) || trackFaces.has(key)) {
          const vCount = pr.isQuad ? 6 : 3;
          faceLookup.set(key, {
            vidx: b.vidx.slice(pr.startVert, pr.startVert + vCount),
            semi: b.semi,
            color: b.color.slice(pr.startVert * 3, (pr.startVert + vCount) * 3),
          });
        }
      }
    }

    const makeRenderColors = (vidx, faceColors) => {
      if (!hasVct && !faceColors?.length) return null;
      if (hasVct && (!Number.isFinite(vctScale) || vctScale <= 0)) {
        throw new RangeError('Invalid VCT color scale.');
      }
      const colors = [];
      for (let i = 0; i < vidx.length; i++) {
        const vertexOffset = vidx[i] * 3;
        const faceOffset = i * 3;
        const faceR = faceColors?.length ? faceColors[faceOffset] : 1;
        const faceG = faceColors?.length ? faceColors[faceOffset + 1] : 1;
        const faceB = faceColors?.length ? faceColors[faceOffset + 2] : 1;
        if (hasVct) {
          if (vertexOffset + 2 >= vctRgb.length) {
            throw new RangeError(`VCT does not cover rendered vertex ${vidx[i]}.`);
          }
          colors.push(
            faceR * vctRgb[vertexOffset] / vctScale,
            faceG * vctRgb[vertexOffset + 1] / vctScale,
            faceB * vctRgb[vertexOffset + 2] / vctScale,
          );
        } else {
          colors.push(faceR, faceG, faceB);
        }
      }
      return colors;
    };

    const buckets = [];
    for (const b of parsed.buckets) {
      const keptVidx = [];
      const keptUv = [];
      const keptColor = [];
      const hasColor = Boolean(b.color && b.color.length === b.vidx.length * 3);
      const hasAnimated = b.polyRefs.some(pr => faceLookup.has(faceKey(pr.isQuad, pr.polyIdx)));
      if (!hasAnimated) {
        for (let i = 0; i < b.vidx.length; i++) keptVidx.push(b.vidx[i]);
        for (let i = 0; i < b.uv.length; i++) keptUv.push(b.uv[i]);
        if (hasColor) for (let i = 0; i < b.color.length; i++) keptColor.push(b.color[i]);
      } else {
        for (const pr of b.polyRefs) {
          if (faceLookup.has(faceKey(pr.isQuad, pr.polyIdx))) continue;
          const vCount = pr.isQuad ? 6 : 3;
          for (let k = 0; k < vCount; k++) {
            keptVidx.push(b.vidx[pr.startVert + k]);
            keptUv.push(b.uv[(pr.startVert + k) * 2], b.uv[(pr.startVert + k) * 2 + 1]);
            if (hasColor) {
              const ci = (pr.startVert + k) * 3;
              keptColor.push(b.color[ci], b.color[ci + 1], b.color[ci + 2]);
            }
          }
        }
      }
      if (!keptVidx.length) continue;
      const posArr = new Float32Array(keptVidx.length * 3);
      const uvArr = new Float32Array(keptUv);
      const renderColors = makeRenderColors(keptVidx, hasColor ? keptColor : null);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
      const useCol = Boolean(renderColors && renderColors.length === keptVidx.length * 3);
      if (useCol) geo.setAttribute('color', new THREE.Float32BufferAttribute(renderColors, 3));
      const mesh = new THREE.Mesh(geo, this._makeMaterial(b.pg, b.clut, b.semi, useCol));
      mesh.name = `${modelItem.label || 'Actor'}_p${b.pg}_c${b.clut.toString(16).toUpperCase()}`;
      mesh.userData.psxMat = { pg: b.pg, clut: b.clut, semi: b.semi };
      mesh.userData.hasVertexColors = useCol;
      mesh.userData.cachedMat = true;
      mesh.frustumCulled = false; // avoids per-frame computeBoundingSphere stalls
      this.rootGroup.add(mesh);
      buckets.push({ def: { vidx: keptVidx, pg: b.pg, clut: b.clut, semi: b.semi }, geo, posArr, uvArr, mesh });
    }

    const buildM3AGroup = (m3a, label) => {
      if (!m3a) return null;
      const baseFaces = [
        ...(m3a.baseTris || []).map(record => ({ record, isQuad: false })),
        ...(m3a.baseQuads || []).map(record => ({ record, isQuad: true })),
      ];
      if (!baseFaces.length) return null;
      const faces = new Map();
      for (const { record, isQuad } of baseFaces) {
        const key = faceKey(isQuad, record.polyIdx);
        const info = faceLookup.get(key);
        if (!info) continue;
        const vidx = info.vidx;
        const posArr = new Float32Array(vidx.length * 3);
        const uvArr = new Float32Array(vidx.length * 2);
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
        geo.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
        const renderColors = makeRenderColors(vidx, info.color);
        const useCol = Boolean(renderColors && renderColors.length === vidx.length * 3);
        if (useCol) geo.setAttribute('color', new THREE.Float32BufferAttribute(renderColors, 3));
        const pg = record.pg & 0x1F;
        const mesh = new THREE.Mesh(geo, this._makeMaterial(pg, record.clut, info.semi, useCol));
        mesh.name = `${modelItem.label || 'Actor'}_${label}_${key}_M3A`;
        mesh.userData.psxMat = { pg, clut: record.clut, semi: info.semi };
        mesh.userData.hasVertexColors = useCol;
        mesh.userData.cachedMat = true;
        mesh.frustumCulled = false;
        this.rootGroup.add(mesh);
        const face = {
          def: { vidx, pg, clut: record.clut, semi: info.semi },
          geo, posArr, uvArr, mesh,
        };
        buckets.push(face);
        faces.set(key, face);
      }
      return faces.size ? { faces } : null;
    };

    const eyesGroup = buildM3AGroup(eyeTrack, 'Eyes');
    const mouthGroup = buildM3AGroup(mouthTrack, 'Mouth');
    for (const track of materialTracks) {
      track.group = buildM3AGroup(track.data, track.label || track.id);
      if (!track.group) {
        throw new Error(`Configured material track ${track.file} has no matching faces in ${modelItem.key || modelItem.label}.`);
      }
    }

    this.activeAnimatedModel = {
      item: modelItem, parsed, buckets, eyeTrack, mouthTrack, eyesGroup, mouthGroup, materialTracks,
      handedness: [hx, hy, hz],
      matScale,
      eyeFrame: 0,
      mouthFrame: 0,
      autoBlink: modelItem.actorInfo?.auto_blink !== false,
      lastBlinkState: -1,
      worldScratch: new Float32Array(parsed.nRaw * 3), // reuse buffer — zero GC per frame!
    };
    this.animDefaultFps = parsed.playback?.fps ?? DEFAULT_ANIMATION_FPS;
    this.animFps = this.animDefaultFps;
    this.animPlaying = true;
    this.animFrame = 0;
    this.animAcc = 0;
    this._applyM3DFrame(0, true);
    if (eyeTrack && eyesGroup) this._applyMaterialTrack(eyesGroup, eyeTrack, 0);
    if (mouthTrack && mouthGroup) this._applyMaterialTrack(mouthGroup, mouthTrack, 0);
    for (const track of materialTracks) {
      this._applyMaterialTrack(track.group, track.data, track.frame);
      this.onMaterialTrackTick?.(track.id, track.frame, track.data.nFrames);
    }
    this.curTag = `m3d:${modelItem.key}`;
    this._syncBbox();
    this.fitCamera(true);
    this._emitTexStrip();
    this.onHudUpdate({
      selection: `.M3D ${modelItem.label} · ${parsed.nFrames}f · ${parsed.nMats} bones · ${parsed.tris}T/${parsed.quads}Q${parsed.vct ? ` · VCT ${parsed.vct.count}` : ''}`,
    });
    return this.activeAnimatedModel;
  }

  _applyM3DFrame(frameIdx, forceNormals = false) {
    const st = this.activeAnimatedModel;
    if (!st) return;
    const { parsed, buckets, handedness: [hx, hy, hz], matScale, worldScratch } = st;
    const fi = Math.max(0, Math.min(parsed.nFrames - 1, frameIdx));
    const nRaw = parsed.nRaw;
    const needNormals = forceNormals || this.renderMode === 'flat' || this.renderMode === 'normals';
    for (let i = 0; i < nRaw; i++) {
      const bi = parsed.vertBone[i];
      const vx = parsed.rawVerts[i * 3], vy = parsed.rawVerts[i * 3 + 1], vz = parsed.rawVerts[i * 3 + 2];
      if (bi < 0 || bi >= parsed.nMats) {
        worldScratch[i * 3] = vx * hx; worldScratch[i * 3 + 1] = vy * hy; worldScratch[i * 3 + 2] = vz * hz;
        continue;
      }
      const mo = (bi * parsed.nFrames + fi) * 12;
      const m = parsed.matBuf;
      const m00 = m[mo] / matScale, m01 = m[mo + 1] / matScale, m02 = m[mo + 2] / matScale;
      const m10 = m[mo + 3] / matScale, m11 = m[mo + 4] / matScale, m12 = m[mo + 5] / matScale;
      const m20 = m[mo + 6] / matScale, m21 = m[mo + 7] / matScale, m22 = m[mo + 8] / matScale;
      const tx = m[mo + 9], ty = m[mo + 10], tz = m[mo + 11];
      worldScratch[i * 3] = (m00 * vx + m01 * vy + m02 * vz + tx) * hx;
      worldScratch[i * 3 + 1] = (m10 * vx + m11 * vy + m12 * vz + ty) * hy;
      worldScratch[i * 3 + 2] = (m20 * vx + m21 * vy + m22 * vz + tz) * hz;
    }
    for (const bk of buckets) {
      const vi = bk.def.vidx;
      for (let k = 0; k < vi.length; k++) {
        const idx = vi[k] * 3;
        bk.posArr[k * 3] = worldScratch[idx];
        bk.posArr[k * 3 + 1] = worldScratch[idx + 1];
        bk.posArr[k * 3 + 2] = worldScratch[idx + 2];
      }
      bk.geo.attributes.position.needsUpdate = true;
      if (needNormals) bk.geo.computeVertexNormals();
    }
    this.wireBuiltFor = null;
    if (this.showWireOverlay) this._ensureWireOverlay();
    if (this.showBbox) this._syncBbox();
    if (this.highlightedObjects?.length) this._syncSelectionHighlight();
    this.requestRender();
  }

  _applyMaterialTrack(faceGroup, trackData, frameIdx, refreshTextureStrip = true) {
    if (!faceGroup || !trackData || !trackData.frames?.length) return;
    applyMaterialTrackFrame(faceGroup, trackData, frameIdx, (face, pg, clut) => {
      if (this.renderMode !== 'textured') return;
      if (face.mesh.material && !face.mesh.userData.cachedMat) face.mesh.material.dispose();
      face.mesh.material = this._makeMaterial(pg, clut, face.def.semi, face.mesh.userData.hasVertexColors);
      face.mesh.userData.cachedMat = true;
    }, { getPatches: this.session?.getFaceFramePatches });
    if (refreshTextureStrip && this.curTag?.startsWith('m3d:')) this._emitTexStrip();
    this.requestRender();
  }

  _updateAutoBlink(timeSec) {
    const st = this.activeAnimatedModel;
    if (!st || !st.eyeTrack || !st.eyesGroup || typeof this.session?.resolveAutoBlinkFrame !== 'function') {
      return false;
    }
    const f = this.session.resolveAutoBlinkFrame(timeSec, st.eyeTrack, st.item?.actorInfo?.auto_blink_config || null);
    if (f === null || f === undefined) return false;
    if (f !== st.lastBlinkState) {
      st.lastBlinkState = f;
      this._applyMaterialTrack(st.eyesGroup, st.eyeTrack, f, false);
      return true;
    }
    return false;
  }

  setAnimFrame(frameIdx) {
    if (!this.activeAnimatedModel && !this.activeS3DAnimations.length) return;
    this.animFrame = frameIdx;
    if (this.activeAnimatedModel) {
      this._applyM3DFrame(frameIdx);
    } else {
      for (const track of this.activeS3DAnimations) {
        track.frame = frameIdx % track.nFrames;
        this._applyS3DAnimationFrame(track, track.frame);
      }
      const primary = this.activeS3DAnimations[0];
      this.animFrame = primary.frame;
      this.onAnimTick?.(primary.frame, primary.nFrames);
      this.requestRender();
    }
  }

  setAnimationPlaying(playing) {
    const wasPlaying = this.animPlaying;
    this.animPlaying = Boolean(playing);
    if (wasPlaying && !this.animPlaying && this.curTag?.startsWith('m3d:')) {
      this._emitTexStrip();
    } else if (wasPlaying && !this.animPlaying && this.activeS3DAnimations.length) {
      this._emitTexStrip();
    }
  }

  setMaterialTrackState({ eyes, mouth, autoBlink, tracks, actorKey, expression } = {}) {
    const st = this.activeAnimatedModel;
    if (!st) return null;
    const resolver = this.session?.resolveExpressionFrame || this.session?.raw?.resolveExpressionFrame;
    let appliedExpression = null;
    if (typeof expression === 'number' && typeof resolver === 'function') {
      const resolved = resolver(actorKey || st.item, expression);
      if (resolved) {
        appliedExpression = resolved;
        if (eyes === undefined && resolved.eyeFrame !== null) eyes = resolved.eyeFrame;
        if (mouth === undefined && resolved.mouthFrame !== null) mouth = resolved.mouthFrame;
        if (autoBlink === undefined && resolved.eyeFrame !== null) autoBlink = false;
      }
    }
    if (typeof autoBlink === 'boolean') {
      st.autoBlink = autoBlink;
      if (!autoBlink && st.eyeTrack && st.eyesGroup) {
        st.lastBlinkState = -1;
        this._applyMaterialTrack(st.eyesGroup, st.eyeTrack, typeof eyes === 'number' ? eyes : st.eyeFrame);
      }
    }
    if (typeof eyes === 'number' && st.eyeTrack && st.eyesGroup) {
      st.eyeFrame = eyes;
      st.lastBlinkState = eyes;
      this._applyMaterialTrack(st.eyesGroup, st.eyeTrack, eyes);
    }
    if (typeof mouth === 'number' && st.mouthTrack && st.mouthGroup) {
      st.mouthFrame = mouth;
      this._applyMaterialTrack(st.mouthGroup, st.mouthTrack, mouth);
    }
    for (const [id, frame] of Object.entries(tracks || {})) {
      const track = st.materialTracks.find((entry) => entry.id === id);
      if (!track) throw new Error(`Unknown material track: ${id}.`);
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= track.data.nFrames) {
        throw new RangeError(`Invalid frame ${frame} for material track ${id}.`);
      }
      track.frame = frame;
      this._applyMaterialTrack(track.group, track.data, frame);
      this.onMaterialTrackTick?.(track.id, frame, track.data.nFrames);
    }
    this.requestRender();
    return {
      autoBlink: st.autoBlink,
      eyeFrame: st.eyeFrame,
      mouthFrame: st.mouthFrame,
      appliedExpression,
    };
  }

  async _loadS3DBatch(names, { onProgress, isStale } = {}) {
    const src = this.session?.raw || this.session;
    const unique = [...new Set(names.filter(Boolean))];
    const map = new Map();
    const batchSize = 4;
    let done = 0;
    const yieldToUi = () => new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < unique.length; i += batchSize) {
      if (isStale?.()) return null;
      const slice = unique.slice(i, i + batchSize);
      const loaded = await Promise.all(
        slice.map(async (name) => {
          if (this.s3dMeshCache.has(name)) return [name, null];
          const data = await src.getS3D(name);
          return [name, data];
        })
      );
      for (const [name, data] of loaded) {
        if (data) map.set(name, data);
      }
      done = Math.min(unique.length, i + slice.length);
      if (typeof onProgress === 'function') onProgress(done, unique.length);
      if (i + batchSize < unique.length) await yieldToUi();
    }
    return map;
  }

  async _solveRoomLayout(rooms, { onProgress, isStale } = {}) {
    const allNames = [];
    for (const r of rooms) {
      if (r.shell) allNames.push(r.shell);
      for (const p of (r.props || [])) {
        if (p.name) allNames.push(p.name);
      }
    }
    const s3dMap = await this._loadS3DBatch(allNames, { onProgress, isStale });
    if (!s3dMap || isStale?.()) return null;

    const boxes = new Map();
    const roomGroups = new Map();
    let allMatsFresh = true;
    const yieldToUi = () => new Promise((resolve) => setTimeout(resolve, 0));
    for (let ri = 0; ri < rooms.length; ri++) {
      if (isStale?.()) return null;
      const r = rooms[ri];
      const grp = new THREE.Group();
      grp.name = r.shell || `Room_${r.index}`;
      grp.userData.nodeKind = 'room';
      grp.userData.meta = `${r.props.length}p / ${r.portals.length}d`;
      if (r.shell && (this.s3dMeshCache.has(r.shell) || s3dMap.has(r.shell))) {
        const shellGrp = this._buildS3DGroup(s3dMap.get(r.shell), r.shell);
        if (!shellGrp.userData._matFresh) allMatsFresh = false;
        shellGrp.userData.nodeKind = 'shell';
        grp.add(shellGrp);
      }
      for (const p of r.props) {
        if (!p.name || (!this.s3dMeshCache.has(p.name) && !s3dMap.has(p.name))) continue;
        const pg = this._buildS3DGroup(s3dMap.get(p.name), p.name);
        if (!pg.userData._matFresh) allMatsFresh = false;
        pg.userData.nodeKind = 'prop';
        pg.position.set(p.pos[0], p.pos[1], p.pos[2]);
        pg.rotation.y = (p.rotYDeg || 0) * Math.PI / 180;
        grp.add(pg);
      }
      this._addWecFloors(grp, r);
      roomGroups.set(r.index, grp);
      const b = new THREE.Box3().setFromObject(grp);
      if (b.isEmpty()) b.set(new THREE.Vector3(-120, -60, -120), new THREE.Vector3(120, 60, 120));
      boxes.set(r.index, b);
      if (typeof onProgress === 'function') onProgress(ri + 1, rooms.length);
      if (ri % 3 === 2 && ri + 1 < rooms.length) await yieldToUi();
    }

    const placed = new Map();
    const totalPortals = rooms.reduce((s, r) => s + (r.portals?.length || 0), 0);
    if (totalPortals > 0) {
      const byIdx = new Map(rooms.map(r => [r.index, r]));
      const dirs = { L: [-1, 0], R: [1, 0], T: [0, -1], B: [0, 1] };
      const gap = 80;
      const queue = [];
      placed.set(rooms[0].index, { x: 0, z: 0 });
      queue.push(rooms[0].index);
      while (queue.length) {
        const curIdx = queue.shift();
        const cur = byIdx.get(curIdx);
        const cp = placed.get(curIdx);
        const cb = boxes.get(curIdx);
        const cw = cb.max.x - cb.min.x, cd = cb.max.z - cb.min.z;
        for (const pt of (cur.portals || [])) {
          if (placed.has(pt.dst) || !boxes.has(pt.dst)) continue;
          const db = boxes.get(pt.dst);
          const dw = db.max.x - db.min.x, dd = db.max.z - db.min.z;
          const [dx, dz] = dirs[pt.side] || [1, 0];
          placed.set(pt.dst, {
            x: cp.x + dx * ((cw + dw) * 0.5 + gap),
            z: cp.z + dz * ((cd + dd) * 0.5 + gap),
          });
          queue.push(pt.dst);
        }
      }
      let nextX = 0;
      for (const p of placed.values()) nextX = Math.max(nextX, p.x);
      nextX += 900;
      for (const r of rooms) {
        if (!placed.has(r.index)) {
          placed.set(r.index, { x: nextX, z: 0 });
          nextX += 900;
        }
      }
      for (let it = 0; it < 16; it++) {
        let moved = false;
        for (let i = 0; i < rooms.length; i++) {
          for (let j = i + 1; j < rooms.length; j++) {
            const a = rooms[i].index, b = rooms[j].index;
            const pa = placed.get(a), pb = placed.get(b);
            const ba = boxes.get(a), bb = boxes.get(b);
            const minX = ((ba.max.x - ba.min.x) + (bb.max.x - bb.min.x)) * 0.5 + gap * 0.6;
            const minZ = ((ba.max.z - ba.min.z) + (bb.max.z - bb.min.z)) * 0.5 + gap * 0.6;
            const ox = minX - Math.abs(pb.x - pa.x);
            const oz = minZ - Math.abs(pb.z - pa.z);
            if (ox > 0 && oz > 0) {
              if (ox < oz) {
                const s = pb.x >= pa.x ? 1 : -1;
                pa.x -= s * ox * 0.5; pb.x += s * ox * 0.5;
              } else {
                const s = pb.z >= pa.z ? 1 : -1;
                pa.z -= s * oz * 0.5; pb.z += s * oz * 0.5;
              }
              moved = true;
            }
          }
        }
        if (!moved) break;
      }
    } else {
      const cols = Math.ceil(Math.sqrt(rooms.length));
      rooms.forEach((r, i) => {
        placed.set(r.index, { x: (i % cols) * 1200, z: Math.floor(i / cols) * 1000 });
      });
    }
    return { roomGroups, placed, boxes, usedPortals: totalPortals > 0, totalPortals, allMatsFresh };
  }

  async showWec(wecEntry, roomIndex = null, { onProgress } = {}) {
    if (!this.session) return null;
    const seq = ++this._loadSeq;
    const isStale = () => seq !== this._loadSeq;
    const src = this.session.raw || this.session;
    const wec = await src.getWec(wecEntry);
    if (!wec || isStale()) return null;
    if (roomIndex === null) {
      const layout = await this._solveRoomLayout(wec.rooms, { onProgress, isStale });
      if (!layout || isStale()) return null;
      this.clear();
      for (const r of wec.rooms) {
        const grp = layout.roomGroups.get(r.index);
        const pos = layout.placed.get(r.index);
        const box = layout.boxes.get(r.index);
        const c = box.getCenter(new THREE.Vector3());
        grp.position.set(pos.x - c.x, 0, pos.z - c.z);
        this.rootGroup.add(grp);
      }
      this.activeS3DAnimations = this._collectS3DAnimations();
      this.animFrame = 0;
      this.animAcc = 0;
      this.animPlaying = true;
      this.animDefaultFps = DEFAULT_ANIMATION_FPS;
      this.animFps = this.animDefaultFps;
      this.curTag = `wec:${wec.level}:all`;
      if (!layout.allMatsFresh) {
        this._applyMaterialModes();
      } else {
        if (this.showWireOverlay) this._ensureWireOverlay();
        this.wireOverlayGroup.visible = this.showWireOverlay && this.renderMode !== 'wireframe';
        this.requestRender();
      }
      for (const track of this.activeS3DAnimations) this._applyS3DAnimationFrame(track, 0);
      this._syncBbox();
      this.fitCamera(true);
      this.onHudUpdate({ selection: `${wec.level} · ${wec.rooms.length} rooms · ${layout.usedPortals ? 'portal BFS' : 'grid'}` });
      return { wec, room: null, usedPortals: layout.usedPortals, totalPortals: layout.totalPortals };
    }
    const r = wec.rooms.find(x => x.index === roomIndex);
    if (!r) return null;
    const names = [r.shell, ...(r.props || []).map((p) => p.name)].filter(Boolean);
    const s3dMap = await this._loadS3DBatch(names, { onProgress, isStale });
    if (!s3dMap || isStale()) return null;
    this.clear();
    const grp = new THREE.Group();
    grp.name = r.shell || `Room_${r.index}`;
    grp.userData.nodeKind = 'room';
    grp.userData.meta = `${r.props.length}p / ${r.portals.length}d`;
    let allMatsFresh = true;
    if (r.shell && (this.s3dMeshCache.has(r.shell) || s3dMap.has(r.shell))) {
      const shellGrp = this._buildS3DGroup(s3dMap.get(r.shell), r.shell);
      if (!shellGrp.userData._matFresh) allMatsFresh = false;
      shellGrp.userData.nodeKind = 'shell';
      grp.add(shellGrp);
    }
    for (const p of r.props) {
      if (!p.name || (!this.s3dMeshCache.has(p.name) && !s3dMap.has(p.name))) continue;
      const pg = this._buildS3DGroup(s3dMap.get(p.name), p.name);
      if (!pg.userData._matFresh) allMatsFresh = false;
      pg.userData.nodeKind = 'prop';
      pg.position.set(p.pos[0], p.pos[1], p.pos[2]);
      pg.rotation.y = (p.rotYDeg || 0) * Math.PI / 180;
      grp.add(pg);
    }
    this._addWecFloors(grp, r);
    this.rootGroup.add(grp);
    this.activeS3DAnimations = this._collectS3DAnimations();
    this.animFrame = 0;
    this.animAcc = 0;
    this.animPlaying = true;
    this.animDefaultFps = DEFAULT_ANIMATION_FPS;
    this.animFps = this.animDefaultFps;
    this.curTag = `wec:${wec.level}:${r.index}`;
    if (!allMatsFresh) {
      this._applyMaterialModes();
    } else {
      if (this.showWireOverlay) this._ensureWireOverlay();
      this.wireOverlayGroup.visible = this.showWireOverlay && this.renderMode !== 'wireframe';
      this.requestRender();
    }
    for (const track of this.activeS3DAnimations) this._applyS3DAnimationFrame(track, 0);
    this._syncBbox();
    this.fitCamera(true);
    this.onHudUpdate({ selection: `${wec.level} · ${r.shell} · ${r.props.length} props · ${r.portals.length} portals` });
    return { wec, room: r, usedPortals: false, totalPortals: r.portals.length };
  }
}
