// Saved work (jobs, audio parts, translated lines) in IndexedDB, so a job survives the app being
// closed or killed and can be resumed. Falls back to memory when IndexedDB is unavailable
// (private windows, blocked storage), so the app still works, just without resume after a reload.

const NAME = "mtj-v1";
const mem = { jobs: new Map(), parts: new Map(), cues: new Map() };
let dbPromise = null;

const key = (id, i) => `${id}:${String(i).padStart(5, "0")}`;
const range = (id) => IDBKeyRange.bound(`${id}:`, `${id}:\uffff`);

function open() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) return reject(new Error("no indexedDB"));
    let r;
    try { r = indexedDB.open(NAME, 1); } catch (e) { return reject(e); }
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("jobs")) db.createObjectStore("jobs", { keyPath: "id" });
      if (!db.objectStoreNames.contains("parts")) db.createObjectStore("parts");
      if (!db.objectStoreNames.contains("cues")) db.createObjectStore("cues");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error("blocked"));
  });
}

async function db() {
  if (!dbPromise) dbPromise = open().catch(() => null);
  return dbPromise;
}

// Runs fn inside one transaction. fn may return an IDBRequest (its result is returned) or a value.
async function run(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let out;
    try { out = fn(t); } catch (e) { reject(e); return; }
    t.oncomplete = () => resolve(out && typeof out === "object" && "result" in out ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("aborted"));
  });
}

export async function putJob(job) {
  job.updatedAt = Date.now();
  if (!(await db())) { mem.jobs.set(job.id, JSON.parse(JSON.stringify(job))); return; }
  await run(["jobs"], "readwrite", (t) => t.objectStore("jobs").put(job));
}

export async function getJob(id) {
  if (!(await db())) return mem.jobs.get(id) || null;
  return (await run(["jobs"], "readonly", (t) => t.objectStore("jobs").get(id))) || null;
}

export async function listJobs() {
  let arr;
  if (!(await db())) arr = [...mem.jobs.values()];
  else arr = await run(["jobs"], "readonly", (t) => t.objectStore("jobs").getAll());
  return (arr || []).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function putParts(id, blobs) {
  if (!(await db())) { blobs.forEach((b, i) => mem.parts.set(key(id, i), b)); return; }
  await run(["parts"], "readwrite", (t) => {
    const s = t.objectStore("parts");
    blobs.forEach((b, i) => s.put(b, key(id, i)));
  });
}

export async function getPart(id, i) {
  if (!(await db())) return mem.parts.get(key(id, i)) || null;
  return (await run(["parts"], "readonly", (t) => t.objectStore("parts").get(key(id, i)))) || null;
}

export async function getAllParts(id) {
  if (!(await db())) {
    return [...mem.parts.keys()].filter((k) => k.startsWith(`${id}:`)).sort().map((k) => mem.parts.get(k));
  }
  return run(["parts"], "readonly", (t) => t.objectStore("parts").getAll(range(id)));
}

export async function putCues(id, i, cues) {
  if (!(await db())) { mem.cues.set(key(id, i), cues); return; }
  await run(["cues"], "readwrite", (t) => t.objectStore("cues").put(cues, key(id, i)));
}

// All saved lines of a job, in part order.
export async function loadCues(id) {
  let groups;
  if (!(await db())) {
    groups = [...mem.cues.keys()].filter((k) => k.startsWith(`${id}:`)).sort().map((k) => mem.cues.get(k));
  } else {
    groups = await run(["cues"], "readonly", (t) => t.objectStore("cues").getAll(range(id)));
  }
  return (groups || []).flat();
}

export async function deleteJob(id) {
  if (!(await db())) {
    mem.jobs.delete(id);
    for (const m of [mem.parts, mem.cues]) for (const k of [...m.keys()]) if (k.startsWith(`${id}:`)) m.delete(k);
    return;
  }
  await run(["jobs", "parts", "cues"], "readwrite", (t) => {
    t.objectStore("jobs").delete(id);
    t.objectStore("parts").delete(range(id));
    t.objectStore("cues").delete(range(id));
  });
}
