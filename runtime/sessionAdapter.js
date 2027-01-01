/**
 * Runtime Session Adapter for RDK.PG (v2/v3 ONLY — v1 removed).
 * Separates PLAY (Runtime playback/inspection/reader/teleprompter) capabilities
 * from PLOT (Editor authoring/mutation/export) capabilities across PSX & PLOTSuite sessions.
 */

export function inspectSessionCapabilities(rawSession, config = null) {
  const declared = new Set(Array.isArray(rawSession?.capabilities) ? rawSession.capabilities : []);
  const s = rawSession || {};
  const uiCfg = config?.ui_and_video || {};

  const caps = {
    // Core PLAY capabilities (3D/2D/Audio/Video)
    s3d: typeof s.listS3D === 'function' && typeof s.getS3D === 'function',
    packedS3d: declared.has('packed_s3d') || typeof s.listPackedS3D === 'function',
    m3d: typeof s.listM3D === 'function' && typeof s.loadM3D === 'function',
    m3a: typeof s.getM3A === 'function',
    wec: typeof s.listWEC === 'function' && typeof s.getWec === 'function',
    images: typeof s.loadImages === 'function',
    audioSpu: typeof s.listSfxBanks === 'function' && typeof s.decodeSfxBank === 'function',
    audioXa: typeof s.scanXaTracks === 'function' && typeof s.decodeXaTrackToWavBlob === 'function',
    videoStr: declared.has('video_str') || typeof s.listVideos === 'function',
    uiBs: declared.has('ui_bs') || typeof s.listBsScreens === 'function',
    demoInput: declared.has('demo_input') || typeof s.loadDemoInput === 'function' || typeof s.listDemoInputs === 'function',
    spriteAnimations: declared.has('sprite_animations') || typeof s.getSpriteAnimations === 'function' || typeof s.listSpriteAnimations === 'function',
    vertexColors: declared.has('vertex_colors'),

    // Headless & Unified Resource Contract (v2/v3)
    headlessResources: declared.has('headless_resources') || (typeof s.listResources === 'function' && typeof s.readResource === 'function'),
    unifiedAssets: declared.has('unified_assets') || typeof s.listUnifiedAssets === 'function',
    headlessExport: declared.has('headless_export') || typeof s.exportAsset === 'function',

    // PLOTSuite PLAY capabilities (Narrative / Reader / Teleprompter / Gates)
    plotsuite: config?.platform === 'plotsuite' || typeof s.listBoards === 'function' || typeof s.listTranscripts === 'function',
    transcripts: declared.has('transcripts') || typeof s.listTranscripts === 'function',
    teleprompter: declared.has('teleprompter') || typeof s.buildTeleprompterQueue === 'function',
    reader: declared.has('reader') || typeof s.listBoards === 'function',
    notes: declared.has('notes') || typeof s.listNotes === 'function',
    themes: declared.has('themes') || typeof s.listThemes === 'function',
    gates: declared.has('gates') || typeof s.evaluateGate === 'function',
    commentary: declared.has('commentary'),
    mermaid: declared.has('mermaid'),
    highlights: declared.has('highlights'),

    // PLOT Editor / Write capabilities (v2/v3)
    editTextures: declared.has('edit_textures') || typeof s.encodeTexture === 'function' || typeof s.replaceTexture === 'function',
    editModels: declared.has('edit_models') || typeof s.encodeS3D === 'function' || typeof s.encodeM3D === 'function',
    editLevels: declared.has('edit_levels') || typeof s.encodeWec === 'function',
    plotEditor: declared.has('plot_editor') || typeof s.updateTranscriptUnit === 'function' || typeof s.exportTranscriptDB === 'function',
    exportDisc: declared.has('export_iso') || typeof s.exportPatchedDisc === 'function' || typeof s.buildPatch === 'function',
    externalMaps: declared.has('map_import_export') || typeof s.importTileMap === 'function' || typeof s.exportTileMap === 'function',

    hasDeclaredUiVideo: Boolean(
      (Array.isArray(uiCfg.videos) && uiCfg.videos.length)
      || uiCfg.bs_magic
      || uiCfg.demo_input?.path
    ),
    schemaVersion: Number(config?.schema_version || 3),
  };

  caps.hasPlay = Boolean(caps.s3d || caps.images || caps.audioSpu || caps.audioXa || caps.transcripts || caps.reader);
  caps.hasPlot = Boolean(caps.editTextures || caps.editModels || caps.editLevels || caps.plotEditor || caps.exportDisc);
  return caps;
}

export function adaptSession(rawSession, config = null, unwrappedRaw = null) {
  if (!rawSession) return null;
  const caps = inspectSessionCapabilities(rawSession, config);
  return {
    raw: unwrappedRaw || rawSession,
    caps,
    ...rawSession,
    capabilities: Array.isArray(rawSession.capabilities) ? rawSession.capabilities : [],
  };
}
