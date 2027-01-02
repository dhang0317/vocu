import { doc, getDoc, setDoc, deleteDoc, onSnapshot, collection, getDocs, getDocsFromCache, query, where, writeBatch, runTransaction, limit as firestoreLimit } from 'firebase/firestore';
import { db } from './firebase';
import { WordSet, WordItem, PracticeLog, QuizItem, UserSettings } from '@/types/vocu';
import { buildTermSet, validateQuizAgainstTerms } from './quizValidation';
import { getWordSetIds, wordBelongsToSet, withWordMemberships } from './wordMembership';

export interface VocuWorkspaceDoc {
  wordSets: WordSet[];
  words: WordItem[];
  practiceLogs: PracticeLog[];
  quizBank: QuizItem[];
  settings?: UserSettings;
  updatedAt: string;
  deletingWordSetIds?: string[];
  deletingWords?: Array<{ id: string; setId: string; setIds?: string[]; term: string }>;
}

const WORKSPACE_COLLECTION = 'vocu_workspaces';
const DEFAULT_DOC_ID = 'default';
const WORD_BUCKETS_SUBCOLLECTION = 'word_buckets';
const WORD_SET_BUCKETS_SUBCOLLECTION = 'word_set_buckets';
const WORD_SET_BUCKET_SIZE = 300;
const WORD_BUCKET_SIZE = 500;

function extractClozeEntryTerm(entry: unknown): string {
  const raw = typeof entry === 'string'
    ? entry
    : entry && typeof entry === 'object'
      ? String(
          (entry as Record<string, unknown>).term ||
          (entry as Record<string, unknown>).word ||
          (entry as Record<string, unknown>).answer ||
          (entry as Record<string, unknown>).text ||
          (entry as Record<string, unknown>).value ||
          ''
        )
      : '';
  return raw.trim().replace(/^(?:\([A-J]\)\s*|[A-J][.):：]\s*|[A-J]\s+)/, '').trim();
}

function extractClozeEntryWordId(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return '';
  const value = (entry as Record<string, unknown>).wordId;
  return typeof value === 'string' ? value.trim() : '';
}

const STALE_WORKSPACE_SNAPSHOT_ERROR =
  'Workspace changed while preparing the word-bucket transaction. Please retry.';
const STALE_QUIZ_SNAPSHOT_ERROR =
  'Workspace changed while preparing the quiz-bucket transaction. Please retry.';

async function retryStaleSnapshot<T>(
  operation: () => Promise<T>,
  staleErrorMessage: string,
  maxAttempts = 5
): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== staleErrorMessage || attempt === maxAttempts) throw error;
      const backoffMs = 30 * attempt + Math.floor(Math.random() * 40);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
  throw new Error(staleErrorMessage);
}

interface WordBucketDoc {
  bucketIndex: number;
  items: WordItem[];
  updatedAt: string;
}

export async function loadWordsFromBuckets(forceRefresh = false): Promise<WordItem[] | null> {
  try {
    const colRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      WORD_BUCKETS_SUBCOLLECTION
    );
    const parseSnap = (snap: Awaited<ReturnType<typeof getDocs>>) => {
      const buckets: WordBucketDoc[] = [];
      snap.forEach((d) => buckets.push(d.data() as WordBucketDoc));
      buckets.sort((a, b) => (a.bucketIndex ?? 0) - (b.bucketIndex ?? 0));
      const words: WordItem[] = [];
      for (const bucket of buckets) {
        if (Array.isArray(bucket.items)) words.push(...bucket.items);
      }
      return words;
    };

    if (!forceRefresh && typeof window !== 'undefined') {
      try {
        const cachedSnap = await getDocsFromCache(colRef);
        if (!cachedSnap.empty) {
          const cachedWords = parseSnap(cachedSnap);
          if (cachedWords.length > 0) return cachedWords;
        }
      } catch {
        // Cache miss or unavailable; fall through to server fetch
      }
    }

    const snap = await getDocs(colRef);
    // An empty bucket collection is a valid legacy state: older workspaces
    // may still store their words in the main workspace document.
    if (snap.empty) return [];
    return parseSnap(snap);
  } catch (err) {
    console.error('Firestore word_buckets load error:', err);
    return null;
  }
}

interface WordSetBucketDoc {
  setId: string;
  bucketIndex: number;
  items: WordItem[];
  updatedAt: string;
}

export function makeWordSetBucketId(setId: string, bucketIndex: number): string {
  return `${encodeURIComponent(setId || '__unassigned__')}__${bucketIndex}`;
}

/** 依 setId 讀取 word_set_buckets（1～2 次讀取即可取得單一單字集的全部單字；若尚未遷移則回傳 null）。 */
export async function loadWordsBySetIdFromIndex(setId: string): Promise<WordItem[] | null> {
  if (!setId) return [];
  try {
    const colRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      WORD_SET_BUCKETS_SUBCOLLECTION
    );
    const snap = await getDocs(query(colRef, where('setId', '==', setId)));
    if (snap.empty) return null;
    const buckets: WordSetBucketDoc[] = [];
    snap.forEach((d) => buckets.push(d.data() as WordSetBucketDoc));
    buckets.sort((a, b) => (a.bucketIndex ?? 0) - (b.bucketIndex ?? 0));
    const items: WordItem[] = [];
    for (const bucket of buckets) {
      if (Array.isArray(bucket.items)) items.push(...bucket.items);
    }
    return items;
  } catch (err) {
    console.error(`Firestore word_set_buckets load error (${setId}):`, err);
    return null;
  }
}

/** 將既有 word_buckets 一次性索引至 word_set_buckets（不動、不刪原本的 word_buckets）。 */
export async function migrateWordsToSetBuckets(): Promise<{
  ok: boolean;
  setsIndexed: number;
  bucketsWritten: number;
  error?: string;
}> {
  try {
    const words = await loadWordsFromBuckets(true);
    if (words === null) {
      return { ok: false, setsIndexed: 0, bucketsWritten: 0, error: 'Failed to load word_buckets.' };
    }
    const bySet = new Map<string, WordItem[]>();
    for (const w of words) {
      const setIds = getWordSetIds(w);
      for (const sid of setIds) {
        if (!sid) continue;
        const list = bySet.get(sid);
        if (list) list.push(w);
        else bySet.set(sid, [w]);
      }
    }

    const colRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      WORD_SET_BUCKETS_SUBCOLLECTION
    );
    const nowIso = new Date().toISOString();
    let batch = writeBatch(db);
    let opCount = 0;
    let bucketsWritten = 0;

    for (const [setId, list] of bySet.entries()) {
      for (let i = 0; i < list.length; i += WORD_SET_BUCKET_SIZE) {
        const bucketIndex = Math.floor(i / WORD_SET_BUCKET_SIZE);
        const bucketId = makeWordSetBucketId(setId, bucketIndex);
        const docData: WordSetBucketDoc = {
          setId,
          bucketIndex,
          items: list.slice(i, i + WORD_SET_BUCKET_SIZE),
          updatedAt: nowIso,
        };
        batch.set(doc(colRef, bucketId), JSON.parse(JSON.stringify(docData)));
        opCount += 1;
        bucketsWritten += 1;
        if (opCount >= 400) {
          await batch.commit();
          batch = writeBatch(db);
          opCount = 0;
        }
      }
    }
    if (opCount > 0) {
      await batch.commit();
    }
    return { ok: true, setsIndexed: bySet.size, bucketsWritten };
  } catch (err) {
    console.error('migrateWordsToSetBuckets error:', err);
    return {
      ok: false,
      setsIndexed: 0,
      bucketsWritten: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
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
    // Let the caller distinguish a missing workspace (null) from a failed read.
    throw err;
  }
}

