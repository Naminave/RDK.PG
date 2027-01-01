/**
 * PLOT Editor Bridge Layer for RDK.PG (v2/v3).
 * Coordinates Undo/Redo command history, dirty asset patches, and write/encode hooks
 * exposed by PSX & PLOTSuite modules while keeping PLAY read-only fallback clean.
 */
import { EditorCommandStack } from './commandStack.js';

export class EditorBridge {
  constructor() {
    this.commands = new EditorCommandStack();
    this.textureOverrides = new Map(); // key -> { canvas, meta, originalCanvas }
    this.modelPatches = new Map();     // key -> patch descriptor
    this.session = null;
    this.config = null;
  }

  attachSession(session, config) {
    this.session = session;
    this.config = config;
    this.commands.clear();
    this.textureOverrides.clear();
    this.modelPatches.clear();
  }

  getCapabilities() {
    const caps = this.session?.caps || {};
    const rw = Boolean(caps.editTextures || caps.editModels || caps.editLevels || caps.plotEditor);
    return {
      mode: rw ? 'read-write' : 'read-only-export',
      canEditTextures: Boolean(caps.editTextures),
      canEditModels: Boolean(caps.editModels),
      canEditLevels: Boolean(caps.editLevels),
      canEditPlot: Boolean(caps.plotEditor),
      canExportDisc: Boolean(caps.exportDisc),
      canImportExternalMaps: Boolean(caps.externalMaps),
      pendingExternal: !rw,
    };
  }

  /**
   * Queues a reversible in-memory texture override (e.g. PNG replacement before re-encoding).
   * If the active module implements replaceTexture(), delegates encoding automatically.
   */
  applyTextureOverride(key, newCanvas, previousCanvas = null) {
    const prev = this.textureOverrides.get(key)?.canvas || previousCanvas;
    this.commands.execute({
      label: `Replace texture ${key}`,
      do: () => {
        this.textureOverrides.set(key, { canvas: newCanvas, originalCanvas: prev });
      },
      undo: () => {
        if (prev && prev !== previousCanvas) {
          this.textureOverrides.set(key, { canvas: prev, originalCanvas: previousCanvas });
        } else {
          this.textureOverrides.delete(key);
        }
      },
    });
  }

  async commitToModule() {
    if (!this.session?.raw) return { ok: false, reason: 'no-session' };
    const raw = this.session.raw;
    if (typeof raw.exportPatchedDisc === 'function') {
      const blob = await raw.exportPatchedDisc({
        textures: Object.fromEntries(this.textureOverrides),
        models: Object.fromEntries(this.modelPatches),
      });
      this.commands.markSaved();
      return { ok: true, blob };
    }
    return { ok: false, reason: 'module-readonly' };
  }
}
