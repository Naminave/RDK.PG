/**
 * Incremental Web Audio streaming player for PSX `.STR` CD-XA ADPCM audio.
 * Fetches and decodes bounded sector spans on demand so playback starts in <300ms
 * over HttpRangeFile without downloading the full `.STR` audio track upfront.
 */

export function pcmInt16ToAudioBuffer(ctx, pcm, channels, sampleRate) {
  const chCount = channels === 1 ? 1 : 2;
  const frames = Math.floor((pcm?.length || 0) / chCount);
  if (!ctx || frames <= 0) return null;
  const buf = ctx.createBuffer(chCount, frames, sampleRate || 37800);
  if (chCount === 1) {
    const out = buf.getChannelData(0);
    for (let i = 0; i < frames; i++) out[i] = pcm[i] / 32768;
  } else {
    const left = buf.getChannelData(0);
    const right = buf.getChannelData(1);
    for (let i = 0; i < frames; i++) {
      const base = i * 2;
      left[i] = pcm[base] / 32768;
      right[i] = pcm[base + 1] / 32768;
    }
  }
  return buf;
}

export function createStrAudioStreamPlayer({
  readChunk,
  decodeChunk,
  totalDur = 0,
  initialChunkSectors = 128,
  streamChunkSectors = 256,
  lookaheadSec = 2.5,
  AudioContextCtor = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null,
} = {}) {
  if (typeof readChunk !== 'function' || typeof decodeChunk !== 'function' || !AudioContextCtor) {
    return null;
  }

  let ctx = null;
  let gainNode = null;
  let disposed = false;
  let paused = true;
  let ended = false;
  let volume = 1;
  let muted = false;
  let playbackRate = 1;

  let positionSec = 0;
  let anchorCtxTime = 0;
  let anchorMediaTime = 0;

  let totalSpan = 0;
  let nextRelSec = 0;
  let streamDone = false;
  let adpcmState = null;
  let streamGen = 0;
  let pumping = false;

  let nextCtxTime = 0;
  let nextMediaTime = 0;
  let preloadedFirst = null; // { buffer, nextRelSec, done, state, totalSpan }
  const activeNodes = new Set();

  const ensureContext = () => {
    if (disposed) return null;
    if (!ctx) {
      ctx = new AudioContextCtor();
      gainNode = ctx.createGain();
      gainNode.gain.value = muted ? 0 : volume;
      gainNode.connect(ctx.destination);
    }
    return ctx;
  };

  const applyGain = () => {
    if (gainNode && ctx) {
      gainNode.gain.setValueAtTime(muted ? 0 : volume, ctx.currentTime);
    }
  };

  const stopActiveNodes = () => {
    for (const node of activeNodes) {
      try { node.onended = null; node.stop(); } catch { /* ignore */ }
      try { node.disconnect(); } catch { /* ignore */ }
    }
    activeNodes.clear();
  };

  const getCurrentTime = () => {
    if (paused || !ctx) return positionSec;
    const elapsed = (ctx.currentTime - anchorCtxTime) * playbackRate;
    const cur = anchorMediaTime + Math.max(0, elapsed);
    return totalDur > 0 ? Math.min(totalDur, cur) : cur;
  };

  const estimateRelSecForTime = (timeSec) => {
    if (totalSpan <= 0 || totalDur <= 0 || timeSec <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, timeSec / totalDur));
    return Math.min(totalSpan, Math.floor(ratio * totalSpan));
  };

  const scheduleBuffer = (audioBuffer, gen) => {
    if (disposed || paused || gen !== streamGen || !ctx || !gainNode || !audioBuffer) return;
    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.015, nextCtxTime || now + 0.015);
    const node = ctx.createBufferSource();
    node.buffer = audioBuffer;
    node.playbackRate.value = playbackRate;
    node.connect(gainNode);
    activeNodes.add(node);
    node.onended = () => {
      activeNodes.delete(node);
      try { node.disconnect(); } catch { /* ignore */ }
      if (!disposed && !paused && gen === streamGen && streamDone && activeNodes.size === 0) {
        positionSec = totalDur > 0 ? Math.min(totalDur, nextMediaTime) : nextMediaTime;
        paused = true;
        ended = true;
      }
    };
    node.start(startAt);
    nextCtxTime = startAt + (audioBuffer.duration / playbackRate);
    nextMediaTime += audioBuffer.duration;
  };

  const fetchAndDecodeNext = async (rel, count, prevState, gen) => {
    if (disposed || gen !== streamGen) return null;
    const chunk = await readChunk(rel, count);
    if (disposed || gen !== streamGen || !chunk) return null;
    if (chunk.totalSpan > 0) totalSpan = chunk.totalSpan;
    if (!chunk.raw?.length || chunk.sectors <= 0) {
      return {
        buffer: null,
        nextRelSec: chunk.nextRelSec ?? rel,
        done: true,
        state: prevState,
        totalSpan: chunk.totalSpan || totalSpan,
      };
    }
    const dec = await decodeChunk(chunk, prevState);
    if (disposed || gen !== streamGen || !dec) return null;
    const audioCtx = ensureContext();
    const buffer = dec.pcm?.length ? pcmInt16ToAudioBuffer(audioCtx, dec.pcm, dec.channels, dec.sampleRate) : null;
    return {
      buffer,
      nextRelSec: chunk.nextRelSec,
      done: Boolean(chunk.done),
      state: dec.state || null,
      totalSpan: chunk.totalSpan || totalSpan,
    };
  };

  const pump = async (gen) => {
    if (pumping || paused || disposed || gen !== streamGen) return;
    pumping = true;
    try {
      while (!paused && !disposed && gen === streamGen && !streamDone) {
        const ahead = nextMediaTime - getCurrentTime();
        if (ahead >= lookaheadSec && activeNodes.size > 0) {
          await new Promise((r) => setTimeout(r, 120));
          continue;
        }
        const item = await fetchAndDecodeNext(nextRelSec, streamChunkSectors, adpcmState, gen);
        if (!item || paused || disposed || gen !== streamGen) break;
        nextRelSec = item.nextRelSec;
        adpcmState = item.state;
        streamDone = item.done;
        if (item.buffer) {
          scheduleBuffer(item.buffer, gen);
        } else if (streamDone && activeNodes.size === 0) {
          positionSec = totalDur > 0 ? Math.min(totalDur, nextMediaTime) : nextMediaTime;
          paused = true;
          ended = true;
          break;
        }
      }
    } finally {
      if (gen === streamGen) pumping = false;
    }
  };

  const prepare = async (startTimeSec = 0) => {
    if (disposed) return null;
    ensureContext();
    const gen = ++streamGen;
    positionSec = Math.max(0, Number(startTimeSec) || 0);
    ended = false;
    const rel = estimateRelSecForTime(positionSec);
    const first = await fetchAndDecodeNext(rel, initialChunkSectors, null, gen);
    if (!first || disposed || gen !== streamGen) return null;
    preloadedFirst = first;
    nextRelSec = first.nextRelSec;
    adpcmState = first.state;
    streamDone = first.done;
    return first;
  };

  const clampTargetSec = (val) => {
    const raw = Math.max(0, Number(val) || 0);
    return totalDur > 0 ? Math.min(totalDur, raw) : raw;
  };

  const resetStreamAt = (targetSec) => {
    streamGen += 1;
    pumping = false;
    stopActiveNodes();
    preloadedFirst = null;
    positionSec = clampTargetSec(targetSec);
    anchorMediaTime = positionSec;
    anchorCtxTime = ctx ? ctx.currentTime : 0;
    nextRelSec = estimateRelSecForTime(positionSec);
    nextMediaTime = positionSec;
    nextCtxTime = 0;
    adpcmState = null;
    streamDone = totalDur > 0 && positionSec >= totalDur - 0.05;
    ended = false;
  };

  return {
    isStreamPlayer: true,
    prepare,
    get paused() {
      return paused;
    },
    get ended() {
      return ended;
    },
    get currentTime() {
      return getCurrentTime();
    },
    set currentTime(val) {
      const target = clampTargetSec(val);
      const cur = getCurrentTime();
      if (Math.abs(target - cur) < 0.08 && !ended) {
        positionSec = target;
        return;
      }
      const wasPlaying = !paused;
      resetStreamAt(target);
      if (wasPlaying && !streamDone) {
        const audioCtx = ensureContext();
        if (audioCtx) {
          anchorCtxTime = audioCtx.currentTime;
          nextCtxTime = audioCtx.currentTime + 0.015;
          pump(streamGen);
        }
      } else if (wasPlaying && streamDone) {
        paused = true;
        ended = true;
      }
    },
    get playbackRate() {
      return playbackRate;
    },
    set playbackRate(val) {
      const next = Math.max(0.1, Number(val) || 1);
      if (Math.abs(next - playbackRate) < 1e-4) return;
      const cur = getCurrentTime();
      playbackRate = next;
      if (!paused) {
        resetStreamAt(cur);
        const audioCtx = ensureContext();
        if (audioCtx) {
          anchorCtxTime = audioCtx.currentTime;
          nextCtxTime = audioCtx.currentTime + 0.015;
          pump(streamGen);
        }
      }
    },
    get volume() {
      return volume;
    },
    set volume(val) {
      volume = Math.max(0, Math.min(1, Number(val) || 0));
      applyGain();
    },
    get muted() {
      return muted;
    },
    set muted(val) {
      muted = Boolean(val);
      applyGain();
    },
    async play() {
      if (disposed) return;
      const audioCtx = ensureContext();
      if (!audioCtx) return;
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      if (!paused) return;
      if (ended && (totalDur <= 0 || positionSec >= totalDur - 0.1)) {
        resetStreamAt(0);
      } else if (ended) {
        ended = false;
      }
      if (totalDur > 0 && positionSec >= totalDur - 0.05) {
        paused = true;
        ended = true;
        return;
      }
      paused = false;
      ended = false;
      anchorMediaTime = positionSec;
      anchorCtxTime = audioCtx.currentTime;
      nextMediaTime = positionSec;
      nextCtxTime = audioCtx.currentTime + 0.015;
      const gen = streamGen;
      if (preloadedFirst) {
        const first = preloadedFirst;
        preloadedFirst = null;
        if (first.buffer) {
          scheduleBuffer(first.buffer, gen);
        } else if (streamDone && activeNodes.size === 0) {
          positionSec = nextMediaTime;
          paused = true;
          ended = true;
          return;
        }
      }
      if (!streamDone) {
        pump(gen);
      }
    },
    pause() {
      if (paused) return;
      positionSec = getCurrentTime();
      paused = true;
      streamGen += 1;
      pumping = false;
      stopActiveNodes();
      preloadedFirst = null;
      nextRelSec = estimateRelSecForTime(positionSec);
      adpcmState = null;
      streamDone = false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      paused = true;
      streamGen += 1;
      pumping = false;
      stopActiveNodes();
      preloadedFirst = null;
      if (gainNode) {
        try { gainNode.disconnect(); } catch { /* ignore */ }
        gainNode = null;
      }
      if (ctx) {
        const c = ctx;
        ctx = null;
        c.close().catch(() => {});
      }
    },
  };
}
