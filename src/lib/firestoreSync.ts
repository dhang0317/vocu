import { doc, getDoc, setDoc, deleteDoc, onSnapshot, collection, getDocs, query, where, writeBatch, runTransaction, limit as firestoreLimit } from 'firebase/firestore';
import { db } from './firebase';
import { WordSet, WordItem, PracticeLog, QuizItem, UserSettings } from '@/types/vocu';

export interface VocuWorkspaceDoc {
  wordSets: WordSet[];
  words: WordItem[];
  practiceLogs: PracticeLog[];
  quizBank: QuizItem[];
  settings?: UserSettings;
  updatedAt: string;
}

const WORKSPACE_COLLECTION = 'vocu_workspaces';
const DEFAULT_DOC_ID = 'default';
const WORD_BUCKETS_SUBCOLLECTION = 'word_buckets';
const WORD_BUCKET_SIZE = 500;

interface WordBucketDoc {
  bucketIndex: number;
  items: WordItem[];
  updatedAt: string;
}

// 已知雲端 bucket 內容（id -> items JSON），用來只寫入有變動的 bucket、免去每次儲存都重新讀取整個集合
let knownBuckets: Map<string, string> | null = null;

export async function loadWordsFromBuckets(): Promise<WordItem[] | null> {
  try {
    const colRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      WORD_BUCKETS_SUBCOLLECTION
    );
    const snap = await getDocs(colRef);
    if (snap.empty) return null;
    const buckets: WordBucketDoc[] = [];
    snap.forEach((d) => buckets.push(d.data() as WordBucketDoc));
    const known = new Map<string, string>();
    snap.forEach((d) => known.set(d.id, JSON.stringify((d.data() as WordBucketDoc).items ?? [])));
    knownBuckets = known;
    buckets.sort((a, b) => (a.bucketIndex ?? 0) - (b.bucketIndex ?? 0));
    const words: WordItem[] = [];
    for (const b of buckets) {
      if (Array.isArray(b.items)) words.push(...b.items);
    }
    return words;
  } catch (err) {
    console.error('Firestore word_buckets load error:', err);
    return null;
  }
}

async function saveWordsToBuckets(words: WordItem[]): Promise<void> {
  const colRef = collection(
    db,
    WORKSPACE_COLLECTION,
    DEFAULT_DOC_ID,
    WORD_BUCKETS_SUBCOLLECTION
  );
  const existingIds = new Set<string>();
  const compareMap = new Map<string, string>();
  if (knownBuckets) {
    for (const [id, json] of knownBuckets.entries()) {
      existingIds.add(id);
      compareMap.set(id, json);
    }
  } else {
    const existingSnap = await getDocs(colRef);
    existingSnap.forEach((d) => {
      existingIds.add(d.id);
      const data = d.data() as WordBucketDoc;
      if (Array.isArray(data?.items)) {
        compareMap.set(d.id, JSON.stringify(data.items));
      }
    });
  }

  // Safety guard: never wipe all cloud word buckets when local state is empty
  if (words.length === 0 && existingIds.size > 0) {
    console.warn('Refusing to overwrite non-empty word_buckets with empty words array');
    return;
  }

  const nowIso = new Date().toISOString();
  const ops: Array<{ type: 'set'; id: string; data: WordBucketDoc } | { type: 'delete'; id: string }> = [];
  const newIds = new Set<string>();
  const nextKnown = new Map<string, string>();

  for (let i = 0; i < words.length; i += WORD_BUCKET_SIZE) {
    const bucketIndex = Math.floor(i / WORD_BUCKET_SIZE);
    const bucketId = `bucket_${bucketIndex}`;
    newIds.add(bucketId);
    const slice = words.slice(i, i + WORD_BUCKET_SIZE);
    const json = JSON.stringify(slice);
    nextKnown.set(bucketId, json);
    if (compareMap.get(bucketId) === json) continue; // 沒變動，不重寫
    ops.push({
      type: 'set',
      id: bucketId,
      data: {
        bucketIndex,
        items: JSON.parse(json),
        updatedAt: nowIso,
      },
    });
  }

  for (const oldId of existingIds) {
    if (!newIds.has(oldId)) {
      ops.push({ type: 'delete', id: oldId });
    }
  }

  const BATCH_LIMIT = 450;
  for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
    const batch = writeBatch(db);
    for (const op of ops.slice(i, i + BATCH_LIMIT)) {
      const ref = doc(colRef, op.id);
      if (op.type === 'set') {
        batch.set(ref, op.data);
      } else {
        batch.delete(ref);
      }
    }
    try {
      await batch.commit();
    } catch (err) {
      knownBuckets = null; // 狀態不確定，下次儲存重新讀取
      throw err;
    }
  }
  knownBuckets = nextKnown;
}

