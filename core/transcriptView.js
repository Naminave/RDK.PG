/**
 * PLOTSuite Reader, Teleprompter (PLAY) & Unit Editor (PLOT) view for RDK.PG.
 * Supports PlotHeadlessSnapshot/1.0, UniversalTranscriptDB/1.0, PlotBookProject,
 * and PlotThemeDefinition works mounted via plotsuiteUniversalParser.
 */

import {
  exportBytesFile,
  exportJsonFile,
  exportMarkdownFile,
  exportPlotPackage,
} from '../editor/exporters.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatClock(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function appendInlineFormatted(parent, lineText) {
  const text = String(lineText || '');
  const tokenRe = /(==[^=]+==|\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g;
  let cursor = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > cursor) {
      parent.appendChild(document.createTextNode(text.slice(cursor, match.index)));
    }
    const tok = match[0];
    if (tok.startsWith('==') && tok.endsWith('==')) {
      parent.appendChild(el('mark', 'plot-hl', tok.slice(2, -2)));
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parent.appendChild(el('strong', '', tok.slice(2, -2)));
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      parent.appendChild(el('em', '', tok.slice(1, -1)));
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      parent.appendChild(el('code', 'reader-inline-code mono', tok.slice(1, -1)));
    } else {
      parent.appendChild(document.createTextNode(tok));
    }
    cursor = match.index + tok.length;
  }
  if (cursor < text.length) {
    parent.appendChild(document.createTextNode(text.slice(cursor)));
  }
}

