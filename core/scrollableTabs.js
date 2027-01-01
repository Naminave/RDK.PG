/* RDK.PG — Contextual horizontal scrollable tab strip
 * Ported from RDK Hub's RdkScrollableTabs (zero-build ES module, GitHub Pages safe):
 * - Always-mounted left/right borderless chevron overlay buttons (zero layout shift)
 * - Edge-aware gradient fade mask strictly on overflowed side(s)
 * - Pointer hold+drag scrolling with >6px drag guard & click suppression
 * - Inertial flick glide + time-corrected exponential lerp motion on arrow/wheel steps
 * - ResizeObserver + MutationObserver to auto-adapt when panels resize, languages change, or tabs are added
 */

const instances = new Map();

function makeChevronIcon(direction) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'rdk-scroll-chev');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', direction === 'left' ? '#i-chev-l' : '#i-chev-r');
  svg.appendChild(use);
  return svg;
}

function getActiveTabElement(container) {
  return (
    container.querySelector('[data-tab-active="true"]') ||
    container.querySelector('.active') ||
    container.querySelector('[aria-selected="true"]') ||
    container.querySelector('[aria-pressed="true"]')
  );
}

/**
 * Enhances a horizontal tab strip element in-place by wrapping it in a
 * zero-layout-shift scrollable viewport with contextual chevrons and edge fades.
 * Safe to call repeatedly on the same element (idempotent).
 */