/** 僅讀取主文件（不含 word_buckets 內 2 萬多個單字），首頁可先秒開顯示單字集清單。 */
export async function loadWorkspaceMetaFromFirestore(): Promise<VocuWorkspaceDoc | null> {
  try {
    const ref = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    return snap.data() as VocuWorkspaceDoc;
  } catch (err) {
    console.error('Firestore meta load error:', err);
    return null;
  }
}

export async function loadWorkspaceFromFirestore(): Promise<VocuWorkspaceDoc | null> {
  try {
    const ref = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    const [snap, bucketWords] = await Promise.all([getDoc(ref), loadWordsFromBuckets()]);
    if (!snap.exists()) return null;
    const data = snap.data() as VocuWorkspaceDoc;
    if (bucketWords !== null) {
      return { ...data, words: bucketWords };
    }
    return data;
  } catch (err) {
    console.error('Firestore load error:', err);
    return null;
  }
}

export function subscribeWorkspaceFromFirestore(
  onUpdate: (data: VocuWorkspaceDoc) => void
): () => void {
  const ref = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
  return onSnapshot(
    ref,
    async (snap) => {
      if (snap.exists()) {
        const data = snap.data() as VocuWorkspaceDoc;
        if (!Array.isArray(data.words) || data.words.length === 0) {
          const bucketWords = await loadWordsFromBuckets();
          if (bucketWords !== null) {
            onUpdate({ ...data, words: bucketWords });
            return;
          }
        }
        onUpdate(data);
      }
    },
    (err) => {
      console.error('Firestore snapshot error:', err);
    }
  );
}

