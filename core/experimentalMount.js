const DISC_IMAGE_RE = /\.(?:bin|img|iso)$/i;
const DISC_PLATFORMS = new Set(['psx', 'mips']);

export function shouldTrySelectedParserForDisc(file, moduleCtx, enabled) {
  return Boolean(
    enabled
    && DISC_IMAGE_RE.test(String(file?.name || ''))
    && DISC_PLATFORMS.has(moduleCtx?.config?.platform)
    && typeof moduleCtx?.plugin?.canMount === 'function'
    && typeof moduleCtx?.plugin?.mount === 'function'
  );
}

export function resolvedDiscHasDifferentGame(resolved, currentGameId) {
  const resolvedGameId = resolved?.gameMeta?.game_id || resolved?.entry?.game_id;
  return Boolean(resolvedGameId && resolvedGameId !== currentGameId);
}
