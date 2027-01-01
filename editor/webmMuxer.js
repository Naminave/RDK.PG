/**
 * Minimal zero-dependency pure-JS WebM (EBML/Matroska) muxer + seekable duration/Cues patcher.
 * Browser + Node safe. Used by exporters.js for fast WebCodecs VP8/VP9+Opus export and for
 * fixing streaming MediaRecorder WebM blobs (missing Duration and Cues seek index).
 */

const textEncoder = new TextEncoder();

function concatBytes(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], off);
    off += parts[i].byteLength;
  }
  return out;
}

function encodeId(idBytes) {
  return idBytes instanceof Uint8Array ? idBytes : new Uint8Array(idBytes);
}

function encodeVint(num) {
  if (num < 0x7F) return new Uint8Array([0x80 | num]);
  if (num < 0x3FFF) return new Uint8Array([0x40 | (num >>> 8), num & 0xFF]);
  if (num < 0x1FFFFF) return new Uint8Array([0x20 | (num >>> 16), (num >>> 8) & 0xFF, num & 0xFF]);
  if (num < 0x0FFFFFFF) {
    return new Uint8Array([0x10 | (num >>> 24), (num >>> 16) & 0xFF, (num >>> 8) & 0xFF, num & 0xFF]);
  }
  // 8-byte VINT for very large payloads (up to 56 bits)
  const out = new Uint8Array(8);
  out[0] = 0x01;
  let v = num;
  for (let i = 7; i >= 1; i--) {
    out[i] = v & 0xFF;
    v = Math.floor(v / 256);
  }
  return out;
}

function encodeUint(num) {
  if (num === 0) return new Uint8Array([0]);
  const bytes = [];
  let v = Math.floor(num);
  while (v > 0) {
    bytes.unshift(v & 0xFF);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(bytes);
}

function encodeFloat64(num) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, num, false);
  return new Uint8Array(buf);
}

function encodeString(str) {
  return textEncoder.encode(str);
}

function ebmlEl(id, payload) {
  const idBuf = encodeId(id);
  const data = payload instanceof Uint8Array ? payload : concatBytes(payload);
  return concatBytes([idBuf, encodeVint(data.byteLength), data]);
}

function ebmlUint(id, num) {
  return ebmlEl(id, encodeUint(num));
}

function ebmlFloat64(id, num) {
  return ebmlEl(id, encodeFloat64(num));
}

function ebmlStr(id, str) {
  return ebmlEl(id, encodeString(str));
}

// Well-known WebM / Matroska element IDs
const ID_EBML = [0x1A, 0x45, 0xDF, 0xA3];
const ID_EBML_VERSION = [0x42, 0x86];
const ID_EBML_READ_VERSION = [0x42, 0xF7];
const ID_EBML_MAX_ID_LEN = [0x42, 0xF2];
const ID_EBML_MAX_SIZE_LEN = [0x42, 0xF3];
const ID_DOC_TYPE = [0x42, 0x82];
const ID_DOC_TYPE_VERSION = [0x42, 0x87];
const ID_DOC_TYPE_READ_VERSION = [0x42, 0x85];

const ID_SEGMENT = [0x18, 0x53, 0x80, 0x67];
const ID_SEEK_HEAD = [0x11, 0x4D, 0x9B, 0x74];
const ID_SEEK = [0x4D, 0xBB];
const ID_SEEK_ID = [0x53, 0xAB];
const ID_SEEK_POSITION = [0x53, 0xAC];

const ID_INFO = [0x15, 0x49, 0xA9, 0x66];
const ID_TIMESTAMP_SCALE = [0x2A, 0xD7, 0xB1];
const ID_DURATION = [0x44, 0x89];
const ID_MUXING_APP = [0x4D, 0x80];
const ID_WRITING_APP = [0x57, 0x41];

const ID_TRACKS = [0x16, 0x54, 0xAE, 0x6B];
const ID_TRACK_ENTRY = [0xAE];
const ID_TRACK_NUMBER = [0xD7];
const ID_TRACK_UID = [0x73, 0xC5];
const ID_TRACK_TYPE = [0x83];
const ID_FLAG_DEFAULT = [0x88];
const ID_DEFAULT_DURATION = [0x23, 0xE3, 0x83];
const ID_CODEC_ID = [0x86];
const ID_CODEC_PRIVATE = [0x63, 0xA2];
const ID_CODEC_DELAY = [0x56, 0xAA];
const ID_SEEK_PRE_ROLL = [0x56, 0xBB];
const ID_VIDEO = [0xE0];
const ID_PIXEL_WIDTH = [0xB0];
const ID_PIXEL_HEIGHT = [0xBA];
const ID_AUDIO = [0xE1];
const ID_SAMPLING_FREQ = [0xB5];
const ID_OUTPUT_SAMPLING_FREQ = [0x78, 0xB5];
const ID_CHANNELS = [0x9F];

const ID_CLUSTER = [0x1F, 0x43, 0xB6, 0x75];
const ID_TIMESTAMP = [0xE7];
const ID_SIMPLE_BLOCK = [0xA3];

const ID_CUES = [0x1C, 0x53, 0xBB, 0x6B];
const ID_CUE_POINT = [0xBB];
const ID_CUE_TIME = [0xB3];
const ID_CUE_TRACK_POSITIONS = [0xB7];
const ID_CUE_TRACK = [0xF7];
const ID_CUE_CLUSTER_POSITION = [0xF1];

// RFC 7845 / WebM Opus seek metadata (312 samples pre-skip @ 48 kHz = 6.5 ms; 80 ms seek pre-roll).
const OPUS_PRE_SKIP_SAMPLES = 312;
const OPUS_CODEC_DELAY_NS = 6_500_000;
const OPUS_SEEK_PRE_ROLL_NS = 80_000_000;

function encodeUint32BE(num) {
  const buf = new Uint8Array(4);
  const v = num >>> 0;
  buf[0] = (v >>> 24) & 0xFF;
  buf[1] = (v >>> 16) & 0xFF;
  buf[2] = (v >>> 8) & 0xFF;
  buf[3] = v & 0xFF;
  return buf;
}

function buildSeekEntry(targetId, position) {
  return ebmlEl(ID_SEEK, [
    ebmlEl(ID_SEEK_ID, new Uint8Array(targetId)),
    // Fixed 4-byte uint so SeekHead byteLength is constant regardless of file size (< 4 GB).
    ebmlEl(ID_SEEK_POSITION, encodeUint32BE(position)),
  ]);
}

function buildSeekHead(entries) {
  return ebmlEl(ID_SEEK_HEAD, entries.map(({ id, pos }) => buildSeekEntry(id, pos)));
}

function buildOpusHead(channels, sampleRate = 48000) {
  // RFC 7845 Section 5.1 OpusHead (19 bytes)
  const buf = new ArrayBuffer(19);
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  bytes.set(textEncoder.encode('OpusHead'), 0);
  dv.setUint8(8, 1);                          // Version
  dv.setUint8(9, Math.max(1, channels));      // Channel count
  dv.setUint16(10, OPUS_PRE_SKIP_SAMPLES, true); // Pre-skip (6.5 ms @ 48 kHz)
  dv.setUint32(12, sampleRate, true);         // Input sample rate (informational)
  dv.setInt16(16, 0, true);                   // Output gain
  dv.setUint8(18, 0);                         // Mapping family 0 (mono/stereo)
  return bytes;
}

function buildSimpleBlock(trackNumber, relativeMs, data, isKeyframe) {
  const header = new Uint8Array(4);
  header[0] = 0x80 | (trackNumber & 0x7F);
  header[1] = (relativeMs >> 8) & 0xFF;
  header[2] = relativeMs & 0xFF;
  header[3] = isKeyframe ? 0x80 : 0x00;
  return ebmlEl(ID_SIMPLE_BLOCK, [header, data]);
}