export async function saveWorkspaceToFirestore(
  data: VocuWorkspaceDoc
): Promise<{ ok: boolean; error?: string }> {
  const result = await updateWorkspaceTransaction(() => ({
    next: data,
    result: undefined,
  }));
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

export async function updateWorkspaceTransaction<T>(
  updater: (current: VocuWorkspaceDoc | null) => { next: VocuWorkspaceDoc; result: T } | { error: string }
): Promise<{ ok: boolean; result?: T; error?: string; docSizeBytes?: number }> {
  let lastDocSizeBytes: number | undefined;
  try {
    const workspaceRef = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    const bucketColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      WORD_BUCKETS_SUBCOLLECTION
    );
    let committedKnownBuckets: Map<string, string> | null = null;

    // Read the workspace and every word bucket inside the same transaction.
    // Firestore retries the callback if any of these documents change, preventing
    // stale bucket snapshots from overwriting a concurrent word update.
    const txResult = await runTransaction(db, async (tx) => {
      const [workspaceSnap, bucketSnap] = await Promise.all([
        tx.get(workspaceRef),
        tx.get(query(bucketColRef)),
      ]);

      const existingBuckets = new Map<string, WordBucketDoc>();
      const currentWords: WordItem[] = [];
      bucketSnap.forEach((bucketDoc) => {
        const bucket = bucketDoc.data() as WordBucketDoc;
        existingBuckets.set(bucketDoc.id, bucket);
      });
      const sortedBuckets = Array.from(existingBuckets.values()).sort(
        (a, b) => (a.bucketIndex ?? 0) - (b.bucketIndex ?? 0)
      );
      for (const bucket of sortedBuckets) {
        if (Array.isArray(bucket.items)) currentWords.push(...bucket.items);
      }

      const current = workspaceSnap.exists()
        ? ({ ...(workspaceSnap.data() as VocuWorkspaceDoc), words: currentWords } as VocuWorkspaceDoc)
        : null;
      const outcome = updater(current);
      if ('error' in outcome) throw new Error(outcome.error);

      const nextWords = Array.isArray(outcome.next.words) ? outcome.next.words : [];
      if (nextWords.length === 0 && existingBuckets.size > 0) {
        throw new Error(
          'Refusing to replace existing cloud words with an empty list. Reload the workspace before saving.'
        );
      }

      const cleanJson = JSON.stringify({ ...outcome.next, words: [] });
      lastDocSizeBytes = Buffer.byteLength(cleanJson, 'utf8');
      const cleanData = JSON.parse(cleanJson);
      const nowIso = new Date().toISOString();
      const nextIds = new Set<string>();
      const nextKnown = new Map<string, string>();
      let writeCount = 1; // workspace document

      for (let i = 0; i < nextWords.length; i += WORD_BUCKET_SIZE) {
        const bucketIndex = Math.floor(i / WORD_BUCKET_SIZE);
        const bucketId = `bucket_${bucketIndex}`;
        const items = nextWords.slice(i, i + WORD_BUCKET_SIZE);
        const itemsJson = JSON.stringify(items);
        nextIds.add(bucketId);
        nextKnown.set(bucketId, itemsJson);
        const oldBucket = existingBuckets.get(bucketId);
        if (!oldBucket || JSON.stringify(oldBucket.items ?? []) !== itemsJson) {
          writeCount += 1;
        }
      }
      for (const oldId of existingBuckets.keys()) {
        if (!nextIds.has(oldId)) writeCount += 1;
      }

      // A single Firestore transaction is atomic but limited to 500 writes.
      // Fail explicitly rather than falling back to unsafe non-atomic chunks.
      if (writeCount > 450) {
        throw new Error(
          `Workspace update requires ${writeCount} Firestore writes; maximum safe transaction size is 450.`
        );
      }

      for (let i = 0; i < nextWords.length; i += WORD_BUCKET_SIZE) {
        const bucketIndex = Math.floor(i / WORD_BUCKET_SIZE);
        const bucketId = `bucket_${bucketIndex}`;
        const items = nextWords.slice(i, i + WORD_BUCKET_SIZE);
        const itemsJson = JSON.stringify(items);
        const oldBucket = existingBuckets.get(bucketId);
        if (oldBucket && JSON.stringify(oldBucket.items ?? []) === itemsJson) continue;
        tx.set(doc(bucketColRef, bucketId), {
          bucketIndex,
          items,
          updatedAt: nowIso,
        } satisfies WordBucketDoc);
      }
      for (const oldId of existingBuckets.keys()) {
        if (!nextIds.has(oldId)) tx.delete(doc(bucketColRef, oldId));
      }
      tx.set(workspaceRef, cleanData, { merge: true });
      committedKnownBuckets = nextKnown;
      return outcome.result;
    });

    return { ok: true, result: txResult, docSizeBytes: lastDocSizeBytes };
  } catch (err) {
    console.error('Firestore transaction error:', err);
    const msg = err instanceof Error ? err.message : String(err);
    const sizeInfo = lastDocSizeBytes ? ` (docSizeBytes=${lastDocSizeBytes})` : '';
    return { ok: false, error: `${msg}${sizeInfo}`, docSizeBytes: lastDocSizeBytes };
  }
}

let mcpQuizzesCache: { items: QuizItem[]; expiresAt: number } | null = null;
const MCP_QUIZZES_CACHE_TTL_MS = 60_000;

export function invalidateMcpQuizzesCache() {
  mcpQuizzesCache = null;
}

const QUIZ_BUCKETS_SUBCOLLECTION = 'quiz_buckets';
const LEGACY_QUIZZES_SUBCOLLECTION = 'quizzes';
const QUIZ_BUCKET_SIZE = 200;

interface QuizBucketDoc {
  setId: string;
  bucketIndex: number;
  items: QuizItem[];
  updatedAt: string;
}

