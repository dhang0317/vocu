import { WordSet, WordItem, PracticeLog, QuizItem, UserSettings } from '@/types/vocu';
import { computeQuestionHash } from './masking';

export const TAG_COLORS = [
  { name: '薄荷綠', hex: '#7CE3B3', key: 'mint' },
  { name: '粉紅', hex: '#F472B6', key: 'pink' },
  { name: '橘黃', hex: '#FBBF24', key: 'amber' },
  { name: '天藍', hex: '#60A5FA', key: 'blue' },
  { name: '薰衣草紫', hex: '#A78BFA', key: 'purple' },
] as const;

export const SET_ICONS = [
  { key: 'book', label: '書本' },
  { key: 'graduation-cap', label: '學士帽' },
  { key: 'briefcase', label: '公事包' },
  { key: 'bookmark', label: '書籤' },
  { key: 'plane', label: '飛機' },
  { key: 'credit-card', label: '卡片' },
] as const;

export const INITIAL_USER_SETTINGS: UserSettings = {
  userName: 'Alex Chen',
  userEmail: 'alex.chen@vocu.ai',
  avatarText: 'AC',
  syncEnabled: true,
  lastSyncedAt: new Date(Date.now() - 1000 * 60 * 12).toISOString(),
  dailyGoal: 20,
  weaknessMultiplier: 3,
  cooldownThreshold: 15,
  mcpServerUrl: 'https://mcp.vocu.app/v1/sse?token=vc_live_98a7f6d5c4e3b2a1',
  mcpApiKey: 'vc_live_98a7f6d5c4e3b2a1',
  mcpConnectedAgent: 'Claude Desktop (MCP v1.2 Connected)',
};

export const INITIAL_WORD_SETS: WordSet[] = [];

export const INITIAL_WORDS: WordItem[] = [];

export const INITIAL_PRACTICE_LOGS: PracticeLog[] = [];

export const INITIAL_QUIZ_BANK: QuizItem[] = [];
