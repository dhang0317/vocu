// Zero-dependency Firestore backup script using the REST API.
// Saves vocu_workspaces/default + word_buckets into backups/latest.json.
// Safety guard: refuses to overwrite a non-empty backup with 0 words.
import fs from 'node:fs';
import path from 'node:path';

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'vocu-f0d55';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const OUT_FILE = path.join(process.cwd(), 'backups', 'latest.json');

function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
      out[k] = decodeValue(val);
    }
    return out;
  }
  return null;
}

function decodeDoc(doc) {
  const out = {};
  for (const [k, v] of Object.entries(doc.fields || {})) {
    out[k] = decodeValue(v);
  }
  return out;
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.json();
}

async function main() {
  const mainDoc = decodeDoc(await fetchJson(`${BASE}/vocu_workspaces/default`));

  const buckets = [];
  let pageToken = '';
  do {
    const qs = pageToken ? `?pageSize=100&pageToken=${encodeURIComponent(pageToken)}` : '?pageSize=100';
    const data = await fetchJson(`${BASE}/vocu_workspaces/default/word_buckets${qs}`);
    for (const d of data.documents || []) {
      buckets.push(decodeDoc(d));
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  buckets.sort((a, b) => (a.bucketIndex ?? 0) - (b.bucketIndex ?? 0));
  const words = [];
  for (const b of buckets) {
    if (Array.isArray(b.items)) words.push(...b.items);
  }

  // Safety guard: never overwrite an existing non-empty backup with 0 words
  if (fs.existsSync(OUT_FILE) && words.length === 0) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
      if (Array.isArray(prev.words) && prev.words.length > 0) {
        console.warn(`Refusing to overwrite non-empty backup (${prev.words.length} words) with 0 words.`);
        process.exit(0);
      }
    } catch {
      // ignore corrupt previous file
    }
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const payload = {
    backedUpAt: new Date().toISOString(),
    wordCount: words.length,
    wordSetCount: Array.isArray(mainDoc.wordSets) ? mainDoc.wordSets.length : 0,
    wordSets: mainDoc.wordSets || [],
    words,
    settings: mainDoc.settings || {},
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`Backed up ${payload.wordCount} words across ${payload.wordSetCount} sets to ${OUT_FILE}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