function makeQuizBucketId(setId: string, bucketIndex: number): string {
  return `${encodeURIComponent(setId || '__unassigned__')}__${bucketIndex}`;
}

export async function saveMcpQuizzesToSubcollection(
  items: QuizItem[]
): Promise<{ ok: boolean; error?: string }> {
  if (!items || items.length === 0) return { ok: true };
  try {
    const bucketColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      QUIZ_BUCKETS_SUBCOLLECTION
    );
    const snap = await getDocs(bucketColRef);

    // Group existing bucket docs and items by setId
    const existingBucketsBySet = new Map<string, string[]>();
    const itemsBySet = new Map<string, Map<string, QuizItem>>();
    const idToOldSet = new Map<string, string>();

    snap.forEach((d) => {
      const data = d.data() as QuizBucketDoc;
      const setId = data.setId || '__unassigned__';
      const ids = existingBucketsBySet.get(setId) || [];
      ids.push(d.id);
      existingBucketsBySet.set(setId, ids);

      let setMap = itemsBySet.get(setId);
      if (!setMap) {
        setMap = new Map<string, QuizItem>();
        itemsBySet.set(setId, setMap);
      }
      if (Array.isArray(data.items)) {
        for (const q of data.items) {
          if (q && q.id) {
            setMap.set(q.id, q);
            idToOldSet.set(q.id, setId);
          }
        }
      }
    });

    const affectedSets = new Set<string>();
    for (const raw of items) {
      if (!raw || !raw.id) continue;
      const cleanItem = JSON.parse(JSON.stringify(raw)) as QuizItem;
      const targetSetId = cleanItem.setId || '__unassigned__';
      const oldSetId = idToOldSet.get(cleanItem.id);
      if (oldSetId && oldSetId !== targetSetId) {
        itemsBySet.get(oldSetId)?.delete(cleanItem.id);
        affectedSets.add(oldSetId);
      }
      let targetMap = itemsBySet.get(targetSetId);
      if (!targetMap) {
        targetMap = new Map<string, QuizItem>();
        itemsBySet.set(targetSetId, targetMap);
      }
      targetMap.set(cleanItem.id, cleanItem);
      affectedSets.add(targetSetId);
    }

    const ops: Array<{ type: 'set'; id: string; data: QuizBucketDoc } | { type: 'delete'; id: string }> = [];
    const nowIso = new Date().toISOString();

    for (const setId of affectedSets) {
      const allSetItems = Array.from(itemsBySet.get(setId)?.values() || []);
      const newBucketIds = new Set<string>();
      for (let i = 0; i < allSetItems.length; i += QUIZ_BUCKET_SIZE) {
        const bucketIndex = Math.floor(i / QUIZ_BUCKET_SIZE);
        const bucketId = makeQuizBucketId(setId, bucketIndex);
        newBucketIds.add(bucketId);
        ops.push({
          type: 'set',
          id: bucketId,
          data: {
            setId,
            bucketIndex,
            items: allSetItems.slice(i, i + QUIZ_BUCKET_SIZE),
            updatedAt: nowIso,
          },
        });
      }
      const prevBucketIds = existingBucketsBySet.get(setId) || [];
      for (const oldId of prevBucketIds) {
        if (!newBucketIds.has(oldId)) {
          ops.push({ type: 'delete', id: oldId });
        }
      }
    }

    const BATCH_LIMIT = 450;
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
      const batch = writeBatch(db);
      for (const op of ops.slice(i, i + BATCH_LIMIT)) {
        const ref = doc(bucketColRef, op.id);
        if (op.type === 'set') {
          batch.set(ref, op.data);
        } else {
          batch.delete(ref);
        }
      }
      await batch.commit();
    }

    invalidateMcpQuizzesCache();
    return { ok: true };
  } catch (err) {
    console.error('Firestore quiz_buckets save error:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function subscribeMcpQuizzesFromSubcollection(
  onUpdate: (items: QuizItem[]) => void
): () => void {
  const bucketColRef = collection(
    db,
    WORKSPACE_COLLECTION,
    DEFAULT_DOC_ID,
    QUIZ_BUCKETS_SUBCOLLECTION
  );
  return onSnapshot(
    bucketColRef,
    (snap) => {
      const items: QuizItem[] = [];
      snap.forEach((d) => {
        const data = d.data() as QuizBucketDoc;
        if (Array.isArray(data.items)) items.push(...data.items);
      });
      onUpdate(items);
    },
    (err) => {
      console.error('Firestore quiz_buckets snapshot error:', err);
    }
  );
}

export async function loadMcpQuizzesFromSubcollection(
  forceRefresh = false
): Promise<QuizItem[]> {
  if (!forceRefresh && mcpQuizzesCache && Date.now() < mcpQuizzesCache.expiresAt) {
    return mcpQuizzesCache.items;
  }
  try {
    const legacyColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      LEGACY_QUIZZES_SUBCOLLECTION
    );
    const bucketColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      QUIZ_BUCKETS_SUBCOLLECTION
    );
    const [legacySnap, bucketSnap] = await Promise.all([
      getDocs(legacyColRef),
      getDocs(bucketColRef),
    ]);

    const merged = new Map<string, QuizItem>();
    legacySnap.forEach((d) => {
      const q = d.data() as QuizItem;
      if (q && q.id) merged.set(q.id, q);
    });
    // Bucketed items take precedence over legacy per-item docs
    bucketSnap.forEach((d) => {
      const data = d.data() as QuizBucketDoc;
      if (Array.isArray(data.items)) {
        for (const q of data.items) {
          if (q && q.id) merged.set(q.id, q);
        }
      }
    });

    const items = Array.from(merged.values());
    mcpQuizzesCache = { items, expiresAt: Date.now() + MCP_QUIZZES_CACHE_TTL_MS };
    return items;
  } catch (err) {
    console.error('Firestore quiz collection load error:', err);
    throw err;
  }
}