function appendRichMarkdown(container, rawText) {
  const src = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```mermaid\b/i.test(line.trim())) {
      const blockLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        blockLines.push(lines[i]);
        i++;
      }
      const box = el('div', 'mermaid-block');
      box.appendChild(el('div', 'mermaid-block-head mono', 'MERMAID DIAGRAM'));
      box.appendChild(el('pre', 'mermaid-block-code mono', blockLines.join('\n')));
      container.appendChild(box);
      i++;
      continue;
    }
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim().toUpperCase() || 'CODE';
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      const box = el('div', 'reader-code-block');
      box.appendChild(el('div', 'reader-code-head mono', lang));
      box.appendChild(el('pre', 'reader-code-pre mono', codeLines.join('\n')));
      container.appendChild(box);
      i++;
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      const tag = hMatch[1].length === 1 ? 'h3' : hMatch[1].length === 2 ? 'h4' : 'h5';
      const h = el(tag, 'reader-heading');
      appendInlineFormatted(h, hMatch[2]);
      container.appendChild(h);
      i++;
      continue;
    }
    if (line.trim().startsWith('>')) {
      const q = el('blockquote', 'reader-quote');
      appendInlineFormatted(q, line.trim().replace(/^>\s?/, ''));
      container.appendChild(q);
      i++;
      continue;
    }
    const p = el('p', 'reader-paragraph');
    appendInlineFormatted(p, line);
    container.appendChild(p);
    i++;
  }
}

export function renderTranscriptView(
  containerEl,
  {
    session = null,
    config = null,
    t = (k) => k,
    onSelectBoard = null,
    onApplyPlotTheme = null,
    onNotify = null,
    onPlotEdited = null,
    initialMode = '',
    initialBoardId = '',
    showPlotTools = false,
  } = {}
) {
  if (!containerEl) return;

  if (typeof containerEl._cleanupReader === 'function') {
    containerEl._cleanupReader();
    containerEl._cleanupReader = null;
  }
  containerEl.innerHTML = '';

  const isPlotSession = Boolean(
    session && (typeof session.listBoards === 'function' || session.caps?.plotsuite || session.caps?.transcripts)
  );
  if (!isPlotSession) {
    const empty = el('div', 'empty-state-inline', t('reader.empty'));
    containerEl.appendChild(empty);
    return;
  }

  const work = session.getWork?.() || null;
  const boards = session.listBoards?.() || [];
  const themes = session.listThemes?.() || [];
  const allNotes = session.listNotes?.({}) || [];

  const ui = containerEl._readerState || {
    boardId: initialBoardId || work?.activeBoardId || boards[0]?.id || '',
    mode: initialMode || 'reader', // 'reader' | 'teleprompter' | 'plot-editor'
    surface: 'theme',              // 'theme' | 'paper' | 'sepia' | 'dark'
    fontFamily: 'serif',           // 'serif' | 'sans' | 'mono'
    fontSize: 16,
    showCommentary: true,
    wpm: Number(config?.plotsuite?.teleprompter_wpm_default) || 140,
    cueIdx: 0,
    playing: false,
    elapsedMs: 0,
    selectedThemeId: work?.activeThemeId || themes[0]?.id || '',
  };
  if (initialMode) ui.mode = initialMode;
  if (initialBoardId) ui.boardId = initialBoardId;
  const hasPlotBookTools = Boolean(showPlotTools && session.caps?.plotsuite);
  const canEditUnits = Boolean(hasPlotBookTools && typeof session.updateTranscriptUnit === 'function');
  if (!canEditUnits && ui.mode === 'plot-editor') ui.mode = 'reader';
  if (!boards.some((b) => b.id === ui.boardId) && boards[0]) {
    ui.boardId = boards[0].id;
  }
  containerEl._readerState = ui;
  containerEl.dataset.boardId = ui.boardId || '';
  containerEl.dataset.readerMode = ui.mode || 'reader';

  let cueTimer = 0;
  let tickTimer = 0;
  let cleanupObserver = null;

  const stopPlayback = () => {
    if (cueTimer) {
      clearTimeout(cueTimer);
      cueTimer = 0;
    }
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = 0;
    }
    ui.playing = false;
  };

  containerEl._cleanupReader = () => {
    stopPlayback();
    cleanupObserver?.disconnect();
    cleanupObserver = null;
  };

  if (typeof MutationObserver !== 'undefined' && containerEl.parentElement) {
    cleanupObserver = new MutationObserver(() => {
      if (!document.body.contains(containerEl)) {
        containerEl._cleanupReader?.();
      }
    });
    cleanupObserver.observe(document.body, { childList: true, subtree: true });
  }

  const root = el('div', 'reader-workbench');
  root.dataset.readerSurface = ui.surface;

  const rerender = () => {
    stopPlayback();
    renderTranscriptView(containerEl, {
      session,
      config,
      t,
      onSelectBoard,
      onApplyPlotTheme,
      onNotify,
      onPlotEdited,
      showPlotTools,
    });
  };

  // --- 1. Top Toolbar: Title, Board Switcher, PLAY/PLOT Mode Tabs, Exports ---
  const topbar = el('div', 'reader-topbar');
  const titleWrap = el('div', 'reader-title-group');
  const workTitle = el(
    'h2',
    'reader-work-title',
    hasPlotBookTools ? (work?.title || config?.title || t('reader.defaultTitle')) : t('reader.defaultTitle')
  );
  const workSub = el(
    'div',
    'reader-work-sub mono',
    hasPlotBookTools
      ? [work?.author, `${boards.length} board(s)`, `${allNotes.length} note(s)`, work?.sourceKind || 'plotsuite'].filter(Boolean).join(' · ')
      : ''
  );
  titleWrap.append(workTitle, workSub);

  const controls = el('div', 'reader-controls-row');
  if (boards.length) {
    const boardSel = document.createElement('select');
    boardSel.className = 'select compact reader-board-select';
    boardSel.setAttribute('aria-label', t('reader.boardLabel'));
    for (const b of boards) {
      const opt = document.createElement('option');
      opt.value = b.id;
      const g = session.evaluateGate?.('board', b.id);
      const lockMark = g && !g.unlocked ? '[LOCKED] ' : '';
      opt.textContent = `${lockMark}#${String(b.sequenceNumber).padStart(2, '0')} · ${b.title}`;
      if (b.id === ui.boardId) opt.selected = true;
      boardSel.appendChild(opt);
    }
    boardSel.addEventListener('change', (e) => {
      ui.boardId = e.target.value;
      ui.cueIdx = 0;
      ui.elapsedMs = 0;
      containerEl.dataset.boardId = ui.boardId || '';
      onSelectBoard?.(ui.boardId);
      rerender();
    });
    controls.appendChild(boardSel);
  }

  const modeSeg = el('div', 'seg-group reader-mode-seg');
  const modeDefs = [
    { id: 'reader', label: t('reader.modeReader'), role: 'PLAY' },
    { id: 'teleprompter', label: t('reader.modeTeleprompter'), role: 'PLAY' },
  ];
  if (canEditUnits) modeDefs.push({ id: 'plot-editor', label: t('reader.modeEditor'), role: 'PLOT' });
  for (const m of modeDefs) {
    const btn = el('button', `seg-btn${ui.mode === m.id ? ' active' : ''}`, `${m.role} · ${m.label}`);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      ui.mode = m.id;
      rerender();
    });
    modeSeg.appendChild(btn);
  }
  controls.appendChild(modeSeg);

  const exportRow = el('div', 'reader-export-row');
  exportRow.hidden = !hasPlotBookTools;
  const btnTdb = el('button', 'btn compact', '.plottranscript.json');
  btnTdb.type = 'button';
  btnTdb.addEventListener('click', async () => {
    const board = session.getBoard?.(ui.boardId);
    if (!board) return;
    const out = await session.exportAsset?.(`board:${board.id}`, 'json');
    if (out?.bytes) {
      exportBytesFile(out.bytes, out.filename, out.mimeType);
      onNotify?.(`${t('export.done')}: ${out.filename}`, 'info');
    } else if (session.exportTranscriptDB) {
      const db = session.exportTranscriptDB(board.id);
      exportJsonFile(db, `${board.id}.plottranscript.json`);
      onNotify?.(`${t('export.done')}: ${board.id}.plottranscript.json`, 'info');
    }
  });
  const btnBook = el('button', 'btn compact', '.plotbook.json');
  btnBook.type = 'button';
  btnBook.addEventListener('click', async () => {
    const out = await session.exportAsset?.('snapshot', 'json');
    if (out?.bytes) {
      exportBytesFile(out.bytes, out.filename, out.mimeType);
      onNotify?.(`${t('export.done')}: ${out.filename}`, 'info');
    }
  });
  const btnMd = el('button', 'btn compact', '.md');
  btnMd.type = 'button';
  btnMd.addEventListener('click', async () => {
    const board = session.getBoard?.(ui.boardId);
    if (!board) return;
    const out = await session.exportAsset?.(`board:${board.id}`, 'md');
    if (out?.bytes) {
      exportBytesFile(out.bytes, out.filename, out.mimeType);
      onNotify?.(`${t('export.done')}: ${out.filename}`, 'info');
    } else {
      const md = `# ${board.title}\n\n${board.transcripts.map((u) => u.text).join('\n\n')}`;
      exportMarkdownFile(md, `${board.id}.md`);
      onNotify?.(`${t('export.done')}: ${board.id}.md`, 'info');
    }
  });
  const btnPack = el('button', 'btn primary compact', 'ZIP Pack');
  btnPack.type = 'button';
  btnPack.addEventListener('click', async () => {
    const board = session.getBoard?.(ui.boardId);
    if (!board) return;
    const db = session.exportTranscriptDB?.(board.id) || null;
    const md = `# ${board.title}\n\n${board.transcripts.map((u) => u.text).join('\n\n')}`;
    const res = await exportPlotPackage({
      snapshot: work?.rawOriginal || null,
      transcriptDb: db,
      markdown: md,
      baseName: work?.id || board.id,
    });
    onNotify?.(`${t('export.done')}: ${res.filename}`, 'info');
  });
  exportRow.append(btnTdb, btnBook, btnMd, btnPack);

  topbar.append(titleWrap, controls, exportRow);
  root.appendChild(topbar);

  // --- 2. Style & Theme Strip (Reader Surface, Font, Scale, PLOTThemes) ---
  const styleBar = el('div', 'reader-style-bar');
  const surfaceGroup = el('div', 'seg-group');
  for (const [val, label] of [
    ['theme', t('reader.surfaceTheme')],
    ['paper', 'Paper'],
    ['sepia', 'Sepia'],
    ['dark', 'Dark'],
  ]) {
    const b = el('button', `seg-btn${ui.surface === val ? ' active' : ''}`, label);
    b.type = 'button';
    b.addEventListener('click', () => {
      ui.surface = val;
      rerender();
    });
    surfaceGroup.appendChild(b);
  }

  const fontGroup = el('div', 'seg-group');
  for (const [fKey, fLbl] of [['serif', 'Serif'], ['sans', 'Sans'], ['mono', 'Mono']]) {
    const b = el('button', `seg-btn${ui.fontFamily === fKey ? ' active' : ''}`, fLbl);
    b.type = 'button';
    b.addEventListener('click', () => {
      ui.fontFamily = fKey;
      rerender();
    });
    fontGroup.appendChild(b);
  }

  const scaleWrap = el('div', 'reader-scale-wrap');
  const btnDec = el('button', 'btn compact', 'A-');
  btnDec.type = 'button';
  btnDec.addEventListener('click', () => {
    ui.fontSize = Math.max(13, ui.fontSize - 1);
    rerender();
  });
  const scaleLbl = el('span', 'mono reader-scale-lbl', `${ui.fontSize}px`);
  const btnInc = el('button', 'btn compact', 'A+');
  btnInc.type = 'button';
  btnInc.addEventListener('click', () => {
    ui.fontSize = Math.min(26, ui.fontSize + 1);
    rerender();
  });
  scaleWrap.append(btnDec, scaleLbl, btnInc);

  styleBar.append(surfaceGroup, fontGroup, scaleWrap);

  if (hasPlotBookTools && themes.length && typeof onApplyPlotTheme === 'function') {
    const themeWrap = el('div', 'reader-theme-wrap');
    const thSel = document.createElement('select');
    thSel.className = 'select compact';
    thSel.setAttribute('aria-label', 'PLOTTheme');
    for (const th of themes) {
      const opt = document.createElement('option');
      opt.value = th.id;
      opt.textContent = `${th.label} (${th.defaultTone || 'dark'})`;
      if (th.id === ui.selectedThemeId) opt.selected = true;
      thSel.appendChild(opt);
    }
    const applyBtn = el('button', 'btn compact', t('reader.applyTheme'));
    applyBtn.type = 'button';
    applyBtn.addEventListener('click', () => {
      const found = themes.find((item) => item.id === thSel.value);
      if (!found) return;
      ui.selectedThemeId = found.id;
      onApplyPlotTheme(found);
      onNotify?.(`${t('reader.themeApplied')}: ${found.label}`, 'info');
    });
    themeWrap.append(thSel, applyBtn);
    styleBar.appendChild(themeWrap);
  }
  root.appendChild(styleBar);

  // --- 3. Resolve Active Board & Check Board Access Gate ---
  const board = session.getBoard?.(ui.boardId) || boards.find((b) => b.id === ui.boardId) || boards[0] || null;
  if (!board) {
    root.appendChild(el('div', 'empty-state-inline', t('reader.empty')));
    containerEl.appendChild(root);
    return;
  }

  const boardGate = session.evaluateGate?.('board', board.id) || { unlocked: true };
  if (!boardGate.unlocked) {
    const gateCard = el('div', 'reader-gate-card');
    const head = el('div', 'reader-gate-head');
    head.innerHTML = '<svg class="ic"><use href="#i-lock"/></svg>';
    head.appendChild(el('strong', '', `${board.title} — ${t('reader.lockedBoard')}`));
    gateCard.appendChild(head);
    const reason = boardGate.question || board.reservedReason || t('reader.enterGateHint');
    gateCard.appendChild(el('p', 'reader-gate-hint', reason));

    const form = el('form', 'reader-gate-form');
    const input = document.createElement('input');
    input.className = 'input compact';
    input.type = boardGate.mode === 'pin' ? 'password' : 'text';
    input.placeholder = boardGate.mode === 'riddle' ? t('reader.riddlePlaceholder') : t('reader.pinPlaceholder');
    const submitBtn = el('button', 'btn primary compact', t('reader.unlock'));
    submitBtn.type = 'submit';
    const errLbl = el('div', 'reader-gate-err');
    errLbl.hidden = true;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const res = session.unlockGate?.('board', board.id, input.value);
      if (res?.unlocked) {
        onNotify?.(`${t('reader.unlocked')}: ${board.title}`, 'info');
        rerender();
      } else {
        errLbl.textContent = t('reader.invalidAttempt');
        errLbl.hidden = false;
      }
    });
    form.append(input, submitBtn);
    gateCard.append(form, errLbl);
    root.appendChild(gateCard);
    containerEl.appendChild(root);
    return;
  }

  // --- 4. Render Active Mode Body ---
  const surface = el('div', `reader-surface surface-${ui.surface} font-${ui.fontFamily}`);
  surface.style.setProperty('--reader-font-size', `${ui.fontSize}px`);

  const boardMetaRow = el('div', 'reader-board-meta');
  boardMetaRow.appendChild(el('h3', 'reader-board-title', `#${String(board.sequenceNumber).padStart(2, '0')} · ${board.title}`));
  const tags = [board.sceneLocation, board.timeTransition, board.semanticColor].filter(Boolean);
  if (tags.length) {
    boardMetaRow.appendChild(el('span', 'reader-board-sub mono', tags.join(' · ')));
  }
  surface.appendChild(boardMetaRow);
  if (board.synopsis) {
    surface.appendChild(el('p', 'reader-board-synopsis', board.synopsis));
  }

  if (board.creatorCommentary) {
    const commWrap = el('div', 'reader-commentary-box');
    const toggleBtn = el('button', 'btn compact', ui.showCommentary ? t('reader.hideCommentary') : t('reader.showCommentary'));
    toggleBtn.type = 'button';
    toggleBtn.addEventListener('click', () => {
      ui.showCommentary = !ui.showCommentary;
      rerender();
    });
    commWrap.appendChild(toggleBtn);
    if (ui.showCommentary) {
      const p = el('div', 'reader-commentary-body');
      appendRichMarkdown(p, board.creatorCommentary.text || board.creatorCommentary);
      commWrap.appendChild(p);
    }
    surface.appendChild(commWrap);
  }

  if (ui.mode === 'teleprompter') {
    const queue = session.buildTeleprompterQueue?.(board.id, ui.wpm) || [];
    if (!queue.length) {
      surface.appendChild(el('div', 'empty-state-inline', t('reader.noUnits')));
    } else {
      ui.cueIdx = Math.max(0, Math.min(queue.length - 1, ui.cueIdx));
      const tpBar = el('div', 'teleprompter-bar');
      const playBtn = el('button', 'btn primary compact', ui.playing ? t('video.pause') : t('video.play'));
      playBtn.type = 'button';
      const restartBtn = el('button', 'btn compact', t('video.restart'));
      restartBtn.type = 'button';
      const prevBtn = el('button', 'btn compact', '◀');
      prevBtn.type = 'button';
      const nextBtn = el('button', 'btn compact', '▶');
      nextBtn.type = 'button';

      const wpmWrap = el('label', 'teleprompter-wpm mono');
      const wpmLbl = el('span', '', `${ui.wpm} WPM`);
      const wpmSlider = document.createElement('input');
      wpmSlider.type = 'range';
      wpmSlider.min = '90';
      wpmSlider.max = '220';
      wpmSlider.step = '5';
      wpmSlider.value = String(ui.wpm);
      wpmWrap.append(wpmLbl, wpmSlider);

      const clock = el('span', 'teleprompter-clock mono', `${formatClock(ui.elapsedMs)} · ${ui.cueIdx + 1}/${queue.length}`);
      tpBar.append(playBtn, restartBtn, prevBtn, nextBtn, wpmWrap, clock);
      surface.appendChild(tpBar);

      const progTrack = el('div', 'teleprompter-progress');
      const progFill = el('div', 'teleprompter-progress-fill');
      progTrack.appendChild(progFill);
      surface.appendChild(progTrack);

      const cueList = el('div', 'teleprompter-cues');
      const cueEls = queue.map((cue, idx) => {
        const card = el('div', `teleprompter-cue${idx === ui.cueIdx ? ' active' : ''}`);
        const cHead = el('div', 'teleprompter-cue-head mono');
        cHead.appendChild(el('span', '', `#${idx + 1}${cue.speaker ? ` · ${cue.speaker}` : ''}${cue.toneTag ? ` · [${cue.toneTag}]` : ''}`));
        cHead.appendChild(el('span', '', `${cue.effectiveWpm || ui.wpm} WPM · ${(cue.durationMs / 1000).toFixed(1)}s`));
        const cBody = el('div', 'teleprompter-cue-body');
        appendRichMarkdown(cBody, cue.text);
        card.append(cHead, cBody);
        card.addEventListener('click', () => {
          ui.cueIdx = idx;
          syncCueHighlight();
        });
        cueList.appendChild(card);
        return card;
      });
      surface.appendChild(cueList);

      const syncCueHighlight = () => {
        cueEls.forEach((c, idx) => {
          c.classList.toggle('active', idx === ui.cueIdx);
          if (idx === ui.cueIdx) c.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
        const pct = queue.length > 1 ? Math.round((ui.cueIdx / (queue.length - 1)) * 100) : 100;
        progFill.style.width = `${pct}%`;
        clock.textContent = `${formatClock(ui.elapsedMs)} · ${ui.cueIdx + 1}/${queue.length}`;
        playBtn.textContent = ui.playing ? t('video.pause') : t('video.play');
      };

      const scheduleNextCue = () => {
        if (!ui.playing) return;
        const cue = queue[ui.cueIdx];
        const baseWpm = Number(cue?.effectiveWpm) || ui.wpm;
        const scaledMs = Math.max(800, Math.round((cue.durationMs || 2500) * (baseWpm / Math.max(60, ui.wpm))));
        cueTimer = setTimeout(() => {
          if (!ui.playing) return;
          if (ui.cueIdx + 1 < queue.length) {
            ui.cueIdx += 1;
            syncCueHighlight();
            scheduleNextCue();
          } else {
            stopPlayback();
            syncCueHighlight();
          }
        }, scaledMs);
      };

      const startPlayback = () => {
        stopPlayback();
        ui.playing = true;
        tickTimer = setInterval(() => {
          ui.elapsedMs += 250;
          clock.textContent = `${formatClock(ui.elapsedMs)} · ${ui.cueIdx + 1}/${queue.length}`;
        }, 250);
        syncCueHighlight();
        scheduleNextCue();
      };

      playBtn.addEventListener('click', () => {
        if (ui.playing) {
          stopPlayback();
          syncCueHighlight();
        } else {
          startPlayback();
        }
      });
      restartBtn.addEventListener('click', () => {
        ui.cueIdx = 0;
        ui.elapsedMs = 0;
        if (ui.playing) startPlayback();
        else syncCueHighlight();
      });
      prevBtn.addEventListener('click', () => {
        ui.cueIdx = Math.max(0, ui.cueIdx - 1);
        syncCueHighlight();
      });
      nextBtn.addEventListener('click', () => {
        ui.cueIdx = Math.min(queue.length - 1, ui.cueIdx + 1);
        syncCueHighlight();
      });
      wpmSlider.addEventListener('input', (e) => {
        ui.wpm = Number(e.target.value) || 140;
        wpmLbl.textContent = `${ui.wpm} WPM`;
        if (ui.playing) {
          clearTimeout(cueTimer);
          scheduleNextCue();
        }
      });
      syncCueHighlight();
    }
  } else if (ui.mode === 'plot-editor') {
    const editorHint = el('div', 'reader-editor-banner', t('reader.editorHint'));
    surface.appendChild(editorHint);
    for (const unit of (board.transcripts || [])) {
      const card = el('div', 'plot-unit-editor');
      const uHead = el('div', 'plot-unit-head mono');
      uHead.appendChild(el('span', '', `Unit #${unit.orderIndex + 1} · ${unit.id}`));

      const spkIn = document.createElement('input');
      spkIn.className = 'input compact';
      spkIn.value = unit.speaker || '';
      spkIn.placeholder = 'Speaker';

      const toneIn = document.createElement('input');
      toneIn.className = 'input compact';
      toneIn.value = unit.toneTag || '';
      toneIn.placeholder = 'Tone';

      const wpmIn = document.createElement('input');
      wpmIn.className = 'input compact plot-wpm-input';
      wpmIn.type = 'number';
      wpmIn.min = '60';
      wpmIn.max = '320';
      wpmIn.value = String(unit.teleprompterSpeedWpm || ui.wpm);

      const fieldsRow = el('div', 'plot-unit-fields');
      fieldsRow.append(spkIn, toneIn, wpmIn);

      const ta = document.createElement('textarea');
      ta.className = 'input plot-unit-textarea mono';
      ta.rows = Math.max(3, Math.min(10, String(unit.text || '').split('\n').length + 1));
      ta.value = unit.text || '';

      const saveRow = el('div', 'plot-unit-actions');
      const saveBtn = el('button', 'btn primary compact', t('reader.saveUnit'));
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', () => {
        const updated = session.updateTranscriptUnit?.(board.id, unit.id, {
          text: ta.value,
          speaker: spkIn.value.trim(),
          toneTag: toneIn.value.trim(),
          teleprompterSpeedWpm: Math.max(60, Math.min(320, Number(wpmIn.value) || ui.wpm)),
        });
        if (updated) {
          onPlotEdited?.({ boardId: board.id, unitId: unit.id, unit: updated });
          onNotify?.(`${t('reader.savedUnit')}: ${unit.id}`, 'info');
          rerender();
        }
      });
      saveRow.appendChild(saveBtn);
      card.append(uHead, fieldsRow, ta, saveRow);
      surface.appendChild(card);
    }
  } else {
    // Default PLAY Reader view
    for (const unit of (board.transcripts || [])) {
      const unitCard = el('article', 'reader-unit-card');
      const uMetaParts = [`#${unit.orderIndex + 1}`];
      if (unit.timecode) uMetaParts.push(unit.timecode);
      if (unit.speaker) uMetaParts.push(unit.speaker);
      if (unit.toneTag) uMetaParts.push(unit.toneTag);
      if (Array.isArray(unit.tags) && unit.tags.length) uMetaParts.push(unit.tags.map((tg) => `#${tg}`).join(' '));
      if (unit.origin) uMetaParts.push(unit.origin);
      if (unit.teleprompterSpeedWpm) uMetaParts.push(`${unit.teleprompterSpeedWpm} WPM`);
      unitCard.appendChild(el('div', 'reader-unit-meta mono', uMetaParts.join(' · ')));

      const uGate = session.evaluateGate?.('unit', unit.id) || { unlocked: true };
      if (!uGate.unlocked) {
        const secBox = el('div', 'reader-secret-unit');
        secBox.appendChild(el('span', 'mono', t('reader.lockedUnit')));
        const f = el('form', 'reader-gate-form');
        const inp = document.createElement('input');
        inp.className = 'input compact';
        inp.type = 'password';
        inp.placeholder = t('reader.pinPlaceholder');
        const btn = el('button', 'btn compact', t('reader.unlock'));
        btn.type = 'submit';
        f.addEventListener('submit', (e) => {
          e.preventDefault();
          const res = session.unlockGate?.('unit', unit.id, inp.value);
          if (res?.unlocked) rerender();
          else onNotify?.(t('reader.invalidAttempt'), 'warn');
        });
        f.append(inp, btn);
        secBox.appendChild(f);
        unitCard.appendChild(secBox);
      } else {
        const body = el('div', 'reader-unit-body');
        appendRichMarkdown(body, unit.text);
        unitCard.appendChild(body);
      }
      surface.appendChild(unitCard);
    }
  }

  root.appendChild(surface);

  // --- 5. Linked Notes & Media Attachments Drawer ---
  const unitNoteIds = new Set(
    (board.transcripts || []).flatMap((u) => Array.isArray(u.linkedNoteIds) ? u.linkedNoteIds : [])
  );
  const relevantNotes = allNotes.filter((n) => (
    n.boardId === board.id || unitNoteIds.has(n.id) || (!n.boardId && n.scope === 'book')
  ));
  if (relevantNotes.length) {
    const notesSection = el('section', 'reader-notes-section');
    notesSection.appendChild(el('h4', 'reader-notes-title', `${t('reader.notesTitle')} (${relevantNotes.length})`));
    const grid = el('div', 'reader-notes-grid');
    for (const note of relevantNotes) {
      const nCard = el('article', 'reader-note-card');
      nCard.appendChild(
        el('div', 'reader-note-head', `${note.title} · ${(note.type || 'idea').toUpperCase()}`)
      );
      const nGate = session.evaluateGate?.('note', note.id) || { unlocked: true };
      if (!nGate.unlocked) {
        const form = el('form', 'reader-gate-form');
        const inp = document.createElement('input');
        inp.className = 'input compact';
        inp.type = 'password';
        inp.placeholder = t('reader.pinPlaceholder');
        const btn = el('button', 'btn compact', t('reader.unlock'));
        btn.type = 'submit';
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const res = session.unlockGate?.('note', note.id, inp.value);
          if (res?.unlocked) rerender();
          else onNotify?.(t('reader.invalidAttempt'), 'warn');
        });
        form.append(inp, btn);
        nCard.appendChild(form);
      } else {
        const body = el('div', 'reader-note-body');
        appendRichMarkdown(body, note.content);
        nCard.appendChild(body);
        for (const att of (note.attachments || [])) {
          if (att.type === 'audio' && att.dataUrl) {
            const audioWrap = el('div', 'reader-att-audio');
            audioWrap.appendChild(el('div', 'mono reader-att-label', att.title || 'Audio Note'));
            const audio = document.createElement('audio');
            audio.controls = true;
            audio.preload = 'metadata';
            audio.src = att.dataUrl;
            audioWrap.appendChild(audio);
            nCard.appendChild(audioWrap);
          } else if (att.type === 'image' && att.dataUrl) {
            const imgWrap = el('div', 'reader-att-img');
            const img = document.createElement('img');
            img.src = att.dataUrl;
            img.alt = att.title || note.title;
            img.loading = 'lazy';
            imgWrap.appendChild(img);
            nCard.appendChild(imgWrap);
          }
        }
      }
      grid.appendChild(nCard);
    }
    notesSection.appendChild(grid);
    root.appendChild(notesSection);
  }

  containerEl.appendChild(root);
}
