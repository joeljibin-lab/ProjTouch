export function computeHomography(srcPts, dstPts) {
  // srcPts, dstPts: arrays of 4 { x, y } points (TL, TR, BR, BL)
  const A = [];
  const b = [];

  for (let i = 0; i < 4; i++) {
    const { x, y } = srcPts[i];
    const { x: u, y: v } = dstPts[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    [M[col], M[pivot]] = [M[pivot], M[col]];
    if (Math.abs(M[col][col]) < 1e-9) return null;

    const div = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= div;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }

  const h = M.map((row) => row[n]);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

export function applyHomography(H, pt) {
  if (!H || !pt) return null;
  const denom = H[6] * pt.x + H[7] * pt.y + H[8];
  if (Math.abs(denom) < 1e-7) return null;
  return {
    x: (H[0] * pt.x + H[1] * pt.y + H[2]) / denom,
    y: (H[3] * pt.x + H[4] * pt.y + H[5]) / denom,
  };
}

export function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

export function isPointInQuad(pt, quad) {
  if (!pt || !quad || quad.length !== 4) return false;
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const xi = quad[i].x;
    const yi = quad[i].y;
    const xj = quad[j].x;
    const yj = quad[j].y;
    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function quadToHomography(quad) {
  if (!quad || quad.length !== 4) return null;
  const unitDst = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  return computeHomography(quad, unitDst);
}

/**
 * Detects the 4 corners (TL, TR, BR, BL) of a blue/projected tablet screen
 * in normalized [0..1] camera coordinates.
 */
export function detectBlueScreenQuad(videoEl, sampleW = 160, sampleH = 120) {
  if (!videoEl || videoEl.readyState < 2) return null;

  const off = detectBlueScreenQuad._canvas || document.createElement("canvas");
  detectBlueScreenQuad._canvas = off;
  off.width = sampleW;
  off.height = sampleH;

  const ctx = off.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(videoEl, 0, 0, sampleW, sampleH);
  const { data } = ctx.getImageData(0, 0, sampleW, sampleH);

  const mask = new Uint8Array(sampleW * sampleH);
  let count = 0;

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    if (b > 95 && b - r > 35 && b - g > 15) {
      mask[p] = 1;
      count++;
    }
  }

  if (count < sampleW * sampleH * 0.04) return null;

  let minSum = Infinity, tl = null;
  let maxDiff = -Infinity, tr = null;
  let maxSum = -Infinity, br = null;
  let minDiff = Infinity, bl = null;

  for (let y = 0; y < sampleH; y++) {
    for (let x = 0; x < sampleW; x++) {
      if (!mask[y * sampleW + x]) continue;
      const nx = x / sampleW;
      const ny = y / sampleH;
      const sum = nx + ny;
      const diff = nx - ny;

      if (sum < minSum) { minSum = sum; tl = { x: nx, y: ny }; }
      if (sum > maxSum) { maxSum = sum; br = { x: nx, y: ny }; }
      if (diff > maxDiff) { maxDiff = diff; tr = { x: nx, y: ny }; }
      if (diff < minDiff) { minDiff = diff; bl = { x: nx, y: ny }; }
    }
  }

  if (!tl || !tr || !br || !bl) return null;
  return [tl, tr, br, bl];
}

export function smoothQuad(prevQuad, nextQuad, alpha = 0.25) {
  if (!nextQuad) return prevQuad;
  if (!prevQuad) return nextQuad.map((p) => ({ ...p }));
  return nextQuad.map((p, i) => ({
    x: prevQuad[i].x * (1 - alpha) + p.x * alpha,
    y: prevQuad[i].y * (1 - alpha) + p.y * alpha,
  }));
}