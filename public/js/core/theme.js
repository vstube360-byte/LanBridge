import { el } from './dom.js';
import { state } from './state.js';
import { drawPipCanvasFrame } from '../features/keepalive.js';

export function hexToRgb(hex) {
  const clean = (hex || '#9ee822').replace('#', '').trim();
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const num = parseInt(full, 16);
  if (!Number.isFinite(num)) return { r: 158, g: 232, b: 34 };
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

export function shiftBrightness({ r, g, b }, delta) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return `rgb(${clamp(r + delta)}, ${clamp(g + delta)}, ${clamp(b + delta)})`;
}

export function computeContrastFg({ r, g, b }) {
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.6 ? '#070709' : '#ffffff';
}

export function resolveEffectiveTheme(mode) {
  if (mode === 'light') return 'light';
  if (mode === 'dark') return 'dark';
  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

export function applyThemeAndAccent() {
  const effective = resolveEffectiveTheme(state.prefs.theme);
  document.documentElement.setAttribute('data-theme', effective);
  if (el['meta-theme-color']) {
    el['meta-theme-color'].setAttribute('content', effective === 'light' ? '#f4f5f8' : '#07070a');
  }

  const hex = /^#[0-9a-fA-F]{6}$/.test(state.prefs.accent) ? state.prefs.accent : '#9ee822';
  const rgb = hexToRgb(hex);
  const root = document.documentElement.style;
  root.setProperty('--accent', hex);
  root.setProperty('--accent-hover', shiftBrightness(rgb, effective === 'dark' ? 18 : -16));
  root.setProperty('--accent-fg', computeContrastFg(rgb));
  root.setProperty('--accent-soft', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective === 'light' ? 0.13 : 0.14})`);
  root.setProperty('--accent-soft-strong', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective === 'light' ? 0.2 : 0.23})`);
  root.setProperty('--accent-border', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective === 'light' ? 0.42 : 0.36})`);
  root.setProperty('--accent-glow', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${effective === 'light' ? 0.2 : 0.26})`);

  document.querySelectorAll('[data-theme-mode]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-theme-mode') === state.prefs.theme);
  });
  document.querySelectorAll('[data-accent-color]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-accent-color').toLowerCase() === hex.toLowerCase());
  });
  if (el['input-custom-accent']) {
    el['input-custom-accent'].value = hex;
  }
  if (state.roomId || state.miniplayerOpen) drawPipCanvasFrame();
}
