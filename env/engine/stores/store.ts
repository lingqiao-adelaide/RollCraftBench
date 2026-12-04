
const memory = new Map<string, string>();
const hasStorage = (() => {
  try {
    return typeof localStorage !== "undefined";
  } catch {
    return false;
  }
})();

/** Saved data on this device (localStorage, or memory where there is none). */
export const storage = {
  get(key: string): string | null {
    if (!hasStorage) return memory.get(key) ?? null;
    try {
      return localStorage.getItem(key);
    } catch {
      return memory.get(key) ?? null;
    }
  },
  set(key: string, value: string | null) {
    if (value === null) memory.delete(key);
    else memory.set(key, value);
    if (!hasStorage) return;
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // Full or blocked: kept in memory for this visit.
    }
  },
  json<T>(key: string, fallback: T): T {
    const raw = storage.get(key);
    if (raw === null) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  },
  setJSON(key: string, value: unknown) {
    storage.set(key, JSON.stringify(value));
  },
};

/** Something the UI watches: it re-renders when `changed()` is called. */
export class Observable {
  private listeners = new Set<() => void>();
  private revision = 0;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = () => this.revision;

  protected changed() {
    this.revision++;
    for (const l of [...this.listeners]) l();
  }
}


/** A value saved on this device, like `@AppStorage`. */
export class Setting<T> extends Observable {
  private value: T;

  constructor(private readonly key: string, fallback: T) {
    super();
    this.value = storage.json(key, fallback);
  }

  get(): T {
    return this.value;
  }

  set(value: T) {
    this.value = value;
    storage.setJSON(this.key, value);
    this.changed();
  }
}

