import { doc, getDoc, setDoc, deleteDoc, onSnapshot, collection, getDocs, query, where, writeBatch, runTransaction } from 'firebase/firestore';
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

export async function loadWorkspaceFromFirestore(): Promise<VocuWorkspaceDoc | null> {
  try {
    const ref = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    return snap.data() as VocuWorkspaceDoc;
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
    (snap) => {
      if (snap.exists()) {
        onUpdate(snap.data() as VocuWorkspaceDoc);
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
  try {
    const ref = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    const cleanData = JSON.parse(JSON.stringify(data));
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Firestore write timeout (10s)')), 10000)
    );
    await Promise.race([setDoc(ref, cleanData, { merge: true }), timeoutPromise]);
    return { ok: true };
  } catch (err) {
    console.error('Firestore save error:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function updateWorkspaceTransaction<T>(
  updater: (current: VocuWorkspaceDoc | null) => { next: VocuWorkspaceDoc; result: T } | { error: string }
): Promise<{ ok: boolean; result?: T; error?: string; docSizeBytes?: number }> {
  let lastDocSizeBytes: number | undefined;
  try {
    const ref = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Firestore transaction timeout (15s)')), 15000)
    );
    const txResult = await Promise.race([
      runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        const current = snap.exists() ? (snap.data() as VocuWorkspaceDoc) : null;
        const outcome = updater(current);
        if ('error' in outcome) {
          throw new Error(outcome.error);
        }
        const cleanJson = JSON.stringify(outcome.next);
        lastDocSizeBytes = Buffer.byteLength(cleanJson, 'utf8');
        const cleanData = JSON.parse(cleanJson);
        tx.set(ref, cleanData, { merge: true });
        return outcome.result;
      }),
      timeoutPromise,
    ]);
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

export async function loadMcpQuizzesFromSubcollection(): Promise<QuizItem[]> {
  if (mcpQuizzesCache && Date.now() < mcpQuizzesCache.expiresAt) {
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
  } catch {
    return [];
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
    const [legacySnap, bucketSnap] = await Promise.all([
      getDocs(query(legacyColRef, where('setId', '==', setId))),
      getDocs(query(bucketColRef, where('setId', '==', setId))),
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
  } catch {
    return [];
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

    const foundInBuckets = new Set<string>();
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
            foundInBuckets.add(q.id);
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
      const batch = writeBatch(db);
      for (const setId of affectedSets) {
        const remaining = itemsBySet.get(setId) || [];
        const newBucketIds = new Set<string>();
        for (let i = 0; i < remaining.length; i += QUIZ_BUCKET_SIZE) {
          const bucketIndex = Math.floor(i / QUIZ_BUCKET_SIZE);
          const bucketId = makeQuizBucketId(setId, bucketIndex);
          newBucketIds.add(bucketId);
          batch.set(doc(bucketColRef, bucketId), {
            setId,
            bucketIndex,
            items: remaining.slice(i, i + QUIZ_BUCKET_SIZE),
            updatedAt: nowIso,
          });
        }
        for (const oldId of existingBucketsBySet.get(setId) || []) {
          if (!newBucketIds.has(oldId)) {
            batch.delete(doc(bucketColRef, oldId));
          }
        }
      }
      await batch.commit();
    }

    // Only delete from legacy per-item collection for IDs not already handled in buckets
    const legacyIds = ids.filter((id) => !foundInBuckets.has(id));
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
    console.error('Firestore quiz_buckets delete error:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function migrateLegacyQuizzesToBuckets(
  deleteLegacy = true
): Promise<{ ok: boolean; migratedCount?: number; deletedLegacyCount?: number; error?: string }> {
  try {
    const legacyColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      LEGACY_QUIZZES_SUBCOLLECTION
    );
    const legacySnap = await getDocs(legacyColRef);
    const legacyItems: QuizItem[] = [];
    const legacyDocIds: string[] = [];

    legacySnap.forEach((d) => {
      const q = d.data() as QuizItem;
      if (q && q.id) {
        legacyItems.push(q);
      }
      legacyDocIds.push(d.id);
    });

    if (legacyDocIds.length === 0) {
      return { ok: true, migratedCount: 0, deletedLegacyCount: 0 };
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
    };
  } catch (err) {
    console.error('Firestore quiz migration error:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
