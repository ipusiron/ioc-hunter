import { refang, scan, PRIORITY } from './scanner.js';

const NETWORK_TYPES = new Set(['ipv4', 'ipv6', 'domain', 'email', 'url']);

function entryOf(ioc) {
  if (typeof ioc !== 'string' || !ioc.trim()) return null;
  const value = ioc.trim();
  let candidate = value;
  // The scanner uses uppercase registry roots, but old saved entries were lowercased.
  if (/^(?:hkey_|hklm\b|hkcu\b|hkcr\b|hku\b|hkcc\b)/i.test(value)) {
    candidate = value.replace(/^[^\\]+/, root => root.toUpperCase());
  }
  const matches = scan(candidate);
  const match = matches.length === 1 && matches[0];
  return match && match.start === 0 && match.end === value.length ? { type: match.type, value } : null;
}

function caseSensitive({ type, value }) {
  return type === 'url' || type === 'bitcoin' || type === 'flag' || (type === 'filePath' && value.startsWith('/'));
}

function keyOf(value, type) {
  if (typeof value !== 'string' || !PRIORITY.includes(type)) return null;
  let normalized = NETWORK_TYPES.has(type) ? refang(value).trim() : value.trim();
  if (type === 'url') {
    const parts = normalized.match(/^([^:]+):\/\/([^/?#]+)(.*)$/s);
    if (!parts) return null;
    const split = parts[2].lastIndexOf('@') + 1;
    // Preserve user info, path, query and fragment; do not serialize through URL (which rewrites paths).
    normalized = parts[1].toLowerCase() + '://' + parts[2].slice(0, split)
      + parts[2].slice(split).toLowerCase() + parts[3];
  } else if (!caseSensitive({ type, value: normalized })) {
    normalized = normalized.toLowerCase();
  }
  return JSON.stringify([type, normalized]);
}

export class WhitelistManager {
  constructor() {
    this.STORAGE_KEY = 'ioc-hunter-whitelist';
    this.whitelist = new Map();
    this.pendingReview = new Set();
    this.enabled = true;
    this.onChangeCallback = null;
  }

  init() {
    this.loadFromStorage();
  }

  isValid(ioc) {
    return entryOf(ioc) !== null;
  }

  add(ioc) {
    const entry = entryOf(ioc);
    if (!entry) return false;
    const key = keyOf(entry.value, entry.type);
    if (this.whitelist.has(key)) return false;
    this.whitelist.set(key, entry);
    // Only an explicit new registration resolves the corresponding lossy legacy entry.
    const legacyValue = refang(entry.value).toLowerCase();
    for (const pending of this.pendingReview) {
      if (refang(pending).toLowerCase() === legacyValue) this.pendingReview.delete(pending);
    }
    this.saveToStorage();
    this.notifyChange();
    return true;
  }

  remove(ioc) {
    const entry = entryOf(ioc);
    const deleted = entry && this.whitelist.delete(keyOf(entry.value, entry.type));
    if (deleted) {
      this.saveToStorage();
      this.notifyChange();
    }
    return Boolean(deleted);
  }

  contains(ioc, type) {
    if (!this.enabled) return false;
    const selectedType = type || entryOf(ioc)?.type;
    return this.whitelist.has(keyOf(ioc, selectedType));
  }

  getAll() {
    return Array.from(this.whitelist.values(), entry => entry.value);
  }

  getPendingReview() {
    return [...this.pendingReview];
  }

  removePending(ioc) {
    if (!this.pendingReview.delete(ioc)) return false;
    this.saveToStorage();
    this.notifyChange();
    return true;
  }

  clear() {
    this.whitelist.clear();
    this.pendingReview.clear();
    this.saveToStorage();
    this.notifyChange();
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    this.saveToStorage();
    this.notifyChange();
  }

  isEnabled() {
    return this.enabled;
  }

  saveToStorage() {
    const data = {
      version: 2,
      whitelist: [...this.whitelist.values()],
      pendingReview: this.getPendingReview(),
      enabled: this.enabled
    };
    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
    } catch (error) {
      console.error('Could not save the whitelist.');
    }
  }

  loadFromStorage() {
    try {
      const stored = localStorage.getItem(this.STORAGE_KEY);
      if (stored) {
        const data = JSON.parse(stored);
        if (!data || !Array.isArray(data.whitelist)) return;
        this.whitelist.clear();
        this.pendingReview.clear();
        if (data.version === 2) {
          for (const item of data.whitelist) {
            const entry = entryOf(item?.value);
            if (entry && entry.type === item.type) this.whitelist.set(keyOf(entry.value, entry.type), entry);
          }
          for (const value of Array.isArray(data.pendingReview) ? data.pendingReview : []) {
            if (typeof value === 'string' && value.trim()) this.pendingReview.add(value);
          }
        } else {
          for (const item of data.whitelist) {
            const value = typeof item === 'string' ? item : item?.value;
            const entry = entryOf(value);
            if (data.version === undefined && entry && !caseSensitive(entry)) {
              this.whitelist.set(keyOf(entry.value, entry.type), entry);
            }
            else if (typeof value === 'string' && value.trim()) this.pendingReview.add(value);
          }
        }
        this.enabled = data.enabled !== false;
        // Do not rewrite an unknown storage version during loading.
        if (data.version === undefined) this.saveToStorage();
      }
    } catch (error) {
      console.error('Failed to load the whitelist.');
    }
  }

  importList(iocList) {
    if (!Array.isArray(iocList)) return 0;
    
    let added = 0;
    iocList.forEach(ioc => {
      if (this.add(ioc)) added++;
    });
    
    return added;
  }

  exportList() {
    return {
      whitelist: this.getAll(),
      pendingReview: this.getPendingReview(),
      enabled: this.enabled,
      exportDate: new Date().toISOString()
    };
  }

  setOnChangeCallback(callback) {
    this.onChangeCallback = callback;
  }

  notifyChange() {
    if (this.onChangeCallback) {
      this.onChangeCallback({
        whitelist: this.getAll(),
        pendingReview: this.getPendingReview(),
        enabled: this.enabled
      });
    }
  }


}