export async function loadWorkspaceFromFirestore(forceRefresh = false): Promise<VocuWorkspaceDoc | null> {
  try {
    const ref = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    const [snap, bucketWords] = await Promise.all([getDoc(ref), loadWordsFromBuckets(forceRefresh)]);
    if (!snap.exists()) return null;
    const data = snap.data() as VocuWorkspaceDoc;
    if (bucketWords === null) {
      throw new Error('Unable to load Firestore word buckets; workspace data is incomplete.');
    }
    if (bucketWords.length > 0) {
      return { ...data, words: bucketWords };
    }
    // Preserve legacy main-document words when no bucket documents exist.
    return data;
  } catch (err) {
    console.error('Firestore load error:', err);
    throw err;
  }
}

export function subscribeWorkspaceFromFirestore(
  onUpdate: (data: VocuWorkspaceDoc) => void
): () => void {
  const workspaceRef = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
  const bucketColRef = collection(
    db,
    WORKSPACE_COLLECTION,
    DEFAULT_DOC_ID,
    WORD_BUCKETS_SUBCOLLECTION
  );
  let unsubscribed = false;
  let workspaceData: VocuWorkspaceDoc | null = null;
  let bucketWords: WordItem[] | null = null;
  let bucketSnapshotReady = false;

  const publishLatestWorkspace = () => {
    if (unsubscribed || !workspaceData || !bucketSnapshotReady) return;
    const words =
      bucketWords && bucketWords.length > 0
        ? bucketWords
        : Array.isArray(workspaceData.words)
          ? workspaceData.words
          : [];
    onUpdate({ ...workspaceData, words });
  };

  const unsubscribeWorkspace = onSnapshot(
    workspaceRef,
    (snap) => {
      if (unsubscribed) return;
      workspaceData = snap.exists() ? (snap.data() as VocuWorkspaceDoc) : null;
      publishLatestWorkspace();
    },
    (err) => {
      console.error('Firestore workspace snapshot error:', err);
    }
  );

  const unsubscribeBuckets = onSnapshot(
    bucketColRef,
    (snap) => {
      if (unsubscribed) return;
      const buckets = snap.docs
        .map((bucketDoc) => bucketDoc.data() as WordBucketDoc)
        .sort((a, b) => (a.bucketIndex ?? 0) - (b.bucketIndex ?? 0));
      bucketWords = buckets.flatMap((bucket) => Array.isArray(bucket.items) ? bucket.items : []);
      bucketSnapshotReady = true;
      publishLatestWorkspace();
    },
    (err) => {
      console.error('Firestore word bucket snapshot error:', err);
    }
  );

  return () => {
    unsubscribed = true;
    unsubscribeWorkspace();
    unsubscribeBuckets();
  };
}

function mergeArrayChangesById<T extends { id: string }>(
  baseItems: T[],
  nextItems: T[],
  currentItems: T[]
): T[] {
  const baseById = new Map(baseItems.map((item) => [item.id, item]));
  const nextById = new Map(nextItems.map((item) => [item.id, item]));
  const mergedById = new Map(currentItems.map((item) => [item.id, item]));

  // Apply local deletions only to records that existed in the local baseline.
  for (const id of baseById.keys()) {
    if (!nextById.has(id)) mergedById.delete(id);
  }

  // Apply local additions and edits. Unchanged local records never overwrite
  // a newer remote edit; remote-only additions remain in the merged result.
  for (const [id, nextItem] of nextById) {
    const baseItem = baseById.get(id);
    if (!baseItem) {
      // A matching ID may have been created remotely after the baseline.
      // Preserve that current record instead of treating it as our own addition.
      if (!mergedById.has(id)) mergedById.set(id, nextItem);
    } else if (JSON.stringify(baseItem) !== JSON.stringify(nextItem)) {
      mergedById.set(id, nextItem);
    }
  }

  const baseOrder = baseItems.map((item) => item.id);
  const nextOrder = nextItems.map((item) => item.id);
  const localOrderChanged =
    baseOrder.length !== nextOrder.length ||
    baseOrder.some((id, index) => id !== nextOrder[index]);
  const preferredOrder = localOrderChanged ? nextItems : currentItems;
  const ordered: T[] = [];
  const emitted = new Set<string>();
  for (const item of preferredOrder) {
    const current = mergedById.get(item.id);
    if (current && !emitted.has(item.id)) {
      ordered.push(current);
      emitted.add(item.id);
    }
  }
  // Keep records added remotely since the baseline instead of dropping them.
  for (const item of currentItems) {
    const current = mergedById.get(item.id);
    if (current && !emitted.has(item.id)) {
      ordered.push(current);
      emitted.add(item.id);
    }
  }
  return ordered;
}

function mergeObjectChanges<T extends Record<string, unknown>>(
  baseValue: T | undefined,
  nextValue: T | undefined,
  currentValue: T | undefined
): T | undefined {
  if (!baseValue && !nextValue) return currentValue;
  if (!baseValue) return { ...(currentValue || {} as T), ...(nextValue || {} as T) } as T;
  const merged: Record<string, unknown> = { ...(currentValue || {}) };
  const base = baseValue || ({} as T);
  const next = nextValue || ({} as T);
  const keys = new Set([...Object.keys(base), ...Object.keys(next)]);
  for (const key of keys) {
    const hadBase = Object.prototype.hasOwnProperty.call(base, key);
    const hasNext = Object.prototype.hasOwnProperty.call(next, key);
    if (hadBase && !hasNext) {
      delete merged[key];
    } else if (hasNext && (!hadBase || JSON.stringify(base[key]) !== JSON.stringify(next[key]))) {
      merged[key] = next[key];
    }
  }
  return merged as T;
}

function mergeUserSettingsChanges(
  baseValue: UserSettings | undefined,
  nextValue: UserSettings | undefined,
  currentValue: UserSettings | undefined
): UserSettings | undefined {
  const merged = mergeObjectChanges(
    baseValue as unknown as Record<string, unknown> | undefined,
    nextValue as unknown as Record<string, unknown> | undefined,
    currentValue as unknown as Record<string, unknown> | undefined
  );
  if (!merged) return undefined;
  const questionRatings = mergeObjectChanges(
    baseValue?.questionRatings as unknown as Record<string, unknown> | undefined,
    nextValue?.questionRatings as unknown as Record<string, unknown> | undefined,
    currentValue?.questionRatings as unknown as Record<string, unknown> | undefined
  );
  if (questionRatings) {
    merged.questionRatings = questionRatings as Record<string, number>;
  } else {
    delete merged.questionRatings;
  }
  return merged as unknown as UserSettings;
}

/**
 * When a baseline is supplied, persist only the caller's changes against the
 * latest transaction snapshot. This prevents an old UI snapshot from erasing
 * records added or edited concurrently by MCP or another client.
 * Without a baseline this retains full-replacement semantics for backup import.
 */
