/**
 * RDK.PG Dual-Mode Picture-in-Picture Controller.
 * Architecture ported from RDK Hub's rdkPipPortal.ts + WebGLGameContainer.tsx:
 * 1) Real OS Document Picture-in-Picture window (documentPictureInPicture.requestWindow)
 *    that adopts the live #vp-mount stage, clones active stylesheets cleanly, and restores
 *    the stage back on close without recreating the WebGL/WebGPU context.
 * 2) Interactive Docked Mini-PiP fallback inside the workspace when Document PiP is
 *    unavailable (e.g. inside iframes, Firefox, Safari, or mobile/Android) or toggled.
 */

export class RdkPipController {
  constructor({
    vpMountEl,
    sceneStageEl,
    dockedHostEl,
    dockedStageEl,
    dockedTitleEl,
    floatingOverlayEl = null,
    onStateChange,
    onRestoreResize,
    getTitle,
    getBackendLabel,
  }) {
    this.vpMountEl = vpMountEl;
    this.sceneStageEl = sceneStageEl;
    this.dockedHostEl = dockedHostEl;
    this.dockedStageEl = dockedStageEl;
    this.dockedTitleEl = dockedTitleEl;
    this.floatingOverlayEl = floatingOverlayEl;
    this._floatingOriginParent = floatingOverlayEl?.parentElement || null;
    this.onStateChange = onStateChange || (() => {});
    this.onRestoreResize = onRestoreResize || (() => {});
    this.getTitle = getTitle || (() => 'RDK.PG 3D');
    this.getBackendLabel = getBackendLabel || (() => 'WebGL2');

    this.mode = 'inline'; // 'inline' | 'docked' | 'os-pip'
    this.pipWindow = null;
    this._closing = false;
  }

  supportsOsDocumentPip() {
    if (typeof window === 'undefined') return false;
    const isTopLevel = window.self === window.top;
    return Boolean(
      isTopLevel &&
      'documentPictureInPicture' in window &&
      typeof window.documentPictureInPicture?.requestWindow === 'function'
    );
  }

  getMode() {
    return this.mode;
  }

  isActive() {
    return this.mode !== 'inline';
  }

  getActiveDocument() {
    if (this.pipWindow && !this.pipWindow.closed) return this.pipWindow.document;
    return document;
  }

  _notify() {
    this.onStateChange({
      mode: this.mode,
      active: this.mode !== 'inline',
      osSupported: this.supportsOsDocumentPip(),
    });
  }

  syncTitles() {
    const title = this.getTitle();
    if (this.dockedTitleEl) {
      this.dockedTitleEl.textContent = title;
    }
    if (this.pipWindow && !this.pipWindow.closed) {
      this.pipWindow.document.title = `${title} — RDK.PG PiP`;
      const lbl = this.pipWindow.document.getElementById('rdk-os-pip-title');
      if (lbl) lbl.textContent = `${title} · ${this.getBackendLabel()}`;
    }
  }

  restoreInline() {
    if (this._closing) return;
    this._closing = true;
    try {
      const win = this.pipWindow;
      this.pipWindow = null;
      if (
        this.floatingOverlayEl &&
        this._floatingOriginParent &&
        this.floatingOverlayEl.parentElement !== this._floatingOriginParent
      ) {
        this._floatingOriginParent.appendChild(this.floatingOverlayEl);
      }
      if (this.vpMountEl && this.sceneStageEl && this.vpMountEl.parentElement !== this.sceneStageEl) {
        this.sceneStageEl.appendChild(this.vpMountEl);
      }
      if (win && !win.closed) {
        try { win.close(); } catch {}
      }
      if (this.dockedHostEl) {
        this.dockedHostEl.hidden = true;
        this.dockedHostEl.classList.remove('open');
      }
      this.vpMountEl?.classList.remove('in-pip-stage');
      this.mode = 'inline';
      this._notify();
      requestAnimationFrame(() => {
        this.onRestoreResize();
      });
    } finally {
      this._closing = false;
    }
  }

  enterDockedPip() {
    if (!this.vpMountEl || !this.dockedHostEl || !this.dockedStageEl) return false;
    if (
      this.floatingOverlayEl &&
      this._floatingOriginParent &&
      this.floatingOverlayEl.parentElement !== this._floatingOriginParent
    ) {
      this._floatingOriginParent.appendChild(this.floatingOverlayEl);
    }
    if (this.pipWindow && !this.pipWindow.closed) {
      try { this.pipWindow.close(); } catch {}
      this.pipWindow = null;
    }
    this.dockedHostEl.hidden = false;
    this.dockedHostEl.classList.add('open');
    this.dockedStageEl.appendChild(this.vpMountEl);
    this.vpMountEl.classList.add('in-pip-stage');
    this.mode = 'docked';
    this.syncTitles();
    this._notify();
    requestAnimationFrame(() => {
      this.onRestoreResize();
    });
    return true;
  }

