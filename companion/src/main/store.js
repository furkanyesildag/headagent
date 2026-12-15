// The app's own settings (userData/settings.json) and API keys (userData/secrets.json, each key
// encrypted with Electron's safeStorage: Keychain on macOS, DPAPI on Windows, the Secret Service /
// KWallet on Linux). A key is never written in plain text: when the OS offers no real encryption
// (Linux without a keyring falls back to "basic_text"), saving a key is refused.

import { safeStorage } from 'electron';
import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULTS = {
  hotkey: 'Ctrl+Space',
  stopShortcut: 'CommandOrControl+Alt+.', // only used when the global hook is unavailable
  headagentPath: '',
  host: '127.0.0.1',
  port: 8765,
  autoStart: true,
  companionIdle: process.platform === 'linux' ? 'hide' : 'follow',
  onboarded: false,
};

function readJson(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

function writeJson(file, data, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  renameSync(tmp, file);
  if (mode) { try { chmodSync(file, mode); } catch { /* Windows */ } }
}

export function encryptionStatus() {
  const available = safeStorage.isEncryptionAvailable();
  let backend = null;
  try { backend = typeof safeStorage.getSelectedStorageBackend === 'function' ? safeStorage.getSelectedStorageBackend() : null; } catch { backend = null; }
  const weak = backend === 'basic_text' || backend === 'unknown';
  return { available: available && !weak, backend, why: !available || weak ? 'This system has no keyring to encrypt keys with. Set the API key in your environment instead (for example in ~/.profile), or install and unlock a keyring (GNOME Keyring or KWallet).' : '' };
}

export function createStore(dir) {
  mkdirSync(dir, { recursive: true });
  const settingsFile = join(dir, 'settings.json');
  const secretsFile = join(dir, 'secrets.json');
  let settings = { ...DEFAULTS, ...readJson(settingsFile) };

  return {
    get settings() { return settings; },
    get(key) { return settings[key]; },
    set(patch) {
      settings = { ...settings, ...patch };
      writeJson(settingsFile, settings);
      return settings;
    },

    /** Vendors that have a stored key. */
    storedKeys() { return Object.keys(readJson(secretsFile)); },

    setKey(vendor, key) {
      const status = encryptionStatus();
      if (!status.available) throw new Error(status.why);
      const all = readJson(secretsFile);
      all[vendor] = safeStorage.encryptString(String(key)).toString('base64');
      writeJson(secretsFile, all, 0o600);
    },

    deleteKey(vendor) {
      const all = readJson(secretsFile);
      delete all[vendor];
      writeJson(secretsFile, all, 0o600);
    },

    /** Decrypted keys by vendor, for the brain's environment. Unreadable entries are skipped. */
    keys() {
      const out = {};
      if (!safeStorage.isEncryptionAvailable()) return out;
      for (const [vendor, b64] of Object.entries(readJson(secretsFile))) {
        try { out[vendor] = safeStorage.decryptString(Buffer.from(String(b64), 'base64')); } catch { /* another machine's or a reset keyring */ }
      }
      return out;
    },
  };
}
