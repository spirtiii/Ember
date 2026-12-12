// Living background: embers drift up; they burn brighter and faster while music plays.
export function startEmbers(canvas, isPlaying) {
  const ctx = canvas.getContext("2d");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let W = 0, H = 0, dpr = 1, heat = 0, palette = [[255, 106, 43], [255, 179, 71]];
  const parts = [];
  const resize = () => {
    dpr = Math.min(devicePixelRatio || 1, 2);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const spawn = (y) => ({
    x: Math.random() * W, y: y ?? H + 10, r: 0.6 + Math.random() * 2.2,
    vy: 0.15 + Math.random() * 0.45, ph: Math.random() * 6.28, life: 0.4 + Math.random() * 0.6,
    c: palette[(Math.random() * palette.length) | 0]
  });
  resize(); addEventListener("resize", resize);
  for (let i = 0; i < 46; i++) parts.push(spawn(Math.random() * H));

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(50, now - last) / 16.7; last = now;
    heat += ((isPlaying() ? 1 : 0.25) - heat) * 0.03 * dt;
    ctx.clearRect(0, 0, W, H);
    // floor glow
    const g = ctx.createRadialGradient(W / 2, H * 1.05, 0, W / 2, H * 1.05, H * 0.75);
    const [r1, g1, b1] = palette[0];
    g.addColorStop(0, `rgba(${r1},${g1},${b1},${0.16 + heat * 0.14})`); g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    for (const p of parts) {
      p.y -= p.vy * (0.6 + heat * 1.6) * dt;
      p.ph += 0.03 * dt;
      p.x += Math.sin(p.ph) * 0.3 * dt;
      if (p.y < -10) Object.assign(p, spawn());
      const fade = Math.min(1, p.y / H + 0.15) * p.life * (0.35 + heat * 0.65);
      const flick = 0.75 + Math.sin(now / 140 + p.ph * 3) * 0.25;
      ctx.beginPath();
      ctx.fillStyle = `rgba(${p.c[0]},${p.c[1]},${p.c[2]},${(fade * flick).toFixed(3)})`;
      ctx.shadowBlur = 8; ctx.shadowColor = `rgb(${p.c[0]},${p.c[1]},${p.c[2]})`;
      ctx.arc(p.x, p.y, p.r, 0, 6.283); ctx.fill();
    }
    ctx.shadowBlur = 0;
    if (!document.hidden) requestAnimationFrame(frame); else waiting = true;
  }
  let waiting = false;
  document.addEventListener("visibilitychange", () => { if (!document.hidden && waiting) { waiting = false; last = performance.now(); requestAnimationFrame(frame); } });
  if (!reduce) requestAnimationFrame(frame);
  return { setPalette(p) { if (p?.length) { palette = p; for (const q of parts) q.c = p[(Math.random() * p.length) | 0]; } } };
}

// Warm-biased colours from a cover image (works for blob: and same-origin/CORS images).
export async function coverColors(url) {
  try {
    const img = new Image(); img.crossOrigin = "anonymous"; img.src = url; await img.decode();
    const c = document.createElement("canvas"); c.width = c.height = 24;
    const x = c.getContext("2d"); x.drawImage(img, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data, buckets = {};
    for (let i = 0; i < d.length; i += 4) {
      const [r, g, b] = [d[i], d[i + 1], d[i + 2]];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mx < 50 || mx - mn < 30) continue; // skip dark / grey
      const k = `${r >> 5},${g >> 5},${b >> 5}`;
      (buckets[k] ||= { n: 0, r: 0, g: 0, b: 0 }); const B = buckets[k]; B.n++; B.r += r; B.g += g; B.b += b;
    }
    const top = Object.values(buckets).sort((a, b) => b.n - a.n).slice(0, 3)
      .map((B) => [B.r / B.n, B.g / B.n, B.b / B.n].map((v) => Math.min(255, Math.round(v * 1.15))));
    return top.length ? top : null;
  } catch { return null; }
}