function buildEbmlHeader() {
  return ebmlEl(ID_EBML, [
    ebmlUint(ID_EBML_VERSION, 1),
    ebmlUint(ID_EBML_READ_VERSION, 1),
    ebmlUint(ID_EBML_MAX_ID_LEN, 4),
    ebmlUint(ID_EBML_MAX_SIZE_LEN, 8),
    ebmlStr(ID_DOC_TYPE, 'webm'),
    ebmlUint(ID_DOC_TYPE_VERSION, 4),
    ebmlUint(ID_DOC_TYPE_READ_VERSION, 2),
  ]);
}

/**
 * Pure-JS WebM muxer producing seekable files with SeekHead, exact Duration,
 * Opus CodecDelay/SeekPreRoll, and video+audio Cues index.
 */
export class WebmMuxer {
  constructor({ width, height, fps = 0, videoCodec = 'V_VP8', audio = null }) {
    this.width = width | 0;
    this.height = height | 0;
    this.fps = Number(fps) > 0 ? Number(fps) : 0;
    this.videoCodec = videoCodec; // 'V_VP8' | 'V_VP9'
    this.audio = audio;           // { channels, sampleRate } | null
    this.packets = [];            // { track, timestampMs, data, key }
    this.maxEndMs = 0;
  }

  addVideoPacket(data, timestampUs, durationUs = 0, isKeyframe = false) {
    const tsMs = Math.max(0, Math.round(timestampUs / 1000));
    const endMs = Math.max(tsMs, Math.round((timestampUs + durationUs) / 1000));
    if (endMs > this.maxEndMs) this.maxEndMs = endMs;
    this.packets.push({ track: 1, timestampMs: tsMs, data, key: Boolean(isKeyframe) });
  }

  addAudioPacket(data, timestampUs, durationUs = 0) {
    if (!this.audio) return;
    const tsMs = Math.max(0, Math.round(timestampUs / 1000));
    const endMs = Math.max(tsMs, Math.round((timestampUs + durationUs) / 1000));
    if (endMs > this.maxEndMs) this.maxEndMs = endMs;
    this.packets.push({ track: 2, timestampMs: tsMs, data, key: true });
  }

