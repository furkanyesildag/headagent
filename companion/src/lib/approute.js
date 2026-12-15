// The app:// scheme that serves the renderers (instead of file://): only files under the renderer
// folder, plus a few browser-safe modules from src/lib. Anything else, and any path that tries to
// climb out, is refused. Pure, so the guard is tested.

import path from 'node:path';

export const APP_HOST = 'companion';

/** Modules from src/lib that renderers may import (no node: imports in them). */
export const SHARED_LIB = new Set(['coords.js', 'confirm.js']);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

export const contentType = (file) => TYPES[path.extname(file).toLowerCase()] || null;

/**
 * app://companion/popover/index.html → <rendererDir>/popover/index.html
 * app://companion/lib/coords.js      → <libDir>/coords.js
 * Returns null for anything not allowed.
 */
export function resolveAppUrl(url, { rendererDir, libDir }) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'app:' || u.host !== APP_HOST) return null;
  let rel;
  try { rel = decodeURIComponent(u.pathname); } catch { return null; }
  if (rel.includes('\0') || rel.includes('\\')) return null;
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p === '.')) return null;
  if (parts[0] === 'lib') {
    if (parts.length !== 2 || !SHARED_LIB.has(parts[1])) return null;
    return path.join(libDir, parts[1]);
  }
  const file = path.resolve(rendererDir, ...parts);
  const root = path.resolve(rendererDir) + path.sep;
  if (!file.startsWith(root)) return null;
  if (!contentType(file)) return null;
  return file;
}

/** The CSP every page gets (also set as a response header). */
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob: mediastream:",
  "font-src 'self'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');
