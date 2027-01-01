/**
 * RDK.PG Metadata, Branding & Dependency Graph Studio.
 * Modeled on RDK Hub's ManifestStudioView + GraphBrandingView + rdkExternalMetadata.
 * Upgrades the Metadatos tab from a raw <pre> dump into a structured Studio with:
 * - RdkHudHeader branding banner (cover art, backdrop vignette, SHA-256 verification state)
 * - Sub-tabs: Resumen / Branding | Graph de Dependencias | Tabla de Assets | Manifiesto JSON
 * - Copy & download config.json / metadata pack actions
 */

import { extractConfigMetadata, sanitizeSafeUrl } from './pluginHost.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function formatCompactMetaJson(obj) {
  return JSON.stringify(obj, null, 2).replace(
    /\[\s*(-?\d+(?:\s*,\s*-?\d+)*)\s*\]/g,
    (_, inner) => `[${inner.replace(/\s+/g, ' ')}]`
  );
}

function buildPayload(moduleCtx, session) {
  if (!moduleCtx) return null;
  return {
    schema: moduleCtx.config?.schema || 'rdk-playground-config/v3',
    runtime: moduleCtx.runtime,
    config_url: moduleCtx.configUrl,
    parser_url: moduleCtx.parserUrl,
    branding: extractConfigMetadata(moduleCtx.config),
    ...(session ? {
      capabilities: session.capabilities || [],
      session: session.summary || null,
      unused_s3d: session.listUnusedS3D ? session.listUnusedS3D() : [],
    } : {}),
    config: moduleCtx.config,
  };
}

function makeKvItem(label, value, { mono = true, accent = false } = {}) {
  const row = el('div', 'meta-kv-item');
  row.appendChild(el('span', 'meta-kv-k', label));
  const val = el('span', `meta-kv-v${mono ? ' mono' : ''}${accent ? ' accent' : ''}`, value || '—');
  row.appendChild(val);
  return row;
}