export function enhanceScrollableTabs(trackEl, options = {}) {
  if (!trackEl || !(trackEl instanceof HTMLElement)) return null;
  if (instances.has(trackEl)) {
    const existing = instances.get(trackEl);
    existing.refresh();
    return existing;
  }

  const arrowSize = options.arrowSize || trackEl.getAttribute('data-rdk-scroll-tabs') || 'sm';
  const stepRatio = Number(options.stepRatio) || 0.78;
  const fadeSizePx = Number(options.fadeSizePx) || (arrowSize === 'sm' ? 22 : 26);
  const labelLeft = options.labelLeft || 'Desplazar pestañas a la izquierda';
  const labelRight = options.labelRight || 'Desplazar pestañas a la derecha';
  const chevronZonePx = arrowSize === 'sm' ? 22 : 26;
  const fadeEndPx = Math.max(chevronZonePx + 10, fadeSizePx + (arrowSize === 'sm' ? 10 : 14));

  // Build wrapper around trackEl preserving its exact DOM slot and flex/box behavior
  const host = document.createElement('div');
  host.className = `rdk-scroll-tabs${arrowSize === 'md' ? ' is-md' : ' is-sm'}`;
  if (trackEl.classList.contains('seg-group')) host.classList.add('is-seg');
  if (trackEl.classList.contains('assets-filter-group')) host.classList.add('is-full');
  if (trackEl.classList.contains('center-nav-desktop')) host.classList.add('is-center-nav');
  if (trackEl.classList.contains('meta-subtabs')) host.classList.add('is-meta-subtabs');
  if (trackEl.classList.contains('dock-tabs')) host.classList.add('is-dock-tabs');
  if (trackEl.classList.contains('pane-tabs-track')) host.classList.add('is-pane-tabs');

  // If this track itself is a framed segmented control (.seg-group), move the chrome onto host
  // so the chevrons and edge fades sit cleanly inside the border without double borders.
  const transferChrome = trackEl.classList.contains('seg-group');
  if (transferChrome) {
    host.classList.add('has-seg-chrome');
    trackEl.classList.add('rdk-scroll-chrome-lifted');
  }

  const scroller = document.createElement('div');
  scroller.className = 'rdk-scroll-tabs-viewport';

  const parent = trackEl.parentNode;
  if (!parent) return null;
  parent.insertBefore(host, trackEl);

  const btnLeft = document.createElement('button');
  btnLeft.type = 'button';
  btnLeft.className = 'rdk-scroll-tabs-btn is-left';
  btnLeft.tabIndex = -1;
  btnLeft.setAttribute('aria-hidden', 'true');
  btnLeft.setAttribute('aria-label', labelLeft);
  btnLeft.appendChild(makeChevronIcon('left'));

  const btnRight = document.createElement('button');
  btnRight.type = 'button';
  btnRight.className = 'rdk-scroll-tabs-btn is-right';
  btnRight.tabIndex = -1;
  btnRight.setAttribute('aria-hidden', 'true');
  btnRight.setAttribute('aria-label', labelRight);
  btnRight.appendChild(makeChevronIcon('right'));

  trackEl.classList.add('rdk-scroll-tabs-track');
  scroller.appendChild(trackEl);
  host.append(btnLeft, scroller, btnRight);

  let canLeft = false;
  let canRight = false;
  let animRaf = null;
  let targetScroll = 0;
  let currentScroll = 0;
  let lastFrameTime = 0;
  let isAnimating = false;
  let wasDragged = false;
  let clearDraggedTimer = null;
  let lastActiveEl = getActiveTabElement(trackEl);

  const drag = {
    active: false,
    pointerId: -1,
    startX: 0,
    startScrollLeft: 0,
    moved: false,
    lastX: 0,
    lastTime: 0,
    velocityPxPerMs: 0,
  };

  function updateEdgeState() {
    const maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    const left = scroller.scrollLeft;
    const nextLeft = maxScroll > 4 && left > 2;
    const nextRight = maxScroll > 4 && left < maxScroll - 2;
    const overflows = maxScroll > 4;

    if (nextLeft !== canLeft) {
      canLeft = nextLeft;
      btnLeft.classList.toggle('is-visible', canLeft);
      btnLeft.tabIndex = canLeft ? 0 : -1;
      btnLeft.setAttribute('aria-hidden', String(!canLeft));
    }
    if (nextRight !== canRight) {
      canRight = nextRight;
      btnRight.classList.toggle('is-visible', canRight);
      btnRight.tabIndex = canRight ? 0 : -1;
      btnRight.setAttribute('aria-hidden', String(!canRight));
    }
    host.classList.toggle('is-overflowing', overflows);

    let mask = '';
    if (canLeft && canRight) {
      const mid = Math.round(chevronZonePx * 0.55);
      mask = `linear-gradient(to right, transparent 0px, rgba(0,0,0,0.08) ${mid}px, black ${fadeEndPx}px, black calc(100% - ${fadeEndPx}px), rgba(0,0,0,0.08) calc(100% - ${mid}px), transparent 100%)`;
    } else if (canLeft) {
      const mid = Math.round(chevronZonePx * 0.55);
      mask = `linear-gradient(to right, transparent 0px, rgba(0,0,0,0.08) ${mid}px, black ${fadeEndPx}px, black 100%)`;
    } else if (canRight) {
      const mid = Math.round(chevronZonePx * 0.55);
      mask = `linear-gradient(to right, black 0px, black calc(100% - ${fadeEndPx}px), rgba(0,0,0,0.08) calc(100% - ${mid}px), transparent 100%)`;
    }
    scroller.style.maskImage = mask;
    scroller.style.webkitMaskImage = mask;
  }

  function stopAnimation() {
    if (animRaf !== null) {
      cancelAnimationFrame(animRaf);
      animRaf = null;
    }
    isAnimating = false;
  }

  function animateScrollTo(rawTarget) {
    const maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    const clampedTarget = Math.max(0, Math.min(maxScroll, rawTarget));
    if (!isAnimating) currentScroll = scroller.scrollLeft;
    targetScroll = clampedTarget;
    isAnimating = true;
    lastFrameTime = performance.now();
    if (animRaf !== null) return;

    const tick = (now) => {
      if (!isAnimating) {
        animRaf = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000));
      lastFrameTime = now;
      const diff = targetScroll - currentScroll;
      if (Math.abs(diff) <= 0.6) {
        scroller.scrollLeft = targetScroll;
        currentScroll = targetScroll;
        isAnimating = false;
        animRaf = null;
        updateEdgeState();
        return;
      }
      const factor = 1 - Math.exp(-15 * dt);
      currentScroll += diff * factor;
      scroller.scrollLeft = currentScroll;
      updateEdgeState();
      animRaf = requestAnimationFrame(tick);
    };
    animRaf = requestAnimationFrame(tick);
  }

  function revealActiveIfChanged(force = false) {
    if (drag.active) return;
    const activeEl = getActiveTabElement(trackEl);
    if (!activeEl) return;
    if (!force && activeEl === lastActiveEl) return;
    lastActiveEl = activeEl;

    const maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    if (maxScroll <= 4) return;
    const scRect = scroller.getBoundingClientRect();
    const elRect = activeEl.getBoundingClientRect();
    const safeEdge = fadeSizePx + 10;
    if (elRect.left < scRect.left + safeEdge) {
      animateScrollTo(scroller.scrollLeft + (elRect.left - (scRect.left + safeEdge)));
    } else if (elRect.right > scRect.right - safeEdge) {
      animateScrollTo(scroller.scrollLeft + (elRect.right - (scRect.right - safeEdge)));
    }
  }

  function handleStep(direction, e) {
    e.preventDefault();
    e.stopPropagation();
    const base = isAnimating ? targetScroll : scroller.scrollLeft;
    const stepPx = Math.max(100, Math.round(scroller.clientWidth * stepRatio));
    animateScrollTo(direction === 'right' ? base + stepPx : base - stepPx);
  }

  const onLeftClick = (e) => handleStep('left', e);
  const onRightClick = (e) => handleStep('right', e);
  const stopProp = (e) => e.stopPropagation();
  btnLeft.addEventListener('click', onLeftClick);
  btnRight.addEventListener('click', onRightClick);
  btnLeft.addEventListener('pointerdown', stopProp);
  btnRight.addEventListener('pointerdown', stopProp);

  const onScroll = () => updateEdgeState();
  scroller.addEventListener('scroll', onScroll, { passive: true });

  const onPointerDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (scroller.scrollWidth <= scroller.clientWidth + 2) return;
    stopAnimation();
    if (clearDraggedTimer !== null) {
      window.clearTimeout(clearDraggedTimer);
      clearDraggedTimer = null;
    }
    wasDragged = false;
    drag.active = true;
    drag.pointerId = e.pointerId;
    drag.startX = e.clientX;
    drag.startScrollLeft = scroller.scrollLeft;
    drag.moved = false;
    drag.lastX = e.clientX;
    drag.lastTime = performance.now();
    drag.velocityPxPerMs = 0;
  };

  const onPointerMove = (e) => {
    if (!drag.active || drag.pointerId !== e.pointerId) return;
    const totalDx = e.clientX - drag.startX;
    if (!drag.moved && Math.abs(totalDx) > 6) {
      drag.moved = true;
      wasDragged = true;
      host.classList.add('is-dragging');
      try {
        scroller.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer events */
      }
    }
    if (drag.moved) {
      e.preventDefault();
      const now = performance.now();
      const dt = Math.max(4, now - drag.lastTime);
      const instantV = (e.clientX - drag.lastX) / dt;
      drag.velocityPxPerMs = drag.velocityPxPerMs * 0.4 + instantV * 0.6;
      drag.lastX = e.clientX;
      drag.lastTime = now;
      scroller.scrollLeft = drag.startScrollLeft - totalDx;
      updateEdgeState();
    }
  };

  const finishDrag = (e) => {
    if (!drag.active || drag.pointerId !== e.pointerId) return;
    if (drag.moved) {
      try {
        if (scroller.hasPointerCapture(e.pointerId)) {
          scroller.releasePointerCapture(e.pointerId);
        }
      } catch {
        /* ignore */
      }
      wasDragged = true;
      if (clearDraggedTimer !== null) window.clearTimeout(clearDraggedTimer);
      clearDraggedTimer = window.setTimeout(() => {
        wasDragged = false;
        clearDraggedTimer = null;
      }, 90);
      if (Math.abs(drag.velocityPxPerMs) > 0.14) {
        animateScrollTo(scroller.scrollLeft - drag.velocityPxPerMs * 210);
      }
    }
    drag.active = false;
    drag.moved = false;
    host.classList.remove('is-dragging');
  };

  const onClickCapture = (e) => {
    if (wasDragged) {
      e.preventDefault();
      e.stopPropagation();
      wasDragged = false;
    }
  };

  const onWheel = (e) => {
    if (scroller.scrollWidth <= scroller.clientWidth + 2) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 1) return;
    e.preventDefault();
    const base = isAnimating ? targetScroll : scroller.scrollLeft;
    animateScrollTo(base + delta * 1.15);
  };

  scroller.addEventListener('pointerdown', onPointerDown);
  scroller.addEventListener('pointermove', onPointerMove);
  scroller.addEventListener('pointerup', finishDrag);
  scroller.addEventListener('pointercancel', finishDrag);
  scroller.addEventListener('click', onClickCapture, true);
  scroller.addEventListener('wheel', onWheel, { passive: false });

  const ro =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          updateEdgeState();
        })
      : null;
  ro?.observe(scroller);
  ro?.observe(trackEl);

  const mo =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          updateEdgeState();
          revealActiveIfChanged(false);
        })
      : null;
  mo?.observe(trackEl, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'aria-selected', 'aria-pressed', 'hidden', 'disabled'],
  });

  const api = {
    host,
    scroller,
    track: trackEl,
    refresh: (reveal = false) => {
      updateEdgeState();
      if (reveal) revealActiveIfChanged(true);
    },
    setLabels: (left, right) => {
      if (left) btnLeft.setAttribute('aria-label', left);
      if (right) btnRight.setAttribute('aria-label', right);
    },
    destroy: () => {
      stopAnimation();
      if (clearDraggedTimer !== null) window.clearTimeout(clearDraggedTimer);
      ro?.disconnect();
      mo?.disconnect();
      btnLeft.removeEventListener('click', onLeftClick);
      btnRight.removeEventListener('click', onRightClick);
      btnLeft.removeEventListener('pointerdown', stopProp);
      btnRight.removeEventListener('pointerdown', stopProp);
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('pointerdown', onPointerDown);
      scroller.removeEventListener('pointermove', onPointerMove);
      scroller.removeEventListener('pointerup', finishDrag);
      scroller.removeEventListener('pointercancel', finishDrag);
      scroller.removeEventListener('click', onClickCapture, true);
      scroller.removeEventListener('wheel', onWheel);
      trackEl.classList.remove('rdk-scroll-tabs-track', 'rdk-scroll-chrome-lifted');
      if (host.parentNode) {
        host.parentNode.insertBefore(trackEl, host);
        host.remove();
      }
      instances.delete(trackEl);
    },
  };

  instances.set(trackEl, api);
  requestAnimationFrame(() => {
    updateEdgeState();
    revealActiveIfChanged(true);
  });

  return api;
}

export function initScrollableTabs(options = {}) {
  const nodes = document.querySelectorAll('[data-rdk-scroll-tabs]');
  const list = [];
  for (const el of nodes) {
    const api = enhanceScrollableTabs(el, {
      labelLeft: options.labelLeft,
      labelRight: options.labelRight,
    });
    if (api) list.push(api);
  }
  return list;
}

export function refreshAllScrollableTabs(reveal = false) {
  for (const api of instances.values()) {
    api.refresh(reveal);
  }
}

export function updateScrollableTabsLabels(labelLeft, labelRight) {
  for (const api of instances.values()) {
    api.setLabels(labelLeft, labelRight);
  }
}

export function installGlobalScrollableTabsApi() {
  const api = {
    enhance: enhanceScrollableTabs,
    init: initScrollableTabs,
    refreshAll: refreshAllScrollableTabs,
    setLabels: updateScrollableTabsLabels,
  };
  if (typeof window !== 'undefined') {
    window.RDKScrollableTabs = api;
  }
  return api;
}