  async enterOsPip() {
    if (!this.supportsOsDocumentPip()) {
      return this.enterDockedPip();
    }
    if (this.pipWindow && !this.pipWindow.closed) {
      this.pipWindow.focus();
      return true;
    }
    try {
      const win = await window.documentPictureInPicture.requestWindow({
        width: 720,
        height: 460,
      });
      this.pipWindow = win;
      const doc = win.document;
      const title = this.getTitle();
      doc.title = `${title} — RDK.PG PiP`;

      try {
        doc.documentElement.className = document.documentElement.className;
        doc.documentElement.dataset.theme = document.documentElement.dataset.theme || 'dark';
        doc.documentElement.dataset.palette = document.documentElement.dataset.palette || 'amber';
        const hudOp = document.documentElement.style.getPropertyValue('--rdk-hud-opacity');
        if (hudOp) doc.documentElement.style.setProperty('--rdk-hud-opacity', hudOp);
        const ambientGradient = document.documentElement.style.getPropertyValue('--rdk-ambient-gradient');
        if (ambientGradient) doc.documentElement.style.setProperty('--rdk-ambient-gradient', ambientGradient);
        doc.body.className = document.body.className;
      } catch {}

      doc.body.style.margin = '0';
      doc.body.style.padding = '0';
      doc.body.style.width = '100vw';
      doc.body.style.height = '100vh';
      doc.body.style.overflow = 'hidden';
      doc.body.style.display = 'flex';
      doc.body.style.flexDirection = 'column';
      doc.body.style.background = 'var(--rdk-ambient-gradient, radial-gradient(ellipse at 50% 34%, var(--ambient-glow), transparent 72%) fixed), var(--bg-app, #09090b)';
      doc.body.style.color = 'var(--text, #f8fafc)';

      // Copy host stylesheets and resolve relative hrefs against document.baseURI (RDK Hub PiP pattern)
      const sheetWaits = [];
      Array.from(document.querySelectorAll('style, link[rel="stylesheet"]')).forEach((node) => {
        try {
          const cloned = node.cloneNode(true);
          if (cloned.tagName === 'LINK') {
            const rawHref = node.getAttribute('href');
            if (rawHref && document.baseURI) {
              cloned.href = new URL(rawHref, document.baseURI).href;
            }
            sheetWaits.push(new Promise((resolve) => {
              cloned.addEventListener('load', resolve, { once: true });
              cloned.addEventListener('error', resolve, { once: true });
              setTimeout(resolve, 600);
            }));
          }
          doc.head.appendChild(cloned);
        } catch {}
      });
      if (sheetWaits.length) {
        await Promise.race([
          Promise.all(sheetWaits),
          new Promise((r) => setTimeout(r, 650)),
        ]);
      }

      const hdr = doc.createElement('div');
      hdr.className = 'rdk-os-pip-bar rdk-hud-surface';

      const meta = doc.createElement('div');
      meta.className = 'rdk-os-pip-title mono';
      meta.id = 'rdk-os-pip-title';
      meta.textContent = `${title} · ${this.getBackendLabel()}`;

      const backBtn = doc.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'btn compact primary';
      backBtn.textContent = '↩ Dock';
      backBtn.addEventListener('click', () => this.restoreInline());

      hdr.append(meta, backBtn);

      const stage = doc.createElement('div');
      stage.className = 'rdk-os-pip-stage';

      doc.body.append(hdr, stage);
      stage.appendChild(this.vpMountEl);
      if (this.floatingOverlayEl) {
        doc.body.appendChild(this.floatingOverlayEl);
      }
      this.vpMountEl.classList.add('in-pip-stage');

      if (this.dockedHostEl) {
        this.dockedHostEl.hidden = true;
        this.dockedHostEl.classList.remove('open');
      }

      this.mode = 'os-pip';
      this._notify();

      win.addEventListener('pagehide', () => {
        this.restoreInline();
      }, { once: true });
      win.addEventListener('resize', () => {
        this.onRestoreResize();
      });

      requestAnimationFrame(() => {
        this.onRestoreResize();
      });
      return true;
    } catch {
      return this.enterDockedPip();
    }
  }

  async toggle({ preferDocked = false } = {}) {
    if (this.mode !== 'inline') {
      this.restoreInline();
      return 'inline';
    }
    if (preferDocked || !this.supportsOsDocumentPip()) {
      this.enterDockedPip();
      return this.mode;
    }
    await this.enterOsPip();
    return this.mode;
  }
}