export async function loadMcpQuizzesBySetId(setId: string): Promise<QuizItem[]> {
  try {
    const legacyColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      LEGACY_QUIZZES_SUBCOLLECTION
    );
    const bucketColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      QUIZ_BUCKETS_SUBCOLLECTION
    );
    // Read both storage formats completely. A timeout must not be treated as
    // an empty legacy collection, otherwise older quizzes silently disappear.
    const [bucketSnap, legacySnap] = await Promise.all([
      getDocs(query(bucketColRef, where('setId', '==', setId))),
      getDocs(query(legacyColRef, where('setId', '==', setId))),
    ]);

    const merged = new Map<string, QuizItem>();
    legacySnap.forEach((d) => {
      const q = d.data() as QuizItem;
      if (q && q.id) merged.set(q.id, q);
    });
    bucketSnap.forEach((d) => {
      const data = d.data() as QuizBucketDoc;
      if (Array.isArray(data.items)) {
        for (const q of data.items) {
          if (q && q.id) merged.set(q.id, q);
        }
      }
    });

    return Array.from(merged.values());
  } catch (err) {
    console.error(`Firestore quiz load failed for set ${setId}:`, err);
    throw err;
  }
}

export async function deleteMcpQuizzesFromSubcollection(
  ids: string[]
): Promise<{ ok: boolean; error?: string }> {
  if (!ids || ids.length === 0) return { ok: true };
  try {
    const idSet = new Set(ids);
    const bucketColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      QUIZ_BUCKETS_SUBCOLLECTION
    );
    const bucketSnap = await getDocs(bucketColRef);

    const affectedSets = new Set<string>();
    const existingBucketsBySet = new Map<string, string[]>();
    const itemsBySet = new Map<string, QuizItem[]>();

    bucketSnap.forEach((d) => {
      const data = d.data() as QuizBucketDoc;
      const setId = data.setId || '__unassigned__';
      const bucketIds = existingBucketsBySet.get(setId) || [];
      bucketIds.push(d.id);
      existingBucketsBySet.set(setId, bucketIds);

      const list = itemsBySet.get(setId) || [];
      if (Array.isArray(data.items)) {
        for (const q of data.items) {
          if (q && q.id && idSet.has(q.id)) {
            affectedSets.add(setId);
          } else if (q && q.id) {
            list.push(q);
          }
        }
      }
      itemsBySet.set(setId, list);
    });

    if (affectedSets.size > 0) {
      const nowIso = new Date().toISOString();
      const ops: Array<
        | { type: 'set'; id: string; data: QuizBucketDoc }
        | { type: 'delete'; id: string }
      > = [];

      for (const setId of affectedSets) {
        const remaining = itemsBySet.get(setId) || [];
        const newBucketIds = new Set<string>();
        for (let i = 0; i < remaining.length; i += QUIZ_BUCKET_SIZE) {
          const bucketIndex = Math.floor(i / QUIZ_BUCKET_SIZE);
          const bucketId = makeQuizBucketId(setId, bucketIndex);
          newBucketIds.add(bucketId);
          ops.push({
            type: 'set',
            id: bucketId,
            data: {
              setId,
              bucketIndex,
              items: remaining.slice(i, i + QUIZ_BUCKET_SIZE),
              updatedAt: nowIso,
            },
          });
        }
        for (const oldId of existingBucketsBySet.get(setId) || []) {
          if (!newBucketIds.has(oldId)) {
            ops.push({ type: 'delete', id: oldId });
          }
        }
      }

      // Firestore writeBatch supports at most 500 writes. Keep headroom for
      // future metadata writes and commit large deletions in safe chunks.
      const BATCH_LIMIT = 450;
      for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
        const batch = writeBatch(db);
        for (const op of ops.slice(i, i + BATCH_LIMIT)) {
          const bucketRef = doc(bucketColRef, op.id);
          if (op.type === 'set') {
            batch.set(bucketRef, op.data);
          } else {
            batch.delete(bucketRef);
          }
        }
        await batch.commit();
      }
    }

    // Delete from the legacy collection too, even when the same ID was
    // found in a bucket. During migration a quiz may exist in both places;
    // leaving the legacy copy would make a deleted quiz reappear on reload.
    const legacyIds = ids;
    if (legacyIds.length > 0) {
      const legacyColRef = collection(
        db,
        WORKSPACE_COLLECTION,
        DEFAULT_DOC_ID,
        LEGACY_QUIZZES_SUBCOLLECTION
      );
      const BATCH_LIMIT = 450;
      for (let i = 0; i < legacyIds.length; i += BATCH_LIMIT) {
        const batch = writeBatch(db);
        for (const id of legacyIds.slice(i, i + BATCH_LIMIT)) {
          batch.delete(doc(legacyColRef, id));
        }
        await batch.commit();
      }
    }

    invalidateMcpQuizzesCache();
    return { ok: true };
  } catch (err) {
    // A chunked write may have partially committed. Force the next read to
    // fetch Firestore instead of serving a stale in-memory quiz list.
    invalidateMcpQuizzesCache();
    console.error('Firestore quiz_buckets delete error:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteQuizzesBySetId(
  setId: string
): Promise<{ ok: boolean; deletedCount?: number; error?: string }> {
  if (!setId) return { ok: true, deletedCount: 0 };
  try {
    const bucketColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      QUIZ_BUCKETS_SUBCOLLECTION
    );
    const legacyColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      LEGACY_QUIZZES_SUBCOLLECTION
    );

    const [bucketSnap, legacySnap] = await Promise.all([
      getDocs(query(bucketColRef, where('setId', '==', setId))),
      getDocs(query(legacyColRef, where('setId', '==', setId))),
    ]);

    const refsToDelete = [
      ...bucketSnap.docs.map((d) => d.ref),
      ...legacySnap.docs.map((d) => d.ref),
    ];

    const BATCH_LIMIT = 450;
    for (let i = 0; i < refsToDelete.length; i += BATCH_LIMIT) {
      const batch = writeBatch(db);
      for (const ref of refsToDelete.slice(i, i + BATCH_LIMIT)) {
        batch.delete(ref);
      }
      await batch.commit();
    }

    invalidateMcpQuizzesCache();
    return { ok: true, deletedCount: refsToDelete.length };
  } catch (err) {
    console.error('Firestore deleteQuizzesBySetId error:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function migrateLegacyQuizzesToBuckets(
  deleteLegacy = true,
  batchLimit = 500
): Promise<{
  ok: boolean;
  migratedCount?: number;
  deletedLegacyCount?: number;
  hasMore?: boolean;
  error?: string;
}> {
  try {
    const legacyColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      LEGACY_QUIZZES_SUBCOLLECTION
    );
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(batchLimit)));
    const legacySnap = await getDocs(query(legacyColRef, firestoreLimit(safeLimit)));
    const legacyItems: QuizItem[] = [];
    const legacyDocIds: string[] = [];

    legacySnap.forEach((d) => {
      const raw = d.data() as Partial<QuizItem> | null;
      // Older documents may rely on the Firestore document ID instead of
      // storing an embedded "id". Preserve those quizzes during migration.
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id : d.id;
      legacyItems.push({ ...raw, id } as QuizItem);
      legacyDocIds.push(d.id);
    });

    if (legacySnap.empty) {
      return { ok: true, migratedCount: 0, deletedLegacyCount: 0, hasMore: false };
    }
    if (legacyItems.length === 0) {
      // Keep malformed legacy documents in place rather than deleting data
      // that could not be migrated.
      return {
        ok: true,
        migratedCount: 0,
        deletedLegacyCount: 0,
        hasMore: legacySnap.size === safeLimit,
      };
    }

    const saveRes = await saveMcpQuizzesToSubcollection(legacyItems);
    if (!saveRes.ok) {
      return { ok: false, error: saveRes.error || '寫入 quiz_buckets 失敗' };
    }

    let deletedLegacyCount = 0;
    if (deleteLegacy) {
      const BATCH_LIMIT = 450;
      for (let i = 0; i < legacyDocIds.length; i += BATCH_LIMIT) {
        const chunk = legacyDocIds.slice(i, i + BATCH_LIMIT);
        const batch = writeBatch(db);
        for (const id of chunk) {
          batch.delete(doc(legacyColRef, id));
        }
        await batch.commit();
        deletedLegacyCount += chunk.length;
      }
    }

    invalidateMcpQuizzesCache();
    return {
      ok: true,
      migratedCount: legacyItems.length,
      deletedLegacyCount,
      hasMore: legacySnap.size === safeLimit,
    };
  } catch (err) {
    console.error('Firestore quiz migration error:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface ReportedQuizIssue {
  id: string;
  questionHash: string;
  quizId?: string;
  setId?: string;
  type?: string;
  targetTerm?: string;
  sentence?: string;
  note?: string;
  isCorrect?: boolean;
  userAnswer?: string;
  correctAnswer?: string;
  reportedAt: string;
}

const REPORTED_ISSUES_SUBCOLLECTION = 'reported_issues';

export async function reportQuizIssue(
  issue: Omit<ReportedQuizIssue, 'id' | 'reportedAt'>
): Promise<{ ok: boolean; id?: string; error?: string }> {
  try {
    const id = issue.questionHash?.trim() || `issue-${Date.now()}`;
    const ref = doc(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      REPORTED_ISSUES_SUBCOLLECTION,
      id
    );
    const cleanIssue: Record<string, unknown> = {
      id,
      reportedAt: new Date().toISOString(),
    };
    for (const [k, v] of Object.entries(issue)) {
      if (v !== undefined) cleanIssue[k] = v;
    }
    await setDoc(ref, cleanIssue);
    return { ok: true, id };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function loadReportedIssues(): Promise<ReportedQuizIssue[]> {
  try {
    const colRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      REPORTED_ISSUES_SUBCOLLECTION
    );
    const snap = await getDocs(colRef);
    const items: ReportedQuizIssue[] = [];
    snap.forEach((d) => items.push(d.data() as ReportedQuizIssue));
    items.sort((a, b) => (b.reportedAt || '').localeCompare(a.reportedAt || ''));
    return items;
  } catch {
    return [];
  }
}

export async function resolveReportedIssue(
  id: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const ref = doc(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      REPORTED_ISSUES_SUBCOLLECTION,
      id
    );
    await deleteDoc(ref);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