export async function saveWorkspaceToFirestore(
  data: VocuWorkspaceDoc,
  baseData?: VocuWorkspaceDoc | null
): Promise<{ ok: boolean; error?: string }> {
  const result = await updateWorkspaceTransaction((current) => {
    if (!baseData || !current) {
      return { next: data, result: undefined };
    }
    const next: VocuWorkspaceDoc = {
      ...current,
      ...data,
      wordSets: mergeArrayChangesById(baseData.wordSets || [], data.wordSets || [], current.wordSets || []),
      words: mergeArrayChangesById(baseData.words || [], data.words || [], current.words || []),
      practiceLogs: mergeArrayChangesById(baseData.practiceLogs || [], data.practiceLogs || [], current.practiceLogs || []),
      quizBank: mergeArrayChangesById(baseData.quizBank || [], data.quizBank || [], current.quizBank || []),
      settings: mergeUserSettingsChanges(baseData.settings, data.settings, current.settings),
      updatedAt: data.updatedAt,
    };
    return { next, result: undefined };
  });
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

export async function updateWorkspaceTransaction<T>(
  updater: (current: VocuWorkspaceDoc | null) => { next: VocuWorkspaceDoc; result: T } | { error: string },
  allowEmptyWords = false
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

    // The Web SDK Transaction.get accepts document references, not queries.
    // Re-read the workspace version and bucket refs after a stale snapshot.
    const txResult = await retryStaleSnapshot(async () => {
    const workspaceBeforeQuery = await getDoc(workspaceRef);
    const expectedUpdatedAt = workspaceBeforeQuery.exists()
      ? (workspaceBeforeQuery.data() as VocuWorkspaceDoc).updatedAt || null
      : null;
    const bucketQuerySnap = await getDocs(bucketColRef);
    const bucketRefs = bucketQuerySnap.docs.map((bucketDoc) => bucketDoc.ref);
    return await runTransaction(db, async (tx) => {
      const [workspaceSnap, ...bucketSnaps] = await Promise.all([
        tx.get(workspaceRef),
        ...bucketRefs.map((bucketRef) => tx.get(bucketRef)),
      ]);
      const actualUpdatedAt = workspaceSnap.exists()
        ? (workspaceSnap.data() as VocuWorkspaceDoc).updatedAt || null
        : null;
      if (actualUpdatedAt !== expectedUpdatedAt) {
        throw new Error(STALE_WORKSPACE_SNAPSHOT_ERROR);
      }

      const existingBuckets = new Map<string, WordBucketDoc>();
      const currentWords: WordItem[] = [];
      for (const bucketDoc of bucketSnaps) {
        if (!bucketDoc.exists()) continue;
        const bucket = bucketDoc.data() as WordBucketDoc;
        existingBuckets.set(bucketDoc.id, bucket);
      }
      const sortedBuckets = Array.from(existingBuckets.values()).sort(
        (a, b) => (a.bucketIndex ?? 0) - (b.bucketIndex ?? 0)
      );
      for (const bucket of sortedBuckets) {
        if (Array.isArray(bucket.items)) currentWords.push(...bucket.items);
      }

      const workspaceData = workspaceSnap.exists()
        ? (workspaceSnap.data() as VocuWorkspaceDoc)
        : null;
      // Older workspaces may still keep words in the main document before
      // bucket migration. Preserve those words when no bucket documents exist.
      const wordsFromStorage = existingBuckets.size === 0
        ? (Array.isArray(workspaceData?.words) ? workspaceData.words : [])
        : currentWords;
      const current = workspaceData
        ? ({ ...workspaceData, words: wordsFromStorage } as VocuWorkspaceDoc)
        : null;
      const outcome = updater(current);
      if ('error' in outcome) throw new Error(outcome.error);

      const nextWords = Array.isArray(outcome.next.words) ? outcome.next.words : [];
      if (!allowEmptyWords && nextWords.length === 0 && (existingBuckets.size > 0 || wordsFromStorage.length > 0)) {
        throw new Error(
          'Refusing to replace existing cloud words with an empty list. Reload the workspace before saving.'
        );
      }

      const previousUpdatedAt = Date.parse(workspaceData?.updatedAt || '');
      const nextUpdatedAt = new Date(
        Math.max(Date.now(), Number.isFinite(previousUpdatedAt) ? previousUpdatedAt + 1 : 0)
      ).toISOString();
      const cleanJson = JSON.stringify({ ...outcome.next, updatedAt: nextUpdatedAt, words: [] });
      lastDocSizeBytes = new TextEncoder().encode(cleanJson).length;
      const cleanData = JSON.parse(cleanJson);
      const nowIso = nextUpdatedAt;
      const nextIds = new Set<string>();
      let writeCount = 1; // workspace document

      for (let i = 0; i < nextWords.length; i += WORD_BUCKET_SIZE) {
        const bucketIndex = Math.floor(i / WORD_BUCKET_SIZE);
        const bucketId = `bucket_${bucketIndex}`;
        const items = nextWords.slice(i, i + WORD_BUCKET_SIZE);
        const itemsJson = JSON.stringify(items);
        nextIds.add(bucketId);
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
      tx.set(workspaceRef, cleanData);
      return outcome.result;
    });
    }, STALE_WORKSPACE_SNAPSHOT_ERROR);

    return { ok: true, result: txResult, docSizeBytes: lastDocSizeBytes };
  } catch (err) {
    console.error('Firestore transaction error:', err);
    const msg = err instanceof Error ? err.message : String(err);
    const sizeInfo = lastDocSizeBytes ? ` (docSizeBytes=${lastDocSizeBytes})` : '';
    return { ok: false, error: `${msg}${sizeInfo}`, docSizeBytes: lastDocSizeBytes };
  }
}

let mcpQuizzesCache: { items: QuizItem[]; expiresAt: number } | null = null;
let mcpQuizzesInflightPromise: Promise<QuizItem[]> | null = null;
const MCP_QUIZZES_CACHE_TTL_MS = 60_000;

export function invalidateMcpQuizzesCache() {
  mcpQuizzesCache = null;
  mcpQuizzesInflightPromise = null;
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
  items: QuizItem[],
  validateAgainstWorkspace = true,
  expectedWorkspaceUpdatedAt?: string | null
): Promise<{ ok: boolean; error?: string }> {
  if (!items || items.length === 0) return { ok: true };
  try {
    const bucketColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      QUIZ_BUCKETS_SUBCOLLECTION
    );
    // Firestore Web SDK transactions cannot read Query objects. Fetch the
    // document references first, then perform all document reads transactionally.
    const workspaceRef = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    await retryStaleSnapshot(async () => {
    const workspaceBeforeQuery =
      expectedWorkspaceUpdatedAt === undefined ? await getDoc(workspaceRef) : null;
    const expectedUpdatedAt =
      expectedWorkspaceUpdatedAt !== undefined
        ? expectedWorkspaceUpdatedAt
        : workspaceBeforeQuery?.exists()
          ? (workspaceBeforeQuery.data() as VocuWorkspaceDoc).updatedAt || null
          : null;
    const targetSetIds = Array.from(
      new Set(items.map((item) => String(item?.setId || '__unassigned__').trim() || '__unassigned__'))
    );
    const bucketRefMap = new Map<string, ReturnType<typeof doc>>();
    if (targetSetIds.length > 0 && targetSetIds.length <= 30) {
      const snap = await getDocs(query(bucketColRef, where('setId', 'in', targetSetIds)));
      snap.docs.forEach((d) => bucketRefMap.set(d.id, d.ref));
    } else {
      const bucketQuerySnap = await getDocs(bucketColRef);
      bucketQuerySnap.docs.forEach((d) => bucketRefMap.set(d.id, d.ref));
    }
    const bucketRefs = Array.from(bucketRefMap.values());
    const wordBucketColRef = collection(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID, WORD_BUCKETS_SUBCOLLECTION);
    const wordBucketQuerySnap = validateAgainstWorkspace ? await getDocs(wordBucketColRef) : null;
    const wordBucketRefs = wordBucketQuerySnap?.docs.map((bucketDoc) => bucketDoc.ref) || [];
    return await runTransaction(db, async (tx) => {
      const [workspaceSnap, ...readSnaps] = await Promise.all([
        tx.get(workspaceRef),
        ...bucketRefs.map((bucketRef) => tx.get(bucketRef)),
        ...wordBucketRefs.map((bucketRef) => tx.get(bucketRef)),
      ]);
      const bucketSnaps = readSnaps.slice(0, bucketRefs.length);
      const wordBucketSnaps = readSnaps.slice(bucketRefs.length);
      const actualUpdatedAt = workspaceSnap.exists()
        ? (workspaceSnap.data() as VocuWorkspaceDoc).updatedAt || null
        : null;
      if (actualUpdatedAt !== expectedUpdatedAt) {
        throw new Error(STALE_QUIZ_SNAPSHOT_ERROR);
      }

      // Always honor deletion tombstones, even for internal writes that skip
      // vocabulary validation (for example, migration or maintenance paths).
      if (workspaceSnap.exists()) {
        const currentWorkspace = workspaceSnap.data() as VocuWorkspaceDoc;
        const deletingSetIds = new Set(currentWorkspace.deletingWordSetIds || []);
        const blockedSetId = items.find((item) => item && deletingSetIds.has(String(item.setId || '').trim()));
        if (blockedSetId) {
          throw new Error(`Quiz write rejected: target word set "${blockedSetId.setId}" is being deleted.`);
        }

        const deletingWords = currentWorkspace.deletingWords || [];
        const normalizeTerm = (value: unknown) => String(value || '').trim().toLowerCase();
        const referencesDeletingWord = (item: QuizItem) => deletingWords.some((word) => {
          if ('wordId' in item && item.wordId === word.id) return true;
          if (item.type === 'word_bank_cloze' &&
              [...(item.options || []), ...(item.answers || [])].some((entry) => extractClozeEntryWordId(entry) === word.id)) {
            return true;
          }
          if (!wordBelongsToSet(word, item.setId)) return false;
          if ('targetTerm' in item && normalizeTerm(item.targetTerm) === normalizeTerm(word.term)) return true;
          if (item.type === 'word_bank_cloze') {
            return [...(item.options || []), ...(item.answers || [])].some(
              (entry) => normalizeTerm(extractClozeEntryTerm(entry)) === normalizeTerm(word.term)
            );
          }
          return false;
        });
        const blockedWordQuiz = items.find((item) => item && referencesDeletingWord(item));
        if (blockedWordQuiz) {
          throw new Error('Quiz write rejected: a referenced vocabulary word is being deleted.');
        }
      }

      // Revalidate against the workspace snapshot read by this transaction.
      // Route-level validation can be stale if a word or set is deleted before
      // this write begins; checking here prevents orphan quizzes from returning.
      if (validateAgainstWorkspace) {
        if (!workspaceSnap.exists()) {
          throw new Error('Quiz write rejected: workspace no longer exists.');
        }
        const currentWorkspace = workspaceSnap.data() as VocuWorkspaceDoc;
        const orderedWordBuckets = wordBucketSnaps
          .filter((snapshot) => snapshot.exists())
          .map((snapshot) => snapshot.data() as WordBucketDoc)
          .sort((a, b) => (a.bucketIndex ?? 0) - (b.bucketIndex ?? 0));
        const wordsFromStorage: WordItem[] = wordBucketRefs.length === 0
          ? (Array.isArray(currentWorkspace.words) ? currentWorkspace.words : [])
          : orderedWordBuckets.flatMap((bucket) => Array.isArray(bucket.items) ? bucket.items : []);
        const termsBySetId = new Map<string, Set<string>>();
        for (const item of items) {
          if (!item || !item.id) continue;
          const targetSetId = String(item.setId || '').trim();
          const targetSet = currentWorkspace.wordSets.find((set) => set.id === targetSetId);
          if (!targetSet) {
            throw new Error(
              `Quiz write rejected: target word set "${targetSetId || '(empty)'}" no longer exists.`
            );
          }
          let terms = termsBySetId.get(targetSetId);
          if (!terms) {
            terms = buildTermSet(wordsFromStorage.filter((word) => wordBelongsToSet(word, targetSetId)));
            termsBySetId.set(targetSetId, terms);
          }
          const validationError = validateQuizAgainstTerms(
            item as unknown as Record<string, unknown>,
            terms
          );
          if (validationError) {
            throw new Error(
              `Quiz write rejected for "${item.id}": ${validationError}`
            );
          }
        }
      }

      const existingBucketsBySet = new Map<string, string[]>();
      const existingBucketData = new Map<string, QuizBucketDoc>();
      const itemsBySet = new Map<string, Map<string, QuizItem>>();
      // A corrupted/legacy state may contain the same quiz ID in more than one set.
      // Track every previous owner so a move cleans up all copies, not just the last one read.
      const idToOldSets = new Map<string, Set<string>>();

      for (const d of bucketSnaps) {
        if (!d.exists()) continue;
        const data = d.data() as QuizBucketDoc;
        existingBucketData.set(d.id, data);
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
              let oldSets = idToOldSets.get(q.id);
              if (!oldSets) {
                oldSets = new Set<string>();
                idToOldSets.set(q.id, oldSets);
              }
              oldSets.add(setId);
            }
          }
        }
      }

      const affectedSets = new Set<string>();
      for (const raw of items) {
        if (!raw || !raw.id) continue;
        const cleanItem = JSON.parse(JSON.stringify(raw)) as QuizItem;
        const targetSetId = cleanItem.setId || '__unassigned__';
        const oldSetIds = idToOldSets.get(cleanItem.id);
        if (oldSetIds) {
          for (const oldSetId of oldSetIds) {
            if (oldSetId === targetSetId) continue;
            itemsBySet.get(oldSetId)?.delete(cleanItem.id);
            affectedSets.add(oldSetId);
          }
        }
        let targetMap = itemsBySet.get(targetSetId);
        if (!targetMap) {
          targetMap = new Map<string, QuizItem>();
          itemsBySet.set(targetSetId, targetMap);
        }
        targetMap.set(cleanItem.id, cleanItem);
        // Include owners introduced earlier in this same batch. If a later
        // item with the same ID targets another set, it must remove the
        // earlier in-batch copy just like a pre-existing stored copy.
        let knownSetIds = idToOldSets.get(cleanItem.id);
        if (!knownSetIds) {
          knownSetIds = new Set<string>();
          idToOldSets.set(cleanItem.id, knownSetIds);
        }
        knownSetIds.add(targetSetId);
        affectedSets.add(targetSetId);
      }

      const ops: Array<
        | { type: 'set'; id: string; data: QuizBucketDoc }
        | { type: 'delete'; id: string }
      > = [];
      const previousUpdatedAt = workspaceSnap.exists()
        ? Date.parse((workspaceSnap.data() as VocuWorkspaceDoc).updatedAt || '')
        : NaN;
      const nowIso = new Date(
        Math.max(Date.now(), Number.isFinite(previousUpdatedAt) ? previousUpdatedAt + 1 : 0)
      ).toISOString();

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
          if (!newBucketIds.has(oldId)) ops.push({ type: 'delete', id: oldId });
        }
      }

      // Avoid rewriting unchanged buckets; this reduces transaction write count.
      const changedOps = ops.filter((op) => {
        if (op.type === 'delete') return true;
        const previous = existingBucketData.get(op.id);
        return !previous || JSON.stringify(previous.items ?? []) !== JSON.stringify(op.data.items);
      });

      const workspaceRevisionWrite = changedOps.length > 0 && workspaceSnap.exists() ? 1 : 0;
      const totalWriteCount = changedOps.length + workspaceRevisionWrite;
      if (totalWriteCount > 450) {
        throw new Error(
          `Quiz update requires ${totalWriteCount} Firestore writes; maximum safe transaction size is 450.`
        );
      }
      for (const op of changedOps) {
        const bucketRef = doc(bucketColRef, op.id);
        if (op.type === 'set') tx.set(bucketRef, op.data);
        else tx.delete(bucketRef);
      }
      // Serialize concurrent quiz writers, including writers that create a
      // bucket absent from the preliminary query snapshot.
      if (workspaceRevisionWrite > 0) {
        tx.update(doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID), {
          updatedAt: nowIso,
        });
      }
    });
    }, STALE_QUIZ_SNAPSHOT_ERROR, expectedWorkspaceUpdatedAt === undefined ? 5 : 1);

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
  if (!forceRefresh && mcpQuizzesInflightPromise) {
    return mcpQuizzesInflightPromise;
  }
  const run = async (): Promise<QuizItem[]> => {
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
      if (!forceRefresh && typeof window !== 'undefined') {
        try {
          const [cachedLegacy, cachedBucket] = await Promise.all([
            getDocsFromCache(legacyColRef),
            getDocsFromCache(bucketColRef),
          ]);
          const cachedMerged = new Map<string, QuizItem>();
          cachedLegacy.forEach((d) => {
            const q = d.data() as QuizItem;
            if (q && q.id) cachedMerged.set(q.id, q);
          });
          cachedBucket.forEach((d) => {
            const data = d.data() as QuizBucketDoc;
            if (Array.isArray(data.items)) {
              for (const q of data.items) {
                if (q && q.id) cachedMerged.set(q.id, q);
              }
            }
          });
          if (cachedMerged.size > 0) {
            const cachedItems = Array.from(cachedMerged.values());
            mcpQuizzesCache = { items: cachedItems, expiresAt: Date.now() + MCP_QUIZZES_CACHE_TTL_MS };
            return cachedItems;
          }
        } catch {
          // Cache miss or unavailable; fall through to server fetch
        }
      }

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
  };

  if (forceRefresh) {
    return run();
  }
  const p = run().finally(() => {
    if (mcpQuizzesInflightPromise === p) {
      mcpQuizzesInflightPromise = null;
    }
  });
  mcpQuizzesInflightPromise = p;
  return p;
}

