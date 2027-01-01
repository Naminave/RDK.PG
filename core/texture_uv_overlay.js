export function drawTextureUvOverlay(ctx, uv, width, height) {
  if (!ctx || !uv || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new TypeError('UV overlay requires a canvas context, UV data, and positive dimensions.');
  }
  if (uv.length % 6 !== 0) {
    throw new RangeError('UV overlay data must contain complete triangles.');
  }
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = Math.max(1, width / 256);
  ctx.shadowColor = '#111827';
  ctx.shadowBlur = 1;
  for (let offset = 0; offset < uv.length; offset += 6) {
    ctx.beginPath();
    for (let vertex = 0; vertex < 3; vertex++) {
      const u = uv[offset + vertex * 2];
      const v = uv[offset + vertex * 2 + 1];
      const x = u * width;
      const y = (1 - v) * height;
      if (vertex === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.stroke();
  }
  ctx.shadowBlur = 0;
}
