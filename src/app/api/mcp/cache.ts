import { VocuWorkspaceDoc } from '@/lib/firestoreSync';

const DEFAULT_TTL_MS = 20_000;

let cachedWorkspace: VocuWorkspaceDoc | null = null;
let cachedWorkspaceAt = 0;

export function getCachedWorkspace(): VocuWorkspaceDoc | null {
  if (!cachedWorkspace) return null;
  if (Date.now() - cachedWorkspaceAt > DEFAULT_TTL_MS) {
    cachedWorkspace = null;
    cachedWorkspaceAt = 0;
    return null;
  }
  return cachedWorkspace;
}

export function setCachedWorkspace(doc: VocuWorkspaceDoc): void {
  cachedWorkspace = doc;
  cachedWorkspaceAt = Date.now();
}

export function invalidateMcpCache(): void {
  cachedWorkspace = null;
  cachedWorkspaceAt = 0;
}