export async function loadMcpQuizzesBySetId(setId: string): Promise<QuizItem[]> {
  if (mcpQuizzesCache && Date.now() < mcpQuizzesCache.expiresAt) {
    return mcpQuizzesCache.items.filter((q) => q.setId === setId);
  }
  if (mcpQuizzesInflightPromise) {
    const all = await mcpQuizzesInflightPromise;
    return all.filter((q) => q.setId === setId);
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
    const bucketQuery = query(bucketColRef, where('setId', '==', setId));
    const legacyQuery = query(legacyColRef, where('setId', '==', setId));

    if (typeof window !== 'undefined') {
      try {
        const [cachedBucket, cachedLegacy] = await Promise.all([
          getDocsFromCache(bucketQuery),
          getDocsFromCache(legacyQuery),
        ]);
        const cachedMerged = new Map<string, QuizItem>();
        cachedLegacy.forEach((d) => {
          const q = d.data() as QuizItem;
          if (q && q.id) cachedMerged.set(q.id, q);
        });
        cachedBucket.forEach((d) => {
          const data = d.data() as QuizBucketDoc;
          if (Array.isArray(data.items)) {
            for (const q of data.items) {
              if (q && q.id) cachedMerged.set(q.id, q);
            }
          }
        });
        if (cachedMerged.size > 0) {
          return Array.from(cachedMerged.values());
        }
      } catch {
        // Cache miss; fall through to network query
      }
    }

    // Read both storage formats completely. A timeout must not be treated as
    // an empty legacy collection, otherwise older quizzes silently disappear.
    const [bucketSnap, legacySnap] = await Promise.all([
      getDocs(bucketQuery),
      getDocs(legacyQuery),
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
    const idSet = new Set(ids.filter(Boolean));
    if (idSet.size === 0) return { ok: true };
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
    const workspaceRef = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);

    // Process one bucket per transaction so every bucket update is atomic.
    // Re-scan between rounds so retries and concurrent additions are handled
    // without requiring a single oversized transaction.
    let completed = false;
    for (let round = 0; round < 20; round++) {
      const bucketSnap = await getDocs(bucketColRef);
      let foundInBuckets = false;
      for (const bucketDoc of bucketSnap.docs) {
        await runTransaction(db, async (tx) => {
          const [currentSnap, workspaceSnap] = await Promise.all([
            tx.get(bucketDoc.ref),
            tx.get(workspaceRef),
          ]);
          if (!currentSnap.exists()) return;
          const data = currentSnap.data() as QuizBucketDoc;
          if (!Array.isArray(data.items)) return;
          const remaining = data.items.filter((q) => !q?.id || !idSet.has(q.id));
          if (remaining.length === data.items.length) return;
          foundInBuckets = true;
          if (remaining.length === 0) {
            tx.delete(bucketDoc.ref);
          } else {
            tx.set(bucketDoc.ref, {
              ...data,
              items: remaining,
              updatedAt: new Date().toISOString(),
            });
          }
          // Quiz writers also update the workspace revision in their transaction.
          // Updating it here makes deletes conflict with concurrent quiz writes,
          // including writes that try to recreate the same quiz ID.
          if (workspaceSnap.exists()) {
            const previousUpdatedAt = Date.parse(
              (workspaceSnap.data() as VocuWorkspaceDoc).updatedAt || ''
            );
            const nowIso = new Date(
              Math.max(Date.now(), Number.isFinite(previousUpdatedAt) ? previousUpdatedAt + 1 : 0)
            ).toISOString();
            tx.update(workspaceRef, { updatedAt: nowIso });
          }
        });
      }

      // Legacy records can use a Firestore document ID different from the
      // embedded quiz ID. Delete matches in bounded batches.
      const legacySnap = await getDocs(legacyColRef);
      const legacyRefs = legacySnap.docs
        .filter((legacyDoc) => {
          const data = legacyDoc.data() as Partial<QuizItem> | null;
          return idSet.has(legacyDoc.id) || Boolean(data?.id && idSet.has(data.id));
        })
        .map((legacyDoc) => legacyDoc.ref);

      for (let i = 0; i < legacyRefs.length; i += 100) {
        const legacyChunk = legacyRefs.slice(i, i + 100);
        await retryStaleSnapshot(async () => {
          // Capture a revision before listing buckets. If any quiz writer
          // changes the workspace while this query is in flight, retry with
          // a fresh bucket list instead of missing a newly-created bucket.
          const workspaceBeforeQuery = await getDoc(workspaceRef);
          const expectedUpdatedAt = workspaceBeforeQuery.exists()
            ? (workspaceBeforeQuery.data() as VocuWorkspaceDoc).updatedAt || null
            : null;
          const currentBuckets = await getDocs(bucketColRef);
          return runTransaction(db, async (tx) => {
            const transactionDocs = await Promise.all([
              tx.get(workspaceRef),
              ...legacyChunk.map((ref) => tx.get(ref)),
              ...currentBuckets.docs.map((bucketDoc) => tx.get(bucketDoc.ref)),
            ]);
            const currentWorkspace = transactionDocs[0];
            const legacyDocs = transactionDocs.slice(1, 1 + legacyChunk.length);
            const bucketDocs = transactionDocs.slice(1 + legacyChunk.length);
            const actualUpdatedAt = currentWorkspace.exists()
              ? (currentWorkspace.data() as VocuWorkspaceDoc).updatedAt || null
              : null;
            if (actualUpdatedAt !== expectedUpdatedAt) {
              throw new Error(STALE_QUIZ_SNAPSHOT_ERROR);
            }

            const idsToDelete = new Set<string>();
            legacyDocs.forEach((legacyDoc, index) => {
              if (!legacyDoc.exists()) return;
              const data = legacyDoc.data() as Partial<QuizItem>;
              if (data.id && idSet.has(data.id)) idsToDelete.add(data.id);
              if (idSet.has(legacyChunk[index].id)) idsToDelete.add(legacyChunk[index].id);
            });

            const bucketUpdates: Array<{ ref: (typeof currentBuckets.docs)[number]['ref']; data: QuizBucketDoc }> = [];
            let changedBucketCount = 0;
            bucketDocs.forEach((bucketDoc, index) => {
              if (!bucketDoc.exists()) return;
              const data = bucketDoc.data() as QuizBucketDoc;
              if (!Array.isArray(data.items)) return;
              const remaining = data.items.filter((quiz) => !quiz?.id || !idsToDelete.has(quiz.id));
              if (remaining.length === data.items.length) return;
              changedBucketCount += 1;
              bucketUpdates.push({
                ref: currentBuckets.docs[index].ref,
                data: { ...data, items: remaining, updatedAt: new Date().toISOString() },
              });
            });

            const legacyIndexesToDelete = legacyDocs
              .map((legacyDoc, index) => {
                if (!legacyDoc.exists()) return -1;
                const data = legacyDoc.data() as Partial<QuizItem>;
                return idSet.has(legacyChunk[index].id) || Boolean(data.id && idSet.has(data.id))
                  ? index
                  : -1;
              })
              .filter((index) => index >= 0);
            const legacyDeleteCount = legacyIndexesToDelete.length;
            const totalWrites = legacyDeleteCount + changedBucketCount + (currentWorkspace.exists() ? 1 : 0);
            if (totalWrites > 450) {
              throw new Error(
                `Quiz deletion requires ${totalWrites} Firestore writes; maximum safe transaction size is 450.`
              );
            }

            legacyIndexesToDelete.forEach((index) => {
              tx.delete(legacyChunk[index]);
            });
            bucketUpdates.forEach(({ ref, data }) => {
              if (data.items.length === 0) tx.delete(ref);
              else tx.set(ref, data);
            });
            if (totalWrites > 0 && currentWorkspace.exists()) {
              const previousUpdatedAt = Date.parse(
                (currentWorkspace.data() as VocuWorkspaceDoc).updatedAt || ''
              );
              const nowIso = new Date(
                Math.max(Date.now(), Number.isFinite(previousUpdatedAt) ? previousUpdatedAt + 1 : 0)
              ).toISOString();
              tx.update(workspaceRef, { updatedAt: nowIso });
            }
          });
        }, STALE_QUIZ_SNAPSHOT_ERROR);
      }

      if (!foundInBuckets && legacyRefs.length === 0) {
        completed = true;
        break;
      }
    }

    if (!completed) {
      throw new Error(
        'Repeatedly found matching quiz records during deletion; stopped after 20 rounds. Retry the deletion.'
      );
    }
    invalidateMcpQuizzesCache();
    return { ok: true };
  } catch (err) {
    // Earlier chunks may already be committed. Re-running is safe because
    // each pass re-reads current documents and only removes the requested IDs.
    invalidateMcpQuizzesCache();
    console.error('Firestore quiz_buckets delete error:', err);
    return {
      ok: false,
      error: `題庫分批刪除未完成；已完成的批次不會回復，請安全重試。 ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function deleteQuizzesBySetId(
  setId: string
): Promise<{ ok: boolean; deletedCount?: number; error?: string }> {
  if (!setId) return { ok: true, deletedCount: 0 };
  let deletedCount = 0;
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
    const workspaceRef = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);

    // Mark deletion before cleaning subcollections. Quiz writers check this marker transactionally.
    const markResult = await updateWorkspaceTransaction((current) => {
      if (!current) return { error: '找不到工作區資料。' };
      if (!current.wordSets.some((set) => set.id === setId)) return { next: current, result: undefined };
      const deletingWordSetIds = Array.from(new Set([...(current.deletingWordSetIds || []), setId]));
      return { next: { ...current, deletingWordSetIds, updatedAt: new Date().toISOString() }, result: undefined };
    });
    if (!markResult.ok) throw new Error(markResult.error || '無法標記單字集刪除狀態。');

    // Keep the marker until quiz cleanup and workspace removal both complete.
    for (let round = 0; round < 20; round++) {
      const removedThisRound = await retryStaleSnapshot(async () => {
        // Bind both query results to one workspace revision. If a migration
        // or quiz writer commits while these queries run, retry the queries.
        const workspaceBeforeQuery = await getDoc(workspaceRef);
        const expectedUpdatedAt = workspaceBeforeQuery.exists()
          ? (workspaceBeforeQuery.data() as VocuWorkspaceDoc).updatedAt || null
          : null;
        const [bucketSnap, legacySnap] = await Promise.all([
          getDocs(query(bucketColRef, where('setId', '==', setId))),
          getDocs(query(legacyColRef, where('setId', '==', setId))),
        ]);

        const refs = [
          ...bucketSnap.docs.map((snapshot) => ({ kind: 'bucket' as const, ref: snapshot.ref })),
          ...legacySnap.docs.map((snapshot) => ({ kind: 'legacy' as const, ref: snapshot.ref })),
        ].slice(0, 400);

        return runTransaction(db, async (tx) => {
          const transactionDocs = await Promise.all([
            tx.get(workspaceRef),
            ...refs.map((entry) => tx.get(entry.ref)),
          ]);
          const workspaceSnap = transactionDocs[0];
          const actualUpdatedAt = workspaceSnap.exists()
            ? (workspaceSnap.data() as VocuWorkspaceDoc).updatedAt || null
            : null;
          if (actualUpdatedAt !== expectedUpdatedAt) {
            throw new Error(STALE_QUIZ_SNAPSHOT_ERROR);
          }

          let removed = 0;
          refs.forEach((entry, index) => {
            const snapshot = transactionDocs[index + 1];
            if (!snapshot.exists()) return;
            if (entry.kind === 'bucket') {
              const data = snapshot.data() as Partial<QuizBucketDoc>;
              if (data.setId !== setId) return;
            } else {
              const data = snapshot.data() as Partial<QuizItem>;
              if (data.setId !== setId) return;
            }
            tx.delete(entry.ref);
            removed += 1;
          });

          // Also advance the revision when the query is empty. This acts as
          // a finalization barrier: migrations based on an older revision
          // cannot commit a stale legacy snapshot after deletion completes.
          if (workspaceSnap.exists()) {
            const previousUpdatedAt = Date.parse(
              (workspaceSnap.data() as VocuWorkspaceDoc).updatedAt || ''
            );
            const nowIso = new Date(
              Math.max(Date.now(), Number.isFinite(previousUpdatedAt) ? previousUpdatedAt + 1 : 0)
            ).toISOString();
            tx.update(workspaceRef, { updatedAt: nowIso });
          }
          return removed;
        });
      }, STALE_QUIZ_SNAPSHOT_ERROR);

      deletedCount += removedThisRound;
      if (removedThisRound === 0) {
        // Remove the set and its words atomically after all quiz records are gone.
        const finalizeResult = await updateWorkspaceTransaction((current) => {
          if (!current) return { error: '找不到工作區資料，無法完成單字集刪除。' };
          const remainingSets = current.wordSets
            .filter((set) => set.id !== setId)
            .map((set) => {
              if (set.parentId !== setId) return set;
              const { parentId: _removedParentId, ...orphanedChild } = set;
              void _removedParentId;
              return orphanedChild;
            });
          return {
            next: {
              ...current,
              wordSets: remainingSets,
              words: current.words.flatMap((word) => {
                if (!wordBelongsToSet(word, setId)) return [word];
                const memberships = getWordSetIds(word).filter((membershipId) => membershipId !== setId);
                return memberships.length > 0 ? [withWordMemberships(word, memberships)] : [];
              }),
              quizBank: current.quizBank.filter((quiz) => quiz.setId !== setId),
              deletingWordSetIds: (current.deletingWordSetIds || []).filter((id) => id !== setId),
              updatedAt: new Date().toISOString(),
            },
            result: undefined,
          };
        }, true);
        if (!finalizeResult.ok) {
          throw new Error('題庫已清理，但工作區最終刪除未完成，請重試。 ' + (finalizeResult.error || ''));
        }
        invalidateMcpQuizzesCache();
        return { ok: true, deletedCount };
      }
    }

    throw new Error(
      'Repeatedly found new quiz documents during deletion; stopped after 20 rounds to avoid an endless loop. Retry the deletion.'
    );
  } catch (err) {
    invalidateMcpQuizzesCache();
    console.error('Firestore deleteQuizzesBySetId error:', err);
    return {
      ok: false,
      deletedCount,
      error: '單字集題庫分批刪除未完成；已完成的批次不會回復，請安全重試。 ' +
        (err instanceof Error ? err.message : String(err)),
    };
  }
}
export interface DeleteWordsRequest {
  wordIds?: string[];
  terms?: string[];
  setId?: string;
}

export interface DeleteWordsResult {
  deletedWords: Array<{ id: string; setId: string; setIds?: string[]; term: string }>;
  deletedQuizzesCount: number;
}

/**
 * Atomically tombstone and remove vocabulary entries before cleaning quiz
 * storage. Quiz writers inspect the tombstone in their own workspace
 * transaction, so no new quiz can reference a word during cleanup.
 */
export async function deleteWordsWithQuizCleanup(
  request: DeleteWordsRequest
): Promise<{ ok: boolean; result?: DeleteWordsResult; error?: string }> {
  const requestedIds = new Set((request.wordIds || []).map((value) => String(value || '').trim()).filter(Boolean));
  const requestedTerms = new Set((request.terms || []).map((value) => String(value || '').trim().toLowerCase()).filter(Boolean));
  const rawSetId = String(request.setId || '').trim();
  if (requestedIds.size === 0 && requestedTerms.size === 0) {
    return { ok: false, error: '請至少提供 wordIds 或 terms。' };
  }

  try {
    const begin = await updateWorkspaceTransaction((current) => {
      if (!current) return { error: '找不到工作區資料。' };
      let scopedSetId: string | null = null;
      if (rawSetId) {
        const matchedSet = current.wordSets.find((set) =>
          set.id === rawSetId || set.title.trim().toLowerCase() === rawSetId.toLowerCase()
        );
        if (!matchedSet) return { error: `找不到單字集：${rawSetId}` };
        scopedSetId = matchedSet.id;
      }
      const matchedWords = current.words.filter((word) =>
        (requestedIds.has(word.id) || requestedTerms.has(word.term.trim().toLowerCase())) &&
        (!scopedSetId || wordBelongsToSet(word, scopedSetId))
      );
      const detachedWords = scopedSetId
        ? matchedWords
            .filter((word) => getWordSetIds(word).length > 1)
            .map((word) => ({ id: word.id, setId: scopedSetId!, term: word.term.trim() }))
        : [];
      const detachedIds = new Set(detachedWords.map((word) => word.id));
      const fullDeleteWords = matchedWords.filter((word) => !detachedIds.has(word.id));
      const matchedExistingTombstones = (current.deletingWords || []).filter((word) =>
        (requestedIds.has(word.id) || requestedTerms.has(word.term.trim().toLowerCase())) &&
        (!scopedSetId || (Array.isArray(word.setIds) ? word.setIds : [word.setId]).includes(scopedSetId))
      );
      const deletingById = new Map<string, { id: string; setId: string; setIds?: string[]; term: string }>();
      fullDeleteWords.forEach((word) => {
        const memberships = getWordSetIds(word);
        deletingById.set(word.id, {
          id: word.id,
          setId: memberships[0] || scopedSetId || word.setId,
          setIds: memberships,
          term: word.term.trim(),
        });
      });
      matchedExistingTombstones.forEach((word) => deletingById.set(word.id, word));
      const deletingWords = Array.from(deletingById.values());
      const deletedWords: Array<{ id: string; setId: string; setIds?: string[]; term: string }> = [
        ...deletingWords,
        ...detachedWords,
      ];
      if (deletedWords.length === 0) {
        return {
          next: current,
          result: {
            deletedWords: [],
            fullDeleteIds: [] as string[],
            scopedWordKeys: [] as string[],
            mainRemoved: [] as QuizItem[],
            mainRetained: current.quizBank,
          },
        };
      }
      const tombstones = new Map(
        (current.deletingWords || []).map((word) => [word.id, word])
      );
      deletingWords.forEach((word) => tombstones.set(word.id, word));
      const fullDeleteIds = new Set(deletingWords.map((word) => word.id));
      const scopedWordKeys = new Set(detachedWords.map((word) => `${word.setId}::${word.id}`));
      const terms = new Set(deletedWords.flatMap((word) =>
        (Array.isArray(word.setIds) && word.setIds.length > 0 ? word.setIds : [word.setId])
          .map((membershipId) => `${membershipId}::${word.term.trim().toLowerCase()}`)
      ));
      const references = (quiz: QuizItem) => {
        if ('wordId' in quiz && fullDeleteIds.has(quiz.wordId)) return true;
        if ('wordId' in quiz && scopedWordKeys.has(`${quiz.setId}::${quiz.wordId}`)) return true;
        const termKey = (value: unknown) => `${quiz.setId}::${String(value || '').trim().toLowerCase()}`;
        if ('targetTerm' in quiz && terms.has(termKey(quiz.targetTerm))) return true;
        if (quiz.type === 'word_bank_cloze') {
          return [...(quiz.options || []), ...(quiz.answers || [])].some((entry) => {
            const entryId = extractClozeEntryWordId(entry);
            return (entryId && fullDeleteIds.has(entryId)) ||
              (entryId && scopedWordKeys.has(`${quiz.setId}::${entryId}`)) ||
              terms.has(termKey(extractClozeEntryTerm(entry)));
          });
        }
        return false;
      };
      const mainRemoved = current.quizBank.filter(references);
      const mainRetained = current.quizBank.filter((quiz) => !references(quiz));
      return {
        next: {
          ...current,
          words: current.words.flatMap((word) => {
            if (fullDeleteIds.has(word.id)) return [];
            if (detachedIds.has(word.id) && scopedSetId) {
              const memberships = getWordSetIds(word).filter((membershipId) => membershipId !== scopedSetId);
              return memberships.length > 0 ? [withWordMemberships(word, memberships)] : [];
            }
            return [word];
          }),
          quizBank: mainRetained,
          deletingWords: Array.from(tombstones.values()),
          updatedAt: new Date().toISOString(),
        },
        result: {
          deletedWords,
          fullDeleteIds: Array.from(fullDeleteIds),
          scopedWordKeys: Array.from(scopedWordKeys),
          mainRemoved,
          mainRetained,
        },
      };
    }, true);

    if (!begin.ok || !begin.result) throw new Error(begin.error || '無法建立單字刪除標記。');
    const deletedWords = begin.result.deletedWords;
    if (deletedWords.length === 0) {
      return { ok: true, result: { deletedWords: [], deletedQuizzesCount: 0 } };
    }

    const ids = new Set(begin.result.fullDeleteIds);
    const scopedWordKeys = new Set(begin.result.scopedWordKeys);
    const terms = new Set(deletedWords.flatMap((word) =>
      (Array.isArray(word.setIds) && word.setIds.length > 0 ? word.setIds : [word.setId])
        .map((membershipId) => `${membershipId}::${word.term.trim().toLowerCase()}`)
    ));
    const references = (quiz: QuizItem) => {
      if ('wordId' in quiz && ids.has(quiz.wordId)) return true;
      if ('wordId' in quiz && scopedWordKeys.has(`${quiz.setId}::${quiz.wordId}`)) return true;
      const termKey = (value: unknown) => `${quiz.setId}::${String(value || '').trim().toLowerCase()}`;
      if ('targetTerm' in quiz && terms.has(termKey(quiz.targetTerm))) return true;
      if (quiz.type === 'word_bank_cloze') {
        return [...(quiz.options || []), ...(quiz.answers || [])].some((entry) => {
          const entryId = extractClozeEntryWordId(entry);
          return (entryId && ids.has(entryId)) ||
            (entryId && scopedWordKeys.has(`${quiz.setId}::${entryId}`)) ||
            terms.has(termKey(extractClozeEntryTerm(entry)));
        });
      }
      return false;
    };

    // The tombstone now blocks concurrent writers, so this snapshot is safe
    // to use for selecting IDs; no matching quiz can be added after the read.
    const persistedQuizzes = await loadMcpQuizzesFromSubcollection(true);
    const removedSubQuizzes = persistedQuizzes.filter(references);
    const deleteRes = await deleteMcpQuizzesFromSubcollection(removedSubQuizzes.map((quiz) => quiz.id));
    if (!deleteRes.ok) throw new Error(deleteRes.error || '子集合題庫清理失敗。');

    const retainedHashes = new Set([
      ...begin.result.mainRetained.map((quiz) => quiz.questionHash),
      ...persistedQuizzes.filter((quiz) => !references(quiz)).map((quiz) => quiz.questionHash),
    ].filter(Boolean));
    const hashesToRemove = new Set([
      ...begin.result.mainRemoved.map((quiz) => quiz.questionHash),
      ...removedSubQuizzes.map((quiz) => quiz.questionHash),
    ].filter((hash) => Boolean(hash) && !retainedHashes.has(hash)));

    const finish = await updateWorkspaceTransaction((current) => {
      if (!current) return { error: '找不到工作區資料。' };
      const remainingTombstones = (current.deletingWords || []).filter(
        (word) => !ids.has(word.id)
      );
      let settings = current.settings;
      if (settings?.questionRatings && hashesToRemove.size > 0) {
        const questionRatings = Object.fromEntries(
          Object.entries(settings.questionRatings).filter(([hash]) => !hashesToRemove.has(hash))
        );
        settings = { ...settings, questionRatings };
      }
      return {
        next: {
          ...current,
          ...(settings ? { settings } : {}),
          deletingWords: remainingTombstones,
          updatedAt: new Date().toISOString(),
        },
        result: undefined,
      };
    }, true);
    if (!finish.ok) throw new Error(finish.error || '清除單字刪除標記失敗。');

    invalidateMcpQuizzesCache();
    return {
      ok: true,
      result: {
        deletedWords,
        deletedQuizzesCount: new Set([...begin.result.mainRemoved, ...removedSubQuizzes].map((quiz) => quiz.id)).size,
      },
    };
  } catch (err) {
    // Keep tombstones on failure. A later retry can safely finish cleanup.
    invalidateMcpQuizzesCache();
    console.error('Firestore word deletion cleanup error:', err);
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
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
    const workspaceRef = doc(db, WORKSPACE_COLLECTION, DEFAULT_DOC_ID);
    // Bind the legacy query snapshot to the workspace revision captured before
    // reading it. If a concurrent delete/update changes the revision, the save
    // transaction must reject this stale snapshot instead of resurrecting it.
    const workspaceBeforeLegacyRead = await getDoc(workspaceRef);
    const expectedWorkspaceUpdatedAt = workspaceBeforeLegacyRead.exists()
      ? (workspaceBeforeLegacyRead.data() as VocuWorkspaceDoc).updatedAt || null
      : null;
    const legacySnap = await getDocs(query(legacyColRef, firestoreLimit(safeLimit)));
    const bucketColRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      QUIZ_BUCKETS_SUBCOLLECTION
    );
    const initialBucketSnap = await getDocs(bucketColRef);
    const existingBucketQuizIds = new Set<string>();
    initialBucketSnap.forEach((bucketDoc) => {
      const bucket = bucketDoc.data() as Partial<QuizBucketDoc>;
      if (!Array.isArray(bucket.items)) return;
      for (const quiz of bucket.items) {
        if (quiz && quiz.id) existingBucketQuizIds.add(quiz.id);
      }
    });

    const legacyItems: QuizItem[] = [];
    const legacyDocsToClean: Array<{
      id: string;
      quizId: string;
      data: Partial<QuizItem>;
    }> = [];
    const sourceDocByQuizId = new Map<string, string>();

    legacySnap.forEach((d) => {
      const raw = d.data() as Partial<QuizItem> | null;
      // Older documents may rely on the Firestore document ID instead of
      // storing an embedded "id". Preserve those quizzes during migration.
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id : d.id;
      const previousDocId = sourceDocByQuizId.get(id);
      if (previousDocId && previousDocId !== d.id) {
        throw new Error(
          `Cannot migrate duplicate quiz ID "${id}" found in legacy documents "${previousDocId}" and "${d.id}". No legacy documents were deleted.`
        );
      }
      sourceDocByQuizId.set(id, d.id);
      legacyItems.push({ ...raw, id } as QuizItem);
      legacyDocsToClean.push({
        id: d.id,
        quizId: id,
        data: raw,
      });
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

    // Bucket records are authoritative when the same quiz ID exists in both
    // storage formats. Never let an older legacy copy overwrite a bucket item.
    const itemsToWrite = legacyItems.filter((item) => !existingBucketQuizIds.has(item.id));
    if (itemsToWrite.length > 0) {
      const saveRes = await saveMcpQuizzesToSubcollection(
        itemsToWrite,
        false,
        expectedWorkspaceUpdatedAt
      );
      if (!saveRes.ok) {
        return { ok: false, error: saveRes.error || '寫入 quiz_buckets 失敗' };
      }
    }

    let deletedLegacyCount = 0;
    let skippedChangedLegacyCount = 0;
    if (deleteLegacy) {
      // Re-read bucket locations after the write. Cleanup is allowed only
      // while the migrated quiz still exists in a bucket transactionally.
      const currentBucketSnap = await getDocs(bucketColRef);
      const bucketRefByQuizId = new Map<string, (typeof currentBucketSnap.docs)[number]>();
      const duplicateBucketQuizIds = new Set<string>();
      currentBucketSnap.forEach((bucketDoc) => {
        const bucket = bucketDoc.data() as Partial<QuizBucketDoc>;
        if (!Array.isArray(bucket.items)) return;
        for (const quiz of bucket.items) {
          if (!quiz || !quiz.id) continue;
          if (bucketRefByQuizId.has(quiz.id)) duplicateBucketQuizIds.add(quiz.id);
          else bucketRefByQuizId.set(quiz.id, bucketDoc);
        }
      });

      // A legacy document may have been edited, removed, or recreated after
      // the query. Also keep it if its bucket copy is missing or ambiguous.
      for (const legacyDoc of legacyDocsToClean) {
        const legacyRef = doc(legacyColRef, legacyDoc.id);
        const bucketDoc = bucketRefByQuizId.get(legacyDoc.quizId);
        if (!bucketDoc || duplicateBucketQuizIds.has(legacyDoc.quizId)) {
          const currentLegacySnap = await getDoc(legacyRef);
          if (currentLegacySnap.exists()) skippedChangedLegacyCount += 1;
          continue;
        }
        const deleted = await runTransaction(db, async (tx) => {
          const [currentLegacySnap, currentBucketSnap, workspaceSnap] = await Promise.all([
            tx.get(legacyRef),
            tx.get(bucketDoc.ref),
            tx.get(workspaceRef),
          ]);
          if (!currentLegacySnap.exists() || !currentBucketSnap.exists()) return false;
          if (JSON.stringify(currentLegacySnap.data()) !== JSON.stringify(legacyDoc.data)) {
            return false;
          }
          const currentBucket = currentBucketSnap.data() as Partial<QuizBucketDoc>;
          if (!Array.isArray(currentBucket.items) ||
              !currentBucket.items.some((quiz) => quiz?.id === legacyDoc.quizId)) {
            return false;
          }

          tx.delete(legacyRef);
          if (workspaceSnap.exists()) {
            const previousUpdatedAt = Date.parse(
              (workspaceSnap.data() as VocuWorkspaceDoc).updatedAt || ''
            );
            const nowIso = new Date(
              Math.max(Date.now(), Number.isFinite(previousUpdatedAt) ? previousUpdatedAt + 1 : 0)
            ).toISOString();
            tx.update(workspaceRef, { updatedAt: nowIso });
          }
          return true;
        });
        if (deleted) deletedLegacyCount += 1;
        else {
          const currentLegacySnap = await getDoc(legacyRef);
          if (currentLegacySnap.exists()) skippedChangedLegacyCount += 1;
        }
      }
    }

    invalidateMcpQuizzesCache();
    return {
      ok: true,
      migratedCount: legacyItems.length,
      deletedLegacyCount,
      hasMore: legacySnap.size === safeLimit || skippedChangedLegacyCount > 0,
    };
  } catch (err) {
    // A bucket write may have succeeded before legacy cleanup failed.
    // Clear cached reads so the next request reflects the actual Firestore state.
    invalidateMcpQuizzesCache();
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
    const issuesRef = collection(
      db,
      WORKSPACE_COLLECTION,
      DEFAULT_DOC_ID,
      REPORTED_ISSUES_SUBCOLLECTION
    );
    // Auto-generated Firestore IDs are safe path segments and ensure repeated
    // reports for the same question do not overwrite one another.
    const ref = doc(issuesRef);
    const id = ref.id;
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

