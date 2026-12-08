import type { Conversation } from "./transcript";

export interface CachedSessionEntry {
  sessionId: string;
  machineId: string;
  lastSequence: number;
  cloudHistorySequence: number;
  conversation: Conversation;
  draft: string;
  scrollTop: number;
  updatedAt: number;
  byteEstimate: number;
}

const MAX_MEMORY_ENTRIES = 24;
const MAX_MEMORY_BYTES = 16 * 1024 * 1024;
const IDB_NAME = "fieldwork-session-cache-v1";
const IDB_STORE = "sessions";
const PERSIST_PREF_KEY = "rac-persistent-cache";

const memoryCache = new Map<string, CachedSessionEntry>();
let totalMemoryBytes = 0;

function estimateBytes(entry: Omit<CachedSessionEntry, "byteEstimate" | "updatedAt">): number {
  let bytes = entry.draft.length * 2 + 512;
  for (const item of entry.conversation.activity) {
    bytes += item.text.length * 2 + 128;
  }
  return bytes;
}

function cacheKey(partition: string, sessionId: string): string {
  return `${partition}::${sessionId}`;
}

function currentOrigin(): string {
  return typeof window !== "undefined" ? window.location.origin : "local";
}

export function isPersistentCacheEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(PERSIST_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

export function setPersistentCacheEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      if (enabled) localStorage.setItem(PERSIST_PREF_KEY, "1");
      else localStorage.removeItem(PERSIST_PREF_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  if (!enabled) {
    void clearIndexedDb();
  }
}

function evictIfNeeded(): void {
  while (
    memoryCache.size > MAX_MEMORY_ENTRIES ||
    (totalMemoryBytes > MAX_MEMORY_BYTES && memoryCache.size > 1)
  ) {
    const oldestKey = memoryCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = memoryCache.get(oldestKey);
    memoryCache.delete(oldestKey);
    if (oldest) totalMemoryBytes = Math.max(0, totalMemoryBytes - oldest.byteEstimate);
  }
}

export function getCachedSession(
  sessionId: string,
  partition = currentOrigin(),
  expectedMachineId?: string,
): CachedSessionEntry | undefined {
  const key = cacheKey(partition, sessionId);
  const entry = memoryCache.get(key);
  if (!entry) return undefined;
  if (expectedMachineId && entry.machineId && entry.machineId !== expectedMachineId) {
    memoryCache.delete(key);
    totalMemoryBytes = Math.max(0, totalMemoryBytes - entry.byteEstimate);
    return undefined;
  }
  // Touch LRU order.
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry;
}

export function putCachedSession(
  entry: Omit<CachedSessionEntry, "byteEstimate" | "updatedAt">,
  partition = currentOrigin(),
): CachedSessionEntry {
  const key = cacheKey(partition, entry.sessionId);
  const existing = memoryCache.get(key);
  if (existing) {
    memoryCache.delete(key);
    totalMemoryBytes = Math.max(0, totalMemoryBytes - existing.byteEstimate);
  }
  const full: CachedSessionEntry = {
    ...entry,
    updatedAt: Date.now(),
    byteEstimate: estimateBytes(entry),
  };
  memoryCache.set(key, full);
  totalMemoryBytes += full.byteEstimate;
  evictIfNeeded();
  if (isPersistentCacheEnabled()) {
    void writeIndexedDb(key, full);
  }
  return full;
}

export function updateCachedDraft(
  sessionId: string,
  draft: string,
  partition = currentOrigin(),
): void {
  const entry = memoryCache.get(cacheKey(partition, sessionId));
  if (!entry) return;
  entry.draft = draft;
  entry.updatedAt = Date.now();
}

export function updateCachedScroll(
  sessionId: string,
  scrollTop: number,
  partition = currentOrigin(),
): void {
  const entry = memoryCache.get(cacheKey(partition, sessionId));
  if (!entry) return;
  entry.scrollTop = scrollTop;
}

export function clearCachedSessions(partition?: string): void {
  if (!partition) {
    memoryCache.clear();
    totalMemoryBytes = 0;
    void clearIndexedDb();
    return;
  }
  const prefix = `${partition}::`;
  for (const [key, entry] of memoryCache.entries()) {
    if (key.startsWith(prefix)) {
      memoryCache.delete(key);
      totalMemoryBytes = Math.max(0, totalMemoryBytes - entry.byteEstimate);
    }
  }
  void clearIndexedDb(prefix);
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeIndexedDb(key: string, entry: CachedSessionEntry): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, "readwrite");
    const store = tx.objectStore(IDB_STORE);
    // Serialize sets as arrays for IndexedDB structured clone safety.
    const serializable = {
      ...entry,
      conversation: {
        ...entry.conversation,
        finishedTurns: [...entry.conversation.finishedTurns],
        work: entry.conversation.work
          ? {
              ...entry.conversation.work,
              runningTools: [...entry.conversation.work.runningTools],
            }
          : undefined,
      },
    };
    store.put(serializable, key);
  } catch {
    // Ignore IDB quota/serialization errors.
  } finally {
    db.close();
  }
}

export async function loadPersistedSession(
  sessionId: string,
  partition = currentOrigin(),
  expectedMachineId?: string,
): Promise<CachedSessionEntry | undefined> {
  const inMemory = getCachedSession(sessionId, partition, expectedMachineId);
  if (inMemory) return inMemory;
  if (!isPersistentCacheEnabled()) return undefined;
  const db = await openCacheDb();
  if (!db) return undefined;
  const key = cacheKey(partition, sessionId);
  try {
    const raw = await new Promise<unknown>((resolve) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    });
    if (!raw || typeof raw !== "object") return undefined;
    const parsed = raw as CachedSessionEntry & {
      conversation: Omit<Conversation, "finishedTurns" | "work"> & {
        finishedTurns: string[] | Set<string>;
        work?: {
          turnId: string;
          startedAt?: string;
          streaming: boolean;
          runningTools: string[] | Set<string>;
        };
      };
    };
    if (expectedMachineId && parsed.machineId !== expectedMachineId) return undefined;
    const hydrated: CachedSessionEntry = {
      ...parsed,
      conversation: {
        ...parsed.conversation,
        finishedTurns: new Set(parsed.conversation.finishedTurns),
        ...(parsed.conversation.work && {
          work: {
            ...parsed.conversation.work,
            runningTools: new Set(parsed.conversation.work.runningTools),
          },
        }),
      },
    };
    memoryCache.set(key, hydrated);
    totalMemoryBytes += hydrated.byteEstimate;
    evictIfNeeded();
    return hydrated;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

async function clearIndexedDb(prefix?: string): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, "readwrite");
    const store = tx.objectStore(IDB_STORE);
    if (!prefix) {
      store.clear();
      return;
    }
    const keysReq = store.getAllKeys();
    keysReq.onsuccess = () => {
      for (const key of keysReq.result) {
        if (typeof key === "string" && key.startsWith(prefix)) {
          store.delete(key);
        }
      }
    };
  } catch {
    // Ignore IDB errors.
  } finally {
    db.close();
  }
}
