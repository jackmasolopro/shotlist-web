// On-device scene check for "Help me frame": light side, backlight, darkness. Pure, unit-tested.

/** gray: Uint8 luminance w x h. */
export function analyzeLight(gray, w, h) {
  let sum = 0, left = 0, right = 0, center = 0, edge = 0, nc = 0, ne = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = gray[y * w + x];
      sum += v;
      if (x < w / 2) left += v; else right += v;
      const inC = x > w * 0.3 && x < w * 0.7 && y > h * 0.25 && y < h * 0.75;
      if (inC) { center += v; nc++; } else { edge += v; ne++; }
    }
  }
  const n = w * h, mean = sum / n;
  const l = left / (n / 2), r = right / (n / 2);
  const side = Math.abs(l - r) / Math.max(mean, 1) > 0.12 ? (l > r ? 'left' : 'right') : null;
  const backlit = nc && ne ? edge / ne > (center / nc) * 1.3 && edge / ne > 120 : false;
  return { mean, side, backlit, dark: mean < 55 };
}

/** Where to put the person: the thirds line on the light side so the face is lit, else centre. */
export function suggestX(light) {
  if (light.side === 'left') return 1 / 3;
  if (light.side === 'right') return 2 / 3;
  return 0.5;
}