  finalize(explicitDurationMs = null) {
    const durationMs = Math.max(1, Number.isFinite(explicitDurationMs) && explicitDurationMs > 0 ? explicitDurationMs : this.maxEndMs);

    // Sort interleaved packets stably by timestampMs (video before audio on exact ties).
    this.packets.sort((a, b) => (a.timestampMs - b.timestampMs) || (a.track - b.track));

    const infoEl = ebmlEl(ID_INFO, [
      ebmlUint(ID_TIMESTAMP_SCALE, 1000000), // 1 ms per tick
      ebmlStr(ID_MUXING_APP, 'RDK.PlayGround'),
      ebmlStr(ID_WRITING_APP, 'RDK.PlayGround'),
      ebmlFloat64(ID_DURATION, durationMs),
    ]);

    const videoTrackChildren = [
      ebmlUint(ID_TRACK_NUMBER, 1),
      ebmlUint(ID_TRACK_UID, 1),
      ebmlUint(ID_TRACK_TYPE, 1),
      ebmlUint(ID_FLAG_DEFAULT, 1),
      ebmlStr(ID_CODEC_ID, this.videoCodec),
    ];
    if (this.fps > 0) {
      videoTrackChildren.push(ebmlUint(ID_DEFAULT_DURATION, Math.round(1_000_000_000 / this.fps)));
    }
    videoTrackChildren.push(ebmlEl(ID_VIDEO, [
      ebmlUint(ID_PIXEL_WIDTH, this.width),
      ebmlUint(ID_PIXEL_HEIGHT, this.height),
    ]));
    const trackEntries = [ebmlEl(ID_TRACK_ENTRY, videoTrackChildren)];

    if (this.audio) {
      const ch = Math.max(1, this.audio.channels);
      trackEntries.push(ebmlEl(ID_TRACK_ENTRY, [
        ebmlUint(ID_TRACK_NUMBER, 2),
        ebmlUint(ID_TRACK_UID, 2),
        ebmlUint(ID_TRACK_TYPE, 2),
        ebmlUint(ID_FLAG_DEFAULT, 1),
        ebmlStr(ID_CODEC_ID, 'A_OPUS'),
        ebmlEl(
          ID_CODEC_PRIVATE,
          this.audio.codecPrivate instanceof Uint8Array && this.audio.codecPrivate.byteLength
            ? this.audio.codecPrivate
            : buildOpusHead(ch, this.audio.sampleRate || 48000),
        ),
        ebmlUint(ID_CODEC_DELAY, OPUS_CODEC_DELAY_NS),
        ebmlUint(ID_SEEK_PRE_ROLL, OPUS_SEEK_PRE_ROLL_NS),
        ebmlEl(ID_AUDIO, [
          ebmlFloat64(ID_SAMPLING_FREQ, 48000),
          ebmlFloat64(ID_OUTPUT_SAMPLING_FREQ, 48000),
          ebmlUint(ID_CHANNELS, ch),
        ]),
      ]));
    }

    const tracksEl = ebmlEl(ID_TRACKS, trackEntries);

    // Group packets into Clusters starting on each video keyframe (or every 30s max).
    const clusters = [];
    let curCluster = null;
    for (let i = 0; i < this.packets.length; i++) {
      const p = this.packets[i];
      const rel = curCluster ? p.timestampMs - curCluster.startMs : 0;
      const shouldSplit = !curCluster
        || (p.track === 1 && p.key && rel >= 400)
        || rel > 30000
        || rel < 0;
      if (shouldSplit) {
        curCluster = {
          startMs: p.timestampMs,
          hasVideoKey: p.track === 1 && p.key,
          blocks: [ebmlUint(ID_TIMESTAMP, p.timestampMs)],
        };
        clusters.push(curCluster);
      } else if (p.track === 1 && p.key) {
        curCluster.hasVideoKey = true;
      }
      const relMs = p.timestampMs - curCluster.startMs;
      curCluster.blocks.push(buildSimpleBlock(p.track, relMs, p.data, p.key));
    }

    // Reserve fixed-size SeekHead first so Info/Tracks/Clusters/Cues offsets are exact in one pass.
    const willHaveCues = clusters.length > 0;
    const seekPlaceholderEntries = [
      { id: ID_INFO, pos: 0 },
      { id: ID_TRACKS, pos: 0 },
    ];
    if (willHaveCues) seekPlaceholderEntries.push({ id: ID_CUES, pos: 0 });
    const seekHeadSize = buildSeekHead(seekPlaceholderEntries).byteLength;
    const infoPos = seekHeadSize;
    const tracksPos = infoPos + infoEl.byteLength;

    const clusterBytes = [];
    const cues = [];
    let segCursor = tracksPos + tracksEl.byteLength;
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      const el = ebmlEl(ID_CLUSTER, c.blocks);
      if (i === 0 || c.hasVideoKey) {
        const cueChildren = [
          ebmlUint(ID_CUE_TIME, c.startMs),
          ebmlEl(ID_CUE_TRACK_POSITIONS, [
            ebmlUint(ID_CUE_TRACK, 1),
            ebmlUint(ID_CUE_CLUSTER_POSITION, segCursor),
          ]),
        ];
        if (this.audio) {
          cueChildren.push(ebmlEl(ID_CUE_TRACK_POSITIONS, [
            ebmlUint(ID_CUE_TRACK, 2),
            ebmlUint(ID_CUE_CLUSTER_POSITION, segCursor),
          ]));
        }
        cues.push(ebmlEl(ID_CUE_POINT, cueChildren));
      }
      clusterBytes.push(el);
      segCursor += el.byteLength;
    }

    const cuesEl = cues.length ? ebmlEl(ID_CUES, cues) : new Uint8Array(0);
    const cuesPos = segCursor;
    const seekEntries = [
      { id: ID_INFO, pos: infoPos },
      { id: ID_TRACKS, pos: tracksPos },
    ];
    if (cuesEl.byteLength) seekEntries.push({ id: ID_CUES, pos: cuesPos });
    const seekHeadEl = buildSeekHead(seekEntries);

    const segmentEl = ebmlEl(ID_SEGMENT, [seekHeadEl, infoEl, tracksEl, ...clusterBytes, cuesEl]);
    return concatBytes([buildEbmlHeader(), segmentEl]);
  }
}

// ---------------------------------------------------------------------------
// EBML reader & MediaRecorder WebM seekability patcher (SeekHead + Duration + Cues)
// ---------------------------------------------------------------------------

function readEbmlId(bytes, pos) {
  if (pos >= bytes.length) return null;
  const first = bytes[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((first & mask) === 0) {
    mask >>>= 1;
    len++;
    if (len > 4 || pos + len > bytes.length) return null;
  }
  let id = 0;
  for (let i = 0; i < len; i++) id = (id * 256) + bytes[pos + i];
  return { id, len };
}

function readEbmlSize(bytes, pos) {
  if (pos >= bytes.length) return null;
  const first = bytes[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while ((first & mask) === 0) {
    mask >>>= 1;
    len++;
    if (len > 8 || pos + len > bytes.length) return null;
  }
  let val = first & (mask - 1);
  let allOnes = val === (mask - 1);
  for (let i = 1; i < len; i++) {
    const b = bytes[pos + i];
    if (b !== 0xFF) allOnes = false;
    val = val * 256 + b;
  }
  return { size: allOnes ? -1 : val, len };
}

function readUintBE(bytes, pos, len) {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + bytes[pos + i];
  return v;
}

function clusterHasVideoKeyframe(cInner) {
  let cp = 0;
  while (cp < cInner.length) {
    const subId = readEbmlId(cInner, cp);
    if (!subId) break;
    const subSz = readEbmlSize(cInner, cp + subId.len);
    if (!subSz || subSz.size < 0) break;
    const ds = cp + subId.len + subSz.len;
    const de = ds + subSz.size;
    if (de > cInner.length) break;
    if (subId.id === 0xA3 && subSz.size >= 4) { // SimpleBlock
      const trackByte = cInner[ds];
      const trackNo = trackByte & 0x7F;
      const flags = cInner[ds + 3];
      if ((trackByte & 0x80) && trackNo === 1 && (flags & 0x80)) return true;
    }
    cp = de;
  }
  return false;
}

/**
 * Injects SeekHead, exact Duration (0x4489) into Segment->Info, and appends a
 * keyframe-aligned Cues seek index for a streaming MediaRecorder WebM buffer.
 */
export function patchWebmSeekable(rawBytes, durationMs) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const safeDur = Math.max(1, Number(durationMs) || 1);

  // Locate EBML header and Segment element.
  let pos = 0;
  let segHeaderEnd = -1;
  let segHeaderStart = -1;
  while (pos < bytes.length) {
    const idInfo = readEbmlId(bytes, pos);
    if (!idInfo) break;
    const szInfo = readEbmlSize(bytes, pos + idInfo.len);
    if (!szInfo) break;
    const dataStart = pos + idInfo.len + szInfo.len;
    if (idInfo.id === 0x18538067) {
      segHeaderStart = pos;
      segHeaderEnd = dataStart;
      break;
    }
    if (szInfo.size < 0) break;
    pos = dataStart + szInfo.size;
  }
  if (segHeaderStart < 0 || segHeaderEnd < 0) return bytes;

  const ebmlPrefix = bytes.subarray(0, segHeaderStart);
  const segPayload = bytes.subarray(segHeaderEnd);

  // Walk top-level children of Segment to collect Info, Tracks, Clusters, and existing Cues.
  const findNextTopLevelBoundary = (buf, from) => {
    for (let i = from; i <= buf.length - 6; i++) {
      const b0 = buf[i];
      if (b0 === 0x1F && buf[i + 1] === 0x43 && buf[i + 2] === 0xB6 && buf[i + 3] === 0x75) {
        const sz = readEbmlSize(buf, i + 4);
        if (sz && buf[i + 4 + sz.len] === 0xE7) return i; // Cluster followed by Timestamp (0xE7)
      }
      if (b0 === 0x1C && buf[i + 1] === 0x53 && buf[i + 2] === 0xBB && buf[i + 3] === 0x6B) {
        const sz = readEbmlSize(buf, i + 4);
        if (sz && sz.size > 0 && i + 4 + sz.len + sz.size <= buf.length) return i;
      }
      if (b0 === 0x12 && buf[i + 1] === 0x54 && buf[i + 2] === 0xC3 && buf[i + 3] === 0x67) {
        const sz = readEbmlSize(buf, i + 4);
        if (sz && sz.size > 0 && i + 4 + sz.len + sz.size <= buf.length) return i;
      }
    }
    return buf.length;
  };

  let p = 0;
  let infoEl = null;
  let tracksEl = null;
  let existingCuesEl = null;
  let hasSeekHead = false;
  let timestampScaleNs = 1_000_000;
  let hasAudioTrack = false;
  const clusterEntries = []; // { el, tsMs, hasKey }
  const otherChildren = [];

  while (p < segPayload.length) {
    const idInfo = readEbmlId(segPayload, p);
    if (!idInfo) break;
    const szInfo = readEbmlSize(segPayload, p + idInfo.len);
    if (!szInfo) break;
    const dataStart = p + idInfo.len + szInfo.len;
    const end = szInfo.size < 0
      ? findNextTopLevelBoundary(segPayload, dataStart)
      : Math.min(segPayload.length, dataStart + szInfo.size);
    const chunk = segPayload.subarray(p, end);

    if (idInfo.id === 0x114D9B74) { // SeekHead (replaced with exact offsets)
      hasSeekHead = true;
    } else if (idInfo.id === 0x1549A966) { // Info
      const inner = segPayload.subarray(dataStart, end);
      const infoRawParts = [];
      let ip = 0;
      while (ip < inner.length) {
        const subId = readEbmlId(inner, ip);
        if (!subId) break;
        const subSz = readEbmlSize(inner, ip + subId.len);
        if (!subSz || subSz.size < 0) break;
        const subDataStart = ip + subId.len + subSz.len;
        const subEnd = Math.min(inner.length, subDataStart + subSz.size);
        if (subId.id === 0x2AD7B1 && subSz.size > 0) {
          const parsedScale = readUintBE(inner, subDataStart, subSz.size);
          if (parsedScale > 0) timestampScaleNs = parsedScale;
        }
        infoRawParts.push({ id: subId.id, slice: inner.subarray(ip, subEnd) });
        ip = subEnd;
      }
      const durScaled = Math.max(1, (safeDur * 1_000_000) / timestampScaleNs);
      const innerParts = [];
      let hasDur = false;
      for (const part of infoRawParts) {
        if (part.id === 0x4489) {
          innerParts.push(ebmlFloat64(ID_DURATION, durScaled));
          hasDur = true;
        } else {
          innerParts.push(part.slice);
        }
      }
      if (!hasDur) innerParts.push(ebmlFloat64(ID_DURATION, durScaled));
      infoEl = ebmlEl(ID_INFO, innerParts);
    } else if (idInfo.id === 0x1654AE6B) { // Tracks
      tracksEl = chunk;
      // Detect whether track 2 (audio) exists in raw bytes.
      const tInner = segPayload.subarray(dataStart, end);
      for (let i = 0; i < tInner.length - 2; i++) {
        if (tInner[i] === 0x83 && tInner[i + 1] === 0x81 && tInner[i + 2] === 0x02) {
          hasAudioTrack = true;
          break;
        }
      }
    } else if (idInfo.id === 0x1F43B675) { // Cluster
      const cInner = segPayload.subarray(dataStart, end);
      let tsMs = 0;
      const tsId = readEbmlId(cInner, 0);
      if (tsId && tsId.id === 0xE7) {
        const tsSz = readEbmlSize(cInner, tsId.len);
        if (tsSz && tsSz.size > 0 && tsId.len + tsSz.len + tsSz.size <= cInner.length) {
          tsMs = readUintBE(cInner, tsId.len + tsSz.len, tsSz.size);
        }
      }
      const hasKey = clusterHasVideoKeyframe(cInner);
      const outCluster = szInfo.size < 0 ? ebmlEl(ID_CLUSTER, cInner) : chunk;
      clusterEntries.push({ el: outCluster, tsMs, hasKey });
    } else if (idInfo.id === 0x1C53BB6B) { // Existing Cues
      existingCuesEl = chunk;
    } else {
      otherChildren.push(chunk);
    }
    p = end;
  }

  if (!infoEl) return bytes;

  const willEmitCues = Boolean(existingCuesEl || clusterEntries.length);
  const seekPlaceholder = [
    { id: ID_INFO, pos: 0 },
  ];
  if (tracksEl) seekPlaceholder.push({ id: ID_TRACKS, pos: 0 });
  if (willEmitCues) seekPlaceholder.push({ id: ID_CUES, pos: 0 });
  const seekHeadSize = buildSeekHead(seekPlaceholder).byteLength;

  let cursor = seekHeadSize;
  const infoPos = cursor;
  cursor += infoEl.byteLength;
  const tracksPos = cursor;
  if (tracksEl) cursor += tracksEl.byteLength;
  for (const oc of otherChildren) cursor += oc.byteLength;

  const cues = [];
  for (let i = 0; i < clusterEntries.length; i++) {
    const c = clusterEntries[i];
    if (!existingCuesEl && (i === 0 || c.hasKey)) {
      const cueChildren = [
        ebmlUint(ID_CUE_TIME, c.tsMs),
        ebmlEl(ID_CUE_TRACK_POSITIONS, [
          ebmlUint(ID_CUE_TRACK, 1),
          ebmlUint(ID_CUE_CLUSTER_POSITION, cursor),
        ]),
      ];
      if (hasAudioTrack) {
        cueChildren.push(ebmlEl(ID_CUE_TRACK_POSITIONS, [
          ebmlUint(ID_CUE_TRACK, 2),
          ebmlUint(ID_CUE_CLUSTER_POSITION, cursor),
        ]));
      }
      cues.push(ebmlEl(ID_CUE_POINT, cueChildren));
    }
    cursor += c.el.byteLength;
  }

  const cuesEl = existingCuesEl || (cues.length ? ebmlEl(ID_CUES, cues) : null);
  const cuesPos = cursor;
  const finalSeekEntries = [{ id: ID_INFO, pos: infoPos }];
  if (tracksEl) finalSeekEntries.push({ id: ID_TRACKS, pos: tracksPos });
  if (cuesEl) finalSeekEntries.push({ id: ID_CUES, pos: cuesPos });
  const seekHeadEl = buildSeekHead(finalSeekEntries);

  const outChildren = [seekHeadEl, infoEl];
  if (tracksEl) outChildren.push(tracksEl);
  for (const oc of otherChildren) outChildren.push(oc);
  for (const c of clusterEntries) outChildren.push(c.el);
  if (cuesEl) outChildren.push(cuesEl);
  void hasSeekHead;

  const newSegment = ebmlEl(ID_SEGMENT, outChildren);
  return concatBytes([ebmlPrefix, newSegment]);
}