export function renderMetadataStudio({
  heroEl,
  bodyEl,
  activeSubTab = 'summary',
  moduleCtx = null,
  session = null,
  unifiedAssets = [],
  internalManifest = null,
  t = (k) => k,
  onCopyJson,
  onDownloadConfig,
  onDownloadBundle,
  onConnectPreset,
}) {
  if (!heroEl || !bodyEl) return;
  heroEl.innerHTML = '';
  bodyEl.innerHTML = '';

  if (!moduleCtx) {
    const empty = el('div', 'meta-empty-card');
    empty.appendChild(el('h3', '', t('meta.noModuleTitle')));
    empty.appendChild(el('p', '', t('meta.noModuleDesc')));
    if (onConnectPreset) {
      const btn = el('button', 'btn primary compact', t('compat.button'));
      btn.type = 'button';
      btn.addEventListener('click', onConnectPreset);
      empty.appendChild(btn);
    }
    bodyEl.appendChild(empty);

    if (internalManifest?.modules) {
      const card = el('section', 'meta-card');
      card.appendChild(
        el(
          'h3',
          'meta-card-title',
          `RDK.PG Internal Modules (${Object.keys(internalManifest.modules).length} · ${internalManifest.buildHash || 'es-esm'})`
        )
      );
      const kv = el('div', 'meta-kv-grid');
      for (const [id, m] of Object.entries(internalManifest.modules)) {
        kv.appendChild(
          makeKvItem(
            `${id} (${m.group})`,
            `${m.entry} · v${m.version} · ${m.hotReloadable ? 'hot-reload' : 'shell'}`
          )
        );
      }
      card.appendChild(kv);
      bodyEl.appendChild(card);
    }
    return;
  }

  const cfg = moduleCtx.config || {};
  const meta = moduleCtx.meta || extractConfigMetadata(cfg);
  const payload = buildPayload(moduleCtx, session);

  // 1. RdkHudHeader-inspired Branding Banner
  const backdropUrl = sanitizeSafeUrl(cfg.backdrop_url || cfg.cover_url || '', { allowRelative: false });
  if (backdropUrl) {
    const bg = el('div', 'meta-hero-bg');
    bg.style.backgroundImage = `url("${backdropUrl}")`;
    heroEl.appendChild(bg);
  }
  heroEl.appendChild(el('div', 'meta-hero-scrim'));

  const heroRow = el('div', 'meta-hero-content');
  const artWrap = el('div', 'meta-hero-art');
  const coverUrl = sanitizeSafeUrl(cfg.cover_url || cfg.icon_url || '', { allowRelative: false });
  if (coverUrl) {
    const img = document.createElement('img');
    img.src = coverUrl;
    img.alt = cfg.title || 'Cover';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      artWrap.textContent = String(cfg.platform || 'RDK').toUpperCase().slice(0, 4);
    });
    artWrap.appendChild(img);
  } else {
    artWrap.textContent = String(cfg.platform || 'RDK').toUpperCase().slice(0, 4);
  }

  const info = el('div', 'meta-hero-info');
  const titleLine = el('div', 'meta-hero-title-row');
  titleLine.appendChild(el('h2', '', cfg.title || cfg.game_id || 'Module'));
  const hasSha = Boolean(cfg.integrity?.parser_sha256 || cfg.integrity?.config_sha256);
  titleLine.appendChild(
    el(
      'span',
      `meta-sha-tag mono ${hasSha ? 'ok' : 'neutral'}`,
      hasSha ? t('meta.shaVerified') : t('meta.shaUndeclared')
    )
  );
  info.appendChild(titleLine);

  const subParts = [
    cfg.game_id,
    String(cfg.platform || '').toUpperCase(),
    `${moduleCtx.plugin?.id || cfg.parser_id}@${moduleCtx.plugin?.version || meta.version || '1.0.0'}`,
    moduleCtx.runtime,
  ].filter(Boolean);
  info.appendChild(el('div', 'meta-hero-sub mono', subParts.join(' · ')));

  if (meta.description) {
    info.appendChild(el('p', 'meta-hero-desc', meta.description));
  }

  const actions = el('div', 'meta-hero-actions');
  const copyBtn = el('button', 'btn compact', t('meta.copyJson'));
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', () => onCopyJson?.(formatCompactMetaJson(payload)));

  const dlCfgBtn = el('button', 'btn compact', 'config.json');
  dlCfgBtn.type = 'button';
  dlCfgBtn.addEventListener('click', () => onDownloadConfig?.(cfg));

  const dlPackBtn = el('button', 'btn primary compact', t('meta.exportPack'));
  dlPackBtn.type = 'button';
  dlPackBtn.addEventListener('click', () => onDownloadBundle?.(payload));

  actions.append(copyBtn, dlCfgBtn, dlPackBtn);
  heroRow.append(artWrap, info, actions);
  heroEl.appendChild(heroRow);

  // 2. Active Sub-Tab Body
  if (activeSubTab === 'summary') {
    const grid = el('div', 'meta-cards-grid');

    const cardIdentity = el('section', 'meta-card');
    cardIdentity.appendChild(el('h3', 'meta-card-title', t('meta.sectionIdentity')));
    const kv1 = el('div', 'meta-kv-grid');
    kv1.append(
      makeKvItem('Game ID', cfg.game_id),
      makeKvItem('Schema', `${cfg.schema} (v${cfg.schema_version || 3})`),
      makeKvItem('Platform', String(cfg.platform || '').toUpperCase()),
      makeKvItem('Parser ID', cfg.parser_id),
      makeKvItem('Runtime', moduleCtx.runtime, { accent: true }),
      makeKvItem('Version', meta.version || moduleCtx.plugin?.version || '1.0.0'),
      makeKvItem('Developer', meta.developer || meta.author || '—', { mono: false }),
      ...(meta.publisher ? [makeKvItem('Publisher', meta.publisher, { mono: false })] : []),
      ...(meta.engine ? [makeKvItem('Engine / Middleware', meta.engine.name || meta.engine.id, { mono: false })] : []),
      ...(meta.middleware?.length ? [makeKvItem('Middleware', meta.middleware.join(', '))] : []),
      ...(cfg.play_plot_role?.play ? [makeKvItem('PLAY (Runtime)', cfg.play_plot_role.play, { mono: false })] : []),
      ...(cfg.play_plot_role?.plot ? [makeKvItem('PLOT (Editor)', cfg.play_plot_role.plot, { mono: false })] : []),
      makeKvItem('Source', moduleCtx.custom ? 'Local / Custom' : 'Remote CDN/GitHub Pages'),
    );
    cardIdentity.appendChild(kv1);
    grid.appendChild(cardIdentity);

    const cardRegions = el('section', 'meta-card');
    cardRegions.appendChild(el('h3', 'meta-card-title', t('meta.sectionRegions')));
    const kv2 = el('div', 'meta-kv-grid');
    const regions = cfg.regions && typeof cfg.regions === 'object' ? Object.entries(cfg.regions) : [];
    for (const [regKey, regVal] of regions) {
      const desc = typeof regVal === 'string'
        ? regVal
        : (regVal?.exe || regVal?.boot || JSON.stringify(regVal));
      kv2.appendChild(makeKvItem(regKey, desc));
    }
    if (cfg.editions && typeof cfg.editions === 'object') {
      for (const [edKey, edVal] of Object.entries(cfg.editions)) {
        const desc = typeof edVal === 'string'
          ? edVal
          : `${edVal?.entry || edKey}${edVal?.format ? ` (${edVal.format})` : ''}`;
        kv2.appendChild(makeKvItem(`Edition:${edKey}`, desc));
      }
    }
    if (cfg.plotsuite && typeof cfg.plotsuite === 'object') {
      const ps = cfg.plotsuite;
      const flags = [
        ps.snapshot_schema,
        ps.transcript_db_version ? `TDB ${ps.transcript_db_version}` : '',
        ps.supports_teleprompter ? `Teleprompter ${ps.teleprompter_wpm_default || 140}WPM` : '',
        ps.default_theme ? `Theme:${ps.default_theme}` : '',
      ].filter(Boolean).join(' · ');
      kv2.appendChild(makeKvItem('PLOTSuite', flags || 'enabled'));
    }
    if (cfg.cli && typeof cfg.cli === 'object') {
      kv2.appendChild(makeKvItem('CLI / Headless', `${cfg.cli.list_method || 'listUnifiedAssets'} -> ${cfg.cli.export_method || 'exportAsset'}`));
    }
    if (cfg.ui_and_video) {
      const uiv = cfg.ui_and_video;
      const vidCnt = Array.isArray(uiv.videos) ? uiv.videos.length : 0;
      const demoCnt = Array.isArray(uiv.demo_input)
        ? uiv.demo_input.length
        : (uiv.demo_input && typeof uiv.demo_input === 'object' ? 1 : 0);
      kv2.appendChild(makeKvItem('ui_and_video', `${vidCnt} STR · ${uiv.bs_magic || '—'} · ${demoCnt} demo`));
    }
    if (meta.tags?.length) {
      kv2.appendChild(makeKvItem('Tags', meta.tags.join(' · '), { mono: false }));
    }
    if (session?.capabilities?.length) {
      kv2.appendChild(makeKvItem('Capabilities', session.capabilities.join(', ')));
    }
    cardRegions.appendChild(kv2);
    grid.appendChild(cardRegions);

    bodyEl.appendChild(grid);
    return;
  }

  if (activeSubTab === 'graph') {
    const graphWrap = el('div', 'meta-graph-grid');
    const pipeline = el('section', 'meta-card');
    pipeline.appendChild(el('h3', 'meta-card-title', t('meta.graphTitle')));
    pipeline.appendChild(el('p', 'meta-card-desc', t('meta.graphDesc')));

    const nodes = el('div', 'meta-graph-nodes');

    const makeNode = (badge, title, subtitle, detail, statusClass = '') => {
      const n = el('div', `meta-graph-node ${statusClass}`);
      const top = el('div', 'meta-graph-node-top');
      top.appendChild(el('span', 'meta-graph-kicker mono', badge));
      top.appendChild(el('span', 'meta-graph-detail mono', detail));
      n.append(top, el('div', 'meta-graph-title', title), el('div', 'meta-graph-sub mono', subtitle));
      return n;
    };

    const regionsCount = cfg.regions ? Object.keys(cfg.regions).length : 0;
    const editionsCount = cfg.editions ? Object.keys(cfg.editions).length : 0;
    const scopeSummary = regionsCount
      ? `${regionsCount} region(s)`
      : `${editionsCount || 1} edition(s)`;
    nodes.append(
      makeNode(
        '01 · CONFIG',
        `${cfg.title || cfg.game_id} (config.json)`,
        moduleCtx.configUrl || 'inline/local',
        `v${cfg.schema_version || 3} · ${scopeSummary}`,
        'ok'
      ),
      makeNode(
        '02 · PARSER ESM',
        `${moduleCtx.plugin?.id || cfg.parser_id} @ ${moduleCtx.plugin?.version || '1.0.0'}`,
        moduleCtx.parserUrl || 'local blob',
        cfg.integrity?.parser_sha256 ? `SHA256 ${String(cfg.integrity.parser_sha256).slice(0, 12)}...` : moduleCtx.runtime,
        'accent'
      ),
      makeNode(
        '03 · PLAY / PLOT SESSION',
        session ? `${session.summary?.exe || session.summary?.title || 'Session Mounted'}` : t('meta.awaitingDisc'),
        session ? `${session.summary?.entryCount ?? 0} entries · ${unifiedAssets.length} unified assets` : t('drop.subtitle'),
        session ? (session.summary?.region || 'READY') : 'STANDBY',
        session ? 'ok' : ''
      )
    );

    pipeline.appendChild(nodes);
    graphWrap.appendChild(pipeline);

    const recipeCard = el('section', 'meta-card');
    recipeCard.appendChild(el('h3', 'meta-card-title', t('meta.graphResolved')));
    const pre = el('pre', 'meta-pre');
    pre.textContent = formatCompactMetaJson({
      game_id: cfg.game_id,
      platform: cfg.platform,
      schema_version: cfg.schema_version || 3,
      runtime: moduleCtx.runtime,
      integrity: cfg.integrity || { algorithm: 'sha256', status: 'undeclared' },
      play_plot_role: cfg.play_plot_role || null,
      cli: cfg.cli || null,
      endpoints: {
        config: moduleCtx.configUrl,
        parser: moduleCtx.parserUrl,
      },
      session_summary: session?.summary || null,
      internal_modules: internalManifest
        ? {
            schema: internalManifest.schema,
            buildHash: internalManifest.buildHash,
            coreHash: internalManifest.coreHash,
            count: Object.keys(internalManifest.modules || {}).length,
            pending_external: internalManifest.externalContracts?.pendingModules || [],
          }
        : null,
    });
    recipeCard.appendChild(pre);
    graphWrap.appendChild(recipeCard);

    bodyEl.appendChild(graphWrap);
    return;
  }

  if (activeSubTab === 'table') {
    const card = el('section', 'meta-card');
    card.appendChild(el('h3', 'meta-card-title', `${t('meta.assetsTableTitle')} (${unifiedAssets.length})`));

    if (!unifiedAssets.length) {
      card.appendChild(el('p', 'meta-card-desc', t('meta.assetsTableEmpty')));
      bodyEl.appendChild(card);
      return;
    }

    const wrap = el('div', 'meta-table-wrap');
    const table = document.createElement('table');
    table.className = 'meta-table mono';
    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    for (const col of ['#', 'Asset', 'Kind', 'Format', 'Role', 'Source', 'Detail']) {
      htr.appendChild(el('th', '', col));
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    const maxRows = Math.min(unifiedAssets.length, 400);
    for (let i = 0; i < maxRows; i++) {
      const a = unifiedAssets[i];
      const tr = document.createElement('tr');
      tr.append(
        el('td', '', String(i + 1)),
        el('td', 'meta-td-name', a.name || a.id || '—'),
        el('td', '', a.kind || '—'),
        el('td', '', a.format || '—'),
        el('td', '', String(a.role || 'play').toUpperCase()),
        el('td', '', a.source || '—'),
        el('td', '', a.meta || '—')
      );
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    card.appendChild(wrap);
    if (unifiedAssets.length > maxRows) {
      card.appendChild(el('p', 'meta-card-desc', `Showing ${maxRows} / ${unifiedAssets.length} entries.`));
    }
    bodyEl.appendChild(card);
    return;
  }

  // Raw JSON Manifest sub-tab
  const pre = el('pre', 'meta-pre');
  pre.id = 'meta-json';
  pre.textContent = formatCompactMetaJson(payload);
  bodyEl.appendChild(pre);
}
