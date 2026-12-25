import http from 'http';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import dotenv from 'dotenv';
import {
  type AiProviderId,
  callUnifiedAi,
  exportEncryptedAiVaultBlob,
  fetchTokenrexModels,
  getPublicAiProviderConfig,
  hydrateAiProviderFromEncryptedBlob,
  isAnyAiProviderReady,
  saveAiProviderConfig,
  testAiProviderConnection,
  Type,
  type UnifiedAiImagePart,
} from './server/aiGateway.ts';
import {
  DAILY_SUBJECTS,
  type DailyTestSet,
  type DailyTestSubject,
  addOrGenerateSingleDailyQuestion,
  clearDailyTestOrSubject,
  deleteDailyQuestion,
  deleteDailyTestResult,
  editDailyQuestion,
  getDailyGenerationStatus,
  hydrateDailyTestsFromCloud,
  readDailyResults,
  readDailyTestsStore,
  recordDailyTestResult,
  startDailyAiScheduler,
  triggerDailyGeneration,
} from './server/dailyAiTestService.ts';
import {
  deleteFreeTestQuestion,
  deleteFreeTestQuestionsBatch,
  deleteFreeTestResult,
  deleteFreeTestSet,
  hydrateFreeTestsFromCloud,
  isValidFreeTestCategory,
  readDeletedFreeTestIds,
  readFreeTestResults,
  readFreeTestSets,
  applyFreeCategoryRules,
  recordFreeTestResult,
  resequenceFreeTestSets,
  saveFreeTestSet,
  sortFreeResultsForRanking,
  updateFreeTestMetadata,
  upsertFreeTestQuestion,
} from './server/freeTestService.ts';
import {
  addAutoMockPassage,
  addAutoMockQuestion,
  analyzeDemoPaperMasterTemplate,
  analyzePartialPaperForResume,
  analyzePdfPatternWithAi,
  approveDraftAutoMockTest,
  archiveDeletedSetOnDisk,
  deleteAutoMockPassage,
  deleteAutoMockPatternAndTests,
  deleteAutoMockQuestions,
  deleteAutoMockResult,
  deleteAutoMockTest,
  editAutoMockQuestion,
  generateTestFromCategorySeed,
  getAutoMockStatus,
  hydrateAutoMockFromCloud,
  markAutoMockTestPublished,
  purgeQuestionsAndTestsFromAutoMock,
  readAutoMockPatterns,
  readAutoMockResults,
  readAutoMockTests,
  readDeletedAutoMockTestsArchive,
  recordAutoMockResult,
  regenerateAutoMockPaper,
  registerUploadedPdfCompletePaper,
  restoreAutoMockTestOnDisk,
  resumeFromPartialSetOrDraft,
  resumePausedAutoMockTest,
  reviseQuestionsWithAi,
  runFinalPaperVerificationStage,
  syncPaperValidationOnMutation,
  triggerAutoMockSequentialGeneration,
  updateAutoMockPaperStatus,
  updateAutoMockPassage,
  updateAutoMockPattern,
  updateAutoMockTestMetadata,
  validateGeneratedPaperQuality,
} from './server/autoMockTestService.ts';
import {
  ensureQuestionsAssamese,
  fixAssameseScript,
  translateBatchSmart,
} from './server/assameseTranslator.ts';
import {
  filterGenuineMcqQuestions,
  isPaperMetadataLine,
  isPaperMetadataOrNonQuestion,
  stripLeadingPaperMetadataFromStem,
} from './server/questionFilter.ts';
import {
  normalizeQuestionTopicAndLanguageFields,
} from './src/utils/questionLanguage.ts';
import { verifyAndRepairAnswerIndexFromExplanation } from './server/optionBalancer.ts';
import { verifyQuestionsBatchWithAi } from './server/answerVerifier.ts';
import {
  getAiQuotaSnapshot,
  isTrueDailyQuotaError,
  updateAiDailyQuotaConfig,
} from './server/aiQuotaTracker.ts';
import { extractStructuredOcrFromImage } from './server/localOcr.ts';
import { createSubscriptionService } from './server/subscriptionService.ts';
import { createMigrationService } from './server/migrationService.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const isProdServer = process.env.NODE_ENV === 'production';
// Cloud Run production routes traffic to process.env.PORT (e.g. 8080); dev sandbox uses 3000 behind nginx
const port = Number(process.env.SMOKE_TEST_PORT) || (isProdServer ? (Number(process.env.PORT) || 3000) : 3000);

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Persistent server storage directories & file paths
const DATA_DIR = path.resolve(__dirname, 'data');
const QUESTIONS_FILE = path.join(DATA_DIR, 'server_questions_db.json');
const QUESTIONS_BACKUP_FILE = path.join(DATA_DIR, 'server_questions_db.backup.json');
const ADMIN_CONFIG_FILE = path.join(DATA_DIR, 'server_admin_config.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'server_settings.json');
const PDF_CHECKPOINTS_FILE = path.join(DATA_DIR, 'server_pdf_checkpoints.json');
const DELETED_IDS_FILE = path.join(DATA_DIR, 'server_deleted_ids.json');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(BACKUPS_DIR)) {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
}

const subService = createSubscriptionService({ dataDir: DATA_DIR });
const migrationService = createMigrationService(DATA_DIR);
migrationService.ensureStartupMigrationBaseline();
const apiRequestContext = new AsyncLocalStorage<{ req: express.Request; isOwnerCookie: boolean }>();

app.use('/api', async (req, res, next) => {
  const cookies = subService.parseCookies(req.headers.cookie);
  const ownerCandidates = [
    cookies['axom_owner_session'],
    String(req.headers['x-owner-token'] || '').trim(),
  ].filter(Boolean);
  let isOwnerSession = false;
  for (const tok of ownerCandidates) {
    const verified = subService.verifySignedTokenPayload<{ isOwner?: boolean; ownerEmail?: string }>(tok);
    if (verified?.isOwner && (!verified.ownerEmail || verified.ownerEmail.toLowerCase() === subService.DEFAULT_OWNER_EMAIL)) {
      isOwnerSession = true;
      break;
    }
  }
  if (!isOwnerSession) {
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = bearer || String(req.headers['x-firebase-token'] || '').trim();
    if (token) {
      try {
        const identity = await subService.verifyIdToken(token);
        if (identity.email === subService.DEFAULT_OWNER_EMAIL && identity.emailVerified) {
          isOwnerSession = true;
          subService.setOwnerCookie(res, req, identity.email);
        }
      } catch {}
    }
  }
  const method = req.method.toUpperCase();
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') && req.headers.origin) {
    const hasCustomAuthHeader = Boolean(
      req.headers.authorization ||
      req.headers['x-firebase-token'] ||
      req.headers['x-owner-token'] ||
      req.headers['x-admin-pin'] ||
      req.headers['x-requested-with']
    );
    const hasSessionCookie = Boolean(cookies['axom_owner_session'] || cookies['axom_device_token']);
    if (hasSessionCookie && !hasCustomAuthHeader) {
      try {
        const originHost = new URL(String(req.headers.origin)).host.toLowerCase();
        const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
        const hostHeader = String(req.headers.host || '').trim().toLowerCase();
        const allowedHosts = new Set([forwardedHost, hostHeader].filter(Boolean));
        if (allowedHosts.size > 0 && !allowedHosts.has(originHost)) {
          return res.status(403).json({ success: false, error: 'Cross-origin request blocked by CSRF protection.' });
        }
      } catch {
        return res.status(403).json({ success: false, error: 'Invalid request origin.' });
      }
    }
  }
  apiRequestContext.run({ req, isOwnerCookie: isOwnerSession }, next);
});

function redactPaidQuestionsForUnpaidViewer(data: Record<string, any[]>): {
  freeOnlyData: Record<string, any[]>;
  paidSetCounts: Record<string, Record<number, number>>;
} {
  const freeOnlyData: Record<string, any[]> = {};
  const paidSetCounts: Record<string, Record<number, number>> = {};
  for (const cat of Object.keys(data || {})) {
    const arr = Array.isArray(data[cat]) ? data[cat] : [];
    const freeArr: any[] = [];
    const countsForCat: Record<number, number> = {};
    for (const q of arr) {
      if (!q) continue;
      const sn = Math.floor(Number(q.testSetNumber ?? q.setNumber ?? 1)) || 1;
      if (sn <= 1) {
        freeArr.push(q);
      } else {
        countsForCat[sn] = (countsForCat[sn] || 0) + 1;
      }
    }
    freeOnlyData[cat] = freeArr;
    if (Object.keys(countsForCat).length > 0) {
      paidSetCounts[cat] = countsForCat;
    }
  }
  return { freeOnlyData, paidSetCounts };
}

async function resolveOwnerAuth(req: express.Request): Promise<{ isOwner: boolean; ownerEmail?: string }> {
  return subService.isCallerOwner(req);
}

function countTotalQuestions(db: Record<string, any[]>): number {
  if (!db || typeof db !== 'object') return 0;
  let count = 0;
  for (const cat of Object.keys(db)) {
    if (Array.isArray(db[cat])) {
      count += db[cat].length;
    }
  }
  return count;
}

const CANONICAL_SERVER_CATEGORIES = [
  'Reasoning',
  'GK',
  'Mathematics',
  'English',
  'SI',
  'Constable',
  'Grade III|Graduation',
  'Grade III|Higher Secondary',
  'Grade IV|Matriculation',
  'Grade IV|Class VIII',
  'Assam TET|GT',
  'Assam TET|PGT',
  'Assam TET|LP',
  'Assam TET|UP',
  'PreviousYear',
];

function ensureCanonicalCategoryBuckets(data: Record<string, any[]>): Record<string, any[]> {
  const out: Record<string, any[]> = { ...(data || {}) };
  for (const cat of CANONICAL_SERVER_CATEGORIES) {
    if (!Array.isArray(out[cat])) {
      out[cat] = [];
    }
  }
  return out;
}

function readDeletedIdsFromDisk(): Set<string> {
  try {
    if (fs.existsSync(DELETED_IDS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DELETED_IDS_FILE, 'utf-8'));
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((x): x is string => typeof x === 'string' && x.length > 0));
      }
    }
  } catch {}
  return new Set<string>();
}

function appendDeletedIdsToDisk(ids: string[]): void {
  const clean = (ids || []).filter((x) => typeof x === 'string' && x.length > 0);
  if (clean.length === 0) return;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const existing = readDeletedIdsFromDisk();
    for (const id of clean) existing.add(id);
    const bounded = Array.from(existing).slice(-50000);
    fs.writeFileSync(DELETED_IDS_FILE, JSON.stringify(bounded), 'utf-8');
  } catch {}
}

function removeDeletedIdsFromDisk(ids: string[]): void {
  const clean = (ids || []).filter((x) => typeof x === 'string' && x.length > 0);
  if (clean.length === 0) return;
  try {
    const existing = readDeletedIdsFromDisk();
    if (existing.size === 0) return;
    let changed = false;
    for (const id of clean) {
      if (existing.delete(id)) changed = true;
    }
    if (changed) {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DELETED_IDS_FILE, JSON.stringify(Array.from(existing)), 'utf-8');
    }
  } catch {}
}

function filterOutDeletedQuestions(data: Record<string, any[]>, deletedSet: Set<string>): Record<string, any[]> {
  if (deletedSet.size === 0) return data;
  const out: Record<string, any[]> = {};
  for (const cat of Object.keys(data)) {
    out[cat] = Array.isArray(data[cat])
      ? data[cat].filter((q: any) => q && q.id && !deletedSet.has(q.id))
      : [];
  }
  return out;
}

function purgeDeletedIdsFromServerBackups(idSet: Set<string>, cleanCurrentDb: Record<string, any[]>): void {
  if (idSet.size === 0) return;
  // 1. Overwrite rolling primary backup file cleanly with post-delete data
  try {
    fs.writeFileSync(QUESTIONS_BACKUP_FILE, JSON.stringify(cleanCurrentDb), 'utf-8');
  } catch {}

  // 2. Scrub deleted IDs from every rolling snapshot inside data/backups/ so deleted questions NEVER linger anywhere
  try {
    if (fs.existsSync(BACKUPS_DIR)) {
      const files = fs.readdirSync(BACKUPS_DIR).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        const fullPath = path.join(BACKUPS_DIR, file);
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            let changed = false;
            for (const cat of Object.keys(parsed)) {
              if (Array.isArray(parsed[cat])) {
                const nextArr = parsed[cat].filter((q: any) => !q || !idSet.has(q.id));
                if (nextArr.length !== parsed[cat].length) {
                  parsed[cat] = nextArr;
                  changed = true;
                }
              }
            }
            if (changed) {
              fs.writeFileSync(fullPath, JSON.stringify(parsed, null, 2), 'utf-8');
            }
          }
        } catch {}
      }
    }
  } catch {}
}

function readQuestionsFromDisk(): Record<string, any[]> {
  const deletedSet = readDeletedIdsFromDisk();
  try {
    if (fs.existsSync(QUESTIONS_FILE)) {
      const raw = fs.readFileSync(QUESTIONS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return filterOutDeletedQuestions(ensureCanonicalCategoryBuckets(parsed), deletedSet);
      }
    }
  } catch (err) {
    console.error('Error reading questions from disk:', err);
    try {
      if (fs.existsSync(QUESTIONS_BACKUP_FILE)) {
        const rawBackup = fs.readFileSync(QUESTIONS_BACKUP_FILE, 'utf-8');
        return filterOutDeletedQuestions(ensureCanonicalCategoryBuckets(JSON.parse(rawBackup)), deletedSet);
      }
    } catch (backupErr) {
      console.warn('[Storage] Failed reading questions backup:', backupErr);
    }
  }
  return ensureCanonicalCategoryBuckets({});
}

function writeJsonFileAtomic(filePath: string, data: unknown, pretty = false): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const serialized = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmpPath, serialized, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function saveQuestionsToDisk(data: Record<string, any[]>, skipPreWriteBackupCopy = false): boolean {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const deletedSet = readDeletedIdsFromDisk();
    const sanitized = filterOutDeletedQuestions(ensureCanonicalCategoryBuckets(data), deletedSet);
    if (!skipPreWriteBackupCopy && fs.existsSync(QUESTIONS_FILE)) {
      try {
        fs.copyFileSync(QUESTIONS_FILE, QUESTIONS_BACKUP_FILE);
      } catch (copyErr) {
        console.warn('[Storage] Pre-write backup copy warning:', copyErr);
      }
    } else {
      try {
        writeJsonFileAtomic(QUESTIONS_BACKUP_FILE, sanitized, false);
      } catch (bkErr) {
        console.warn('[Storage] Backup atomic write warning:', bkErr);
      }
    }
    writeJsonFileAtomic(QUESTIONS_FILE, sanitized, false);
    return true;
  } catch (err) {
    console.error('Error writing questions to disk:', err);
    return false;
  }
}

// Health check endpoint
app.get('/api/health', (_req, res) => {
  const aiCfg = getPublicAiProviderConfig();
  res.json({
    status: 'ok',
    hasGeminiKey: aiCfg.hasGeminiKey,
    hasTokenrexKey: aiCfg.hasTokenrexKey,
    activeAiProvider: aiCfg.activeProvider,
    aiReady: isAnyAiProviderReady(),
    time: new Date().toISOString(),
    totalQuestionsOnDisk: countTotalQuestions(readQuestionsFromDisk()),
  });
});

// Exclude questions belonging to unpublished/archived test sets for non-owners
function filterPublishedQuestionsOnly(data: Record<string, any[]>): Record<string, any[]> {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return data;
    const parsedSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
    const setsMap = parsedSettings?.testSetsByCategory;
    if (!setsMap || typeof setsMap !== 'object') return data;

    const hiddenByCat = new Map<string, Set<number>>();
    for (const cat of Object.keys(setsMap)) {
      const list = Array.isArray(setsMap[cat]) ? setsMap[cat] : [];
      for (const s of list) {
        if (s && (s.status === 'unpublished' || s.status === 'archived') && typeof s.setNumber === 'number') {
          if (!hiddenByCat.has(cat)) hiddenByCat.set(cat, new Set<number>());
          hiddenByCat.get(cat)!.add(Math.floor(s.setNumber));
        }
      }
    }
    if (hiddenByCat.size === 0) return data;

    const out: Record<string, any[]> = {};
    for (const cat of Object.keys(data || {})) {
      const arr = Array.isArray(data[cat]) ? data[cat] : [];
      const hiddenSets = hiddenByCat.get(cat);
      if (!hiddenSets || hiddenSets.size === 0) {
        out[cat] = arr;
      } else {
        out[cat] = arr.filter((q: any) => {
          if (!q) return false;
          const sn = Math.max(1, Math.floor(Number(q.testSetNumber ?? q.setNumber ?? 1) || 1));
          return !hiddenSets.has(sn);
        });
      }
    }
    return out;
  } catch {
    return data;
  }
}

// GET /api/questions - Authoritative questions permanently stored on server
// Paid Set >= 2 questions are only released to verified Owner or verified authorized non-expired subscribers
app.get('/api/questions', async (req, res) => {
  const rawData = readQuestionsFromDisk();
  const ownerCheck = await resolveOwnerAuth(req);
  const data = ownerCheck.isOwner ? rawData : filterPublishedQuestionsOnly(rawData);
  const count = countTotalQuestions(data);
  const deletedIds = Array.from(readDeletedIdsFromDisk());

  const access = await subService.verifyPaidTestAccess({
    req,
    deviceId: String(req.headers['x-device-id'] || ''),
    setNumber: 2,
  });

  if (access.authorized) {
    return res.json({
      success: true,
      data,
      deletedIds,
      count,
      paidUnlocked: true,
      redactedPaidQuestions: false,
      permanentStorage: true,
      owner: 'Modan Morang (মদন মৰাং)',
      updatedAt: Date.now(),
    });
  }

  const { freeOnlyData, paidSetCounts } = redactPaidQuestionsForUnpaidViewer(data);
  return res.json({
    success: true,
    data: freeOnlyData,
    paidSetCounts,
    paidUnlocked: false,
    redactedPaidQuestions: true,
    deletedIds,
    count: countTotalQuestions(freeOnlyData),
    totalOnDisk: count,
    permanentStorage: true,
    owner: 'Modan Morang (মদন মৰাং)',
    updatedAt: Date.now(),
  });
});

// POST /api/questions - Save questions permanently to server disk (Owner-only + anti-deletion protection)
app.post('/api/questions', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({
      success: false,
      error: 'Owner / Admin authorization required to modify the question bank.',
    });
  }
  const { data, adminPin, force } = req.body;
  if (!data || typeof data !== 'object') {
    return res.status(400).json({ success: false, error: 'Invalid questions payload' });
  }

  const currentDb = readQuestionsFromDisk();
  const currentCount = countTotalQuestions(currentDb);
  const newCount = countTotalQuestions(data);

  // Strict Anti-Deletion Guard:
  if (currentCount > 5 && newCount < currentCount / 2 && !subService.isOwnerPinValid(adminPin) && !force) {
    return res.status(403).json({
      success: false,
      error: 'Security Alert: প্ৰশ্ন ডিলিট কৰাৰ অনুমতি নাই! কেৱল মদন মৰাং চাৰেহে প্ৰশ্ন মচিব পাৰিব।',
    });
  }

  const saved = saveQuestionsToDisk(data);
  if (!saved) {
    return res.status(500).json({ success: false, error: 'Failed to write questions to server disk' });
  }

  console.log(`[Storage] Permanently saved ${newCount} questions to server disk for Modan Morang`);
  return res.json({
    success: true,
    message: 'Questions permanently saved to server disk. কেতিয়াও ডিলিট নহব!',
    count: newCount,
  });
});

function isCompleteServerQuestion(q: any): boolean {
  if (!q || typeof q !== 'object') return false;
  const qEn = String(q.qEn || '').trim();
  const qAs = String(q.qAs || '').trim();
  const stem = qEn || qAs;
  const hasPhotoStem = Boolean(String(q.qPhoto || '').trim());
  if (!stem && !hasPhotoStem) return false;

  const opts: string[] = Array.isArray(q.oEn) ? q.oEn : [];
  const optsAs: string[] = Array.isArray(q.oAs) ? q.oAs : [];
  const hasPhotoOpts = Array.isArray(q.oPhoto) && q.oPhoto.filter(Boolean).length === 4;
  const realOptsCount = opts.filter((o, idx) => {
    const s = String(o || '').trim();
    const as = String(optsAs[idx] || '').trim();
    const ph = Array.isArray(q.oPhoto) && q.oPhoto[idx];
    if (ph || as) return true;
    if (!s || /^Option\s+[A-D]$/i.test(s)) return false;
    return true;
  }).length;
  const validAns = typeof q.a === 'number' && !isNaN(q.a) && q.a >= 0 && q.a <= 3;
  if (!(realOptsCount === 4 || hasPhotoOpts) || !validAns) return false;

  if (hasPhotoStem) return true;

  const combinedStem = `${qEn}\n${qAs}`.trim();
  const optsJoined = [...opts, ...optsAs].join(' ');
  const combinedAll = `${combinedStem}\n${optsJoined}`;

  if (/(?:\bcontinued|\bcontd|\bcont)\s*\.\.\.$/i.test(stem) && stem.length < 180) return false;

  if (/assertion\s*\(a\)|reason\s*\(r\)|\bboth\s*\(?a\)?\s*(?:and|&)\s*\(?r\)?\b/i.test(combinedAll)) {
    const hasA = /assertion|\(a\)/i.test(combinedStem);
    const hasR = /reason|\(r\)/i.test(combinedStem);
    if (!hasA || !hasR) return false;
  }

  if (/match\s+(?:the\s+)?(?:following|list|column)|list[\s\-]*i\b|column[\s\-]*a\b|(?:^|\s)a\s*[-–]\s*\d.*b\s*[-–]\s*\d/i.test(combinedAll)) {
    const hasRowPairs =
      (combinedStem.match(/(?:^|\n|\s)(?:[A-Da-d1-4][.)\]:]|[A-D]\s*[-–:])\s+\S+/g) || []).length >= 4;
    const hasListsWithRows =
      ((/(?:list[\s\-]*i\b|list[\s\-]*1\b)/i.test(combinedStem) && /(?:list[\s\-]*ii\b|list[\s\-]*2\b)/i.test(combinedStem)) ||
        (/column[\s\-]*a\b/i.test(combinedStem) && /column[\s\-]*b\b/i.test(combinedStem))) &&
      (combinedStem.match(/(?:^|\n|\s)(?:[A-Da-d1-4][.)\]:\-]|\([1-4a-d]\))\s*\S+/g) || []).length >= 2;
    if (!hasRowPairs && !hasListsWithRows) return false;
  }

  if (
    /(?:statements?\s*(?:i|ii|1|2)?\s*[:\-\n][\s\S]*conclusions?|only\s+conclusion\s*(?:i|ii|1|2)\s+follows|neither\s+conclusion\s*(?:i|ii|1|2)\s+nor|both\s+conclusions?\s*(?:i|ii|1|2)\s+and|বিবৃতি\s*[:\-][\s\S]*সিদ্ধান্ত)/i.test(
      combinedAll
    )
  ) {
    const hasStmts = /statements?\s*[:\-\n]|বিবৃতি\s*[:\-\n]|(?:^|\n)\s*(?:i|1)[.)]/i.test(combinedStem);
    const hasConcl = /conclusions?\s*[:\-\n]|সিদ্ধান্ত\s*[:\-\n\s]/i.test(combinedStem);
    if (!hasStmts || !hasConcl) return false;
  }

  const looksMultiStatement =
    /consider\s+the\s+following|following\s+statements?|statements?\s+given\s+above|in\s+the\s+light\s+of\s+the\s+above|which\s+of\s+the\s+(?:above\s+)?statements?|how\s+many\s+of\s+the\s+above\s+statements?|তলৰ\s+(?:বিবৃতি|উক্তি)/i.test(
      combinedStem
    ) ||
    /\b(?:only\s+(?:1|2|3|i|ii|iii)|(?:1|i)\s+and\s+(?:2|ii)|(?:2|ii)\s+and\s+(?:3|iii)|(?:1|i),\s*(?:2|ii)\s*(?:and|&)\s*(?:3|iii))\b/i.test(
      optsJoined
    );

  if (looksMultiStatement) {
    const stmtMatches = combinedStem.match(
      /(?:^|\n|\s)(?:statement\s*(?:i|ii|iii|iv|1|2|3|4)|(?:1|2|3|4|I|II|III|IV|i|ii|iii|iv)[.)\]:]|বিবৃতি\s*[১-৪1-4])\s+\S+/gi
    );
    const countItems = stmtMatches ? stmtMatches.length : 0;
    if (countItems < 2 || /consider\s+the\s+following\s+statements?\s*[:\-]?$/i.test(stem)) {
      return false;
    }
  }

  return true;
}

// POST /api/questions/save-item - Isolated atomic save/update/move for ONE selected question without overwriting other questions or sets
app.post('/api/questions/save-item', async (req, res) => {
  const { question, sourceCategory, linkedAutoMockTestId } = req.body || {};
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Unauthorized: Owner authorization required' });
  }
  if (!question || !question.id || !question.category) {
    return res.status(400).json({ success: false, error: 'Missing question object, id, or category' });
  }

  removeDeletedIdsFromDisk([String(question.id)]);
  const currentDb = readQuestionsFromDisk();
  const targetCat = String(question.category);
  const srcCat = sourceCategory ? String(sourceCategory) : targetCat;

  // Remove old copy from sourceCategory ONLY if moved across categories
  if (srcCat !== targetCat && Array.isArray(currentDb[srcCat])) {
    currentDb[srcCat] = currentDb[srcCat].filter((q: any) => q && q.id !== question.id);
  }

  const targetList: any[] = Array.isArray(currentDb[targetCat]) ? [...currentDb[targetCat]] : [];
  const existingIdx = targetList.findIndex((q: any) => q && q.id === question.id);
  const savedItem = {
    ...(existingIdx >= 0 ? targetList[existingIdx] : {}),
    ...question,
    id: question.id,
    createdAt:
      (existingIdx >= 0 ? targetList[existingIdx]?.createdAt : undefined) ||
      question.createdAt ||
      Date.now(),
    updatedAt: Date.now(),
  };

  if (existingIdx >= 0) {
    targetList[existingIdx] = savedItem;
  } else {
    targetList.unshift(savedItem);
  }

  currentDb[targetCat] = targetList;
  const saved = saveQuestionsToDisk(currentDb);
  if (!saved) {
    return res.status(500).json({ success: false, error: 'Failed to save question item to server disk' });
  }

  // Keep any linked AutoMockTestPaper synchronized cleanly when question is edited or added
  let updatedAutoMockTest: any = null;
  const resolvedAutoTestId = String(savedItem.sourceAutoMockTestId || linkedAutoMockTestId || '').trim();
  if (resolvedAutoTestId) {
    updatedAutoMockTest = editAutoMockQuestion(resolvedAutoTestId, String(savedItem.id), {
      ...(typeof savedItem.qNum === 'number' && savedItem.qNum >= 1 ? { qNum: savedItem.qNum } : {}),
      topic: savedItem.topic || 'General',
      qEn: savedItem.qEn,
      qAs: savedItem.qAs || '',
      oEn: Array.isArray(savedItem.oEn) ? savedItem.oEn : ['', '', '', ''],
      oAs: Array.isArray(savedItem.oAs) ? savedItem.oAs : ['', '', '', ''],
      a: typeof savedItem.a === 'number' ? savedItem.a : 0,
      eEn: savedItem.eEn || '',
      eAs: savedItem.eAs || '',
      ...(savedItem.qPhoto !== undefined ? { qPhoto: savedItem.qPhoto } : {}),
      ...(savedItem.oPhoto !== undefined ? { oPhoto: savedItem.oPhoto } : {}),
      ...(savedItem.aPhoto !== undefined ? { aPhoto: savedItem.aPhoto } : {}),
      ...(typeof savedItem.marks === 'number' ? { marks: savedItem.marks } : {}),
      ...(typeof savedItem.negativeMarks === 'number' ? { negativeMarks: savedItem.negativeMarks } : {}),
      ...(savedItem.isRC !== undefined ? { isRC: savedItem.isRC } : {}),
      ...(savedItem.passageId !== undefined ? { passageId: savedItem.passageId } : {}),
      ...(savedItem.passageTitle !== undefined ? { passageTitle: savedItem.passageTitle } : {}),
      ...(savedItem.passageEn !== undefined ? { passageEn: savedItem.passageEn } : {}),
      ...(savedItem.passageAs !== undefined ? { passageAs: savedItem.passageAs } : {}),
    });
    if (!updatedAutoMockTest && existingIdx === -1) {
      const addedRes = addAutoMockQuestion(resolvedAutoTestId, {
        id: String(savedItem.id),
        qNum: typeof savedItem.qNum === 'number' ? savedItem.qNum : undefined,
        topic: savedItem.topic || 'General',
        qEn: savedItem.qEn || savedItem.qAs || '',
        qAs: savedItem.qAs || '',
        oEn: (savedItem.oEn || ['', '', '', '']) as [string, string, string, string],
        oAs: (savedItem.oAs || ['', '', '', '']) as [string, string, string, string],
        a: typeof savedItem.a === 'number' ? savedItem.a : 0,
        eEn: savedItem.eEn || '',
        eAs: savedItem.eAs || '',
        marks: savedItem.marks,
        negativeMarks: savedItem.negativeMarks,
        hasCustomMarks: savedItem.hasCustomMarks,
        qPhoto: savedItem.qPhoto,
        oPhoto: savedItem.oPhoto,
        aPhoto: savedItem.aPhoto,
        isRC: savedItem.isRC,
        passageId: savedItem.passageId,
        passageTitle: savedItem.passageTitle,
        passageEn: savedItem.passageEn,
        passageAs: savedItem.passageAs,
      });
      if (addedRes) updatedAutoMockTest = addedRes.testPaper;
    }
  }

  const verifiedDb = readQuestionsFromDisk();
  const verifiedPresent = (verifiedDb[targetCat] || []).some((q: any) => q && q.id === savedItem.id);
  if (!verifiedPresent) {
    return res.status(500).json({ success: false, error: 'Disk read-back verification failed for saved question' });
  }

  return res.json({
    success: true,
    question: savedItem,
    verified: true,
    totalInCategory: (verifiedDb[targetCat] || []).length,
    totalOnDisk: countTotalQuestions(verifiedDb),
    ...(updatedAutoMockTest ? { updatedAutoMockTest, autoMockTests: readAutoMockTests() } : {}),
  });
});

// POST /api/questions/upsert-batch - Fast, strictly non-destructive per-page/batch upsert on server disk
app.post('/api/questions/upsert-batch', async (req, res) => {
  const { category, questions, preserveExistingComplete = true } = req.body || {};
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Unauthorized: Owner authorization required' });
  }
  if (!category || !Array.isArray(questions)) {
    return res.status(400).json({ success: false, error: 'Missing category or questions array' });
  }

  const incomingIds = questions.map((q: any) => String(q?.id || '')).filter(Boolean);
  removeDeletedIdsFromDisk(incomingIds);

  const currentDb = readQuestionsFromDisk();
  const existingList: any[] = Array.isArray(currentDb[category]) ? [...currentDb[category]] : [];

  const byId = new Map<string, number>();
  const byComposite = new Map<string, number>();
  for (let i = 0; i < existingList.length; i++) {
    const item = existingList[i];
    if (!item || !item.id) continue;
    byId.set(item.id, i);
    if (item.pdfJobKey && typeof item.pageNumber === 'number' && typeof item.qNum === 'number') {
      const slug = String(item.qEn || item.qAs || '').replace(/\s+/g, '').slice(0, 20).toLowerCase();
      byComposite.set(`${item.pdfJobKey}::s${item.testSetNumber || 1}::p${item.pageNumber}::q${item.qNum}::${slug}`, i);
    }
  }

  let addedCount = 0;
  let updatedCount = 0;
  let preservedCount = 0;
  const touchedIds: string[] = [];

  for (const incoming of questions) {
    if (!incoming || !incoming.id) continue;
    const incomingSlug = String(incoming.qEn || incoming.qAs || '').replace(/\s+/g, '').slice(0, 20).toLowerCase();
    const compKey =
      incoming.pdfJobKey && typeof incoming.pageNumber === 'number' && typeof incoming.qNum === 'number'
        ? `${incoming.pdfJobKey}::s${incoming.testSetNumber || 1}::p${incoming.pageNumber}::q${incoming.qNum}::${incomingSlug}`
        : '';

    const matchIdx = byId.has(incoming.id)
      ? byId.get(incoming.id)!
      : compKey && byComposite.has(compKey)
      ? byComposite.get(compKey)!
      : -1;

    if (matchIdx >= 0) {
      const existing = existingList[matchIdx];
      touchedIds.push(String(existing.id));
      if (preserveExistingComplete && isCompleteServerQuestion(existing)) {
        preservedCount++;
        continue;
      }
      existingList[matchIdx] = {
        ...existing,
        ...incoming,
        id: existing.id,
        createdAt: existing.createdAt || incoming.createdAt || Date.now(),
        updatedAt: Date.now(),
      };
      updatedCount++;
    } else {
      const newIdx = existingList.length;
      existingList.push(incoming);
      byId.set(incoming.id, newIdx);
      if (compKey) byComposite.set(compKey, newIdx);
      touchedIds.push(String(incoming.id));
      addedCount++;
    }
  }

  currentDb[category] = existingList;
  const saved = saveQuestionsToDisk(currentDb);
  if (!saved || !fs.existsSync(QUESTIONS_FILE) || fs.statSync(QUESTIONS_FILE).size === 0) {
    return res.status(500).json({ success: false, error: 'Failed to write batch to server disk' });
  }

  const verifiedCatSet = new Set(existingList.map((q: any) => String(q?.id || '')));
  const verifiedCount = touchedIds.filter((id) => verifiedCatSet.has(id)).length;
  const totalOnDisk = countTotalQuestions(currentDb);
  return res.json({
    success: true,
    addedCount,
    updatedCount,
    preservedCount,
    verifiedCount,
    expectedCount: touchedIds.length,
    totalInCategory: existingList.length,
    totalOnDisk,
  });
});

// POST /api/questions/verify-set - Verify persisted Questions DB + Test Set Settings on server disk
app.post('/api/questions/verify-set', async (req, res) => {
  try {
    const { category, setNumber, testId, expectedIds, expectedCount, promotePaper, adminPin } = req.body || {};
    if (promotePaper && typeof promotePaper === 'object' && promotePaper.testId) {
      const ownerCheck = await resolveOwnerAuth(req);
      if (!ownerCheck.isOwner && !verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
        return res.status(403).json({ success: false, verified: false, error: 'Owner authorization required to publish papers.' });
      }
    }
    if (!category || typeof category !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing category' });
    }
    const db = readQuestionsFromDisk();
    const catQs: any[] = Array.isArray(db[category]) ? db[category] : [];
    const byIdSet = new Set(catQs.map((q) => String(q?.id || '')));

    const idsToCheck = Array.isArray(expectedIds) ? expectedIds.map((x) => String(x || '')).filter(Boolean) : [];
    const matchedIdsCount = idsToCheck.filter((id) => byIdSet.has(id)).length;
    const sourceMatchedCount = testId
      ? catQs.filter((q) => String(q?.sourceAutoMockTestId || '') === String(testId)).length
      : 0;
    const setMatchedCount =
      typeof setNumber === 'number' && setNumber > 0
        ? catQs.filter((q) => (Number(q?.testSetNumber) || 1) === Math.floor(setNumber)).length
        : 0;

    let setConfiguredInSettings = false;
    let configuredSetCount = 0;
    if (fs.existsSync(SETTINGS_FILE)) {
      try {
        const parsedSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
        const catSets = parsedSettings?.testSetsByCategory?.[category];
        if (Array.isArray(catSets) && typeof setNumber === 'number') {
          const foundSet = catSets.find((s: any) => Number(s?.setNumber) === Math.floor(setNumber));
          if (foundSet) {
            setConfiguredInSettings = true;
            configuredSetCount = Number(foundSet.count) || 0;
          }
        }
      } catch {}
    }

    const reqExpected = Math.max(0, Number(expectedCount) || idsToCheck.length || 0);
    const idsOk = idsToCheck.length > 0 ? matchedIdsCount >= idsToCheck.length : sourceMatchedCount >= reqExpected || setMatchedCount >= reqExpected;
    const ok = idsOk && (typeof setNumber !== 'number' || setConfiguredInSettings);

    let promotedTest: any = null;
    if (ok && promotePaper && typeof promotePaper === 'object' && promotePaper.testId) {
      try {
        promotedTest = updateAutoMockPaperStatus(String(promotePaper.testId), 'published', {
          publishedSetNumber:
            typeof promotePaper.publishedSetNumber === 'number'
              ? promotePaper.publishedSetNumber
              : typeof setNumber === 'number'
                ? setNumber
                : undefined,
          targetCategory: typeof promotePaper.targetCategory === 'string' ? promotePaper.targetCategory : category,
          ...(typeof promotePaper.customPaperLabel === 'string' && promotePaper.customPaperLabel.trim()
            ? { customPaperLabel: promotePaper.customPaperLabel.trim() }
            : {}),
          ...(promotePaper.saveDestination && typeof promotePaper.saveDestination === 'object'
            ? { saveDestination: promotePaper.saveDestination }
            : {}),
          lastSaveAttemptAt: Date.now(),
        });
      } catch {}
    }

    return res.json({
      success: ok,
      verified: ok,
      matchedIdsCount,
      expectedIdsCount: idsToCheck.length,
      sourceMatchedCount,
      setMatchedCount,
      setConfiguredInSettings,
      configuredSetCount,
      ...(promotedTest ? { promotedTest } : {}),
      error: ok
        ? undefined
        : !idsOk
        ? `Server verification failed: saved ${matchedIdsCount}/${idsToCheck.length || reqExpected} questions in ${category}`
        : `Server verification failed: Set ${setNumber} configuration missing in settings`,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, verified: false, error: err?.message || 'Verification failed' });
  }
});

// POST /api/questions/delete-item - Strict Modan Morang authorization to permanently delete an individual question (Zero-Trace)
app.post('/api/questions/delete-item', async (req, res) => {
  const { id } = req.body || {};
  if (!id) {
    return res.status(400).json({ success: false, error: 'Missing question ID' });
  }

  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({
      success: false,
      error: 'নিৰাপত্তা সতৰ্কবাণী: প্ৰশ্ন মচিবলৈ কেৱল মদন মৰাং চাৰৰ অনুমতি (Owner Authorization) প্ৰয়োজন। অন্য কোনেও ডিলিট কৰিব নোৱাৰে!',
    });
  }

  const idSet = new Set([id]);
  const currentDb = readQuestionsFromDisk();
  let found = false;
  const deletedItemsMeta: Array<{ id?: string; sourceAutoMockTestId?: string; qEn?: string; qAs?: string }> = [];
  const toTrashArchive: Array<{ category: string; question: Record<string, any> }> = [];
  for (const cat of Object.keys(currentDb)) {
    if (Array.isArray(currentDb[cat])) {
      const prevLen = currentDb[cat].length;
      for (const q of currentDb[cat]) {
        if (q && q.id === id) {
          toTrashArchive.push({ category: cat, question: q });
          deletedItemsMeta.push({
            id: q.id,
            sourceAutoMockTestId: q.sourceAutoMockTestId,
            qEn: q.qEn,
            qAs: q.qAs,
          });
        }
      }
      currentDb[cat] = currentDb[cat].filter((q: any) => q.id !== id);
      if (currentDb[cat].length < prevLen) {
        found = true;
      }
    }
  }

  let archivedTrashItems: any[] = [];
  if (toTrashArchive.length > 0) {
    archivedTrashItems = migrationService.archiveDeletedQuestions(toTrashArchive, {
      deletedBy: ownerCheck.ownerEmail || 'owner',
      reason: 'single_delete',
    });
  }

  appendDeletedIdsToDisk([id]);
  saveQuestionsToDisk(currentDb, true);
  purgeDeletedIdsFromServerBackups(idSet, currentDb);
  const autoPurgeRes = purgeQuestionsAndTestsFromAutoMock([id], [], deletedItemsMeta);
  const newCount = countTotalQuestions(currentDb);
  console.log(`[Storage] Zero-trace delete ${id} (${found ? 'found & archived to Trash' : 'tombstoned'}) by Modan Morang. Remaining: ${newCount}`);
  return res.json({
    success: true,
    message: 'প্ৰশ্নটো সকলো ঠাইৰ পৰা মচা হ’ল (Trash-ত Restore-ৰ বাবে সুৰক্ষিত আছে)।',
    count: newCount,
    trashedItem: archivedTrashItems[0] || null,
    ...(autoPurgeRes.updatedTests > 0 || autoPurgeRes.removedTests > 0
      ? { autoMockTests: readAutoMockTests() }
      : {}),
  });
});

// POST /api/questions/delete-batch - Strictly authorized unlimited zero-trace batch / All-Delete system
app.post('/api/questions/delete-batch', async (req, res) => {
  const { ids } = req.body || {};
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({
      success: false,
      error: 'নিৰাপত্তা সতৰ্কবাণী: প্ৰশ্ন মচিবলৈ কেৱল মদন মৰাং চাৰৰ অনুমতি (Owner Authorization) প্ৰয়োজন।',
    });
  }
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ success: false, error: 'No question IDs selected' });
  }
  const uniqueIds = Array.from(new Set(ids.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0)));
  if (uniqueIds.length === 0) {
    return res.status(400).json({ success: false, error: 'No valid question IDs provided' });
  }

  const idSet = new Set(uniqueIds);
  const currentDb = readQuestionsFromDisk();
  const deletedItemsMeta: Array<{ id?: string; sourceAutoMockTestId?: string; qEn?: string; qAs?: string }> = [];
  const toTrashArchive: Array<{ category: string; question: Record<string, any> }> = [];

  let deletedCount = 0;

  for (const cat of Object.keys(currentDb)) {
    if (Array.isArray(currentDb[cat])) {
      const prevLen = currentDb[cat].length;
      for (const q of currentDb[cat]) {
        if (q && idSet.has(q.id)) {
          toTrashArchive.push({ category: cat, question: q });
          deletedItemsMeta.push({
            id: q.id,
            sourceAutoMockTestId: q.sourceAutoMockTestId,
            qEn: q.qEn,
            qAs: q.qAs,
          });
        }
      }
      currentDb[cat] = currentDb[cat].filter((q: any) => !q || !idSet.has(q.id));
      deletedCount += prevLen - currentDb[cat].length;
    }
  }

  let archivedTrashItems: any[] = [];
  if (toTrashArchive.length > 0) {
    archivedTrashItems = migrationService.archiveDeletedQuestions(toTrashArchive, {
      deletedBy: ownerCheck.ownerEmail || 'owner',
      reason: 'batch_delete',
    });
  }

  appendDeletedIdsToDisk(uniqueIds);
  saveQuestionsToDisk(currentDb, true);
  purgeDeletedIdsFromServerBackups(idSet, currentDb);
  const autoPurgeRes = purgeQuestionsAndTestsFromAutoMock(uniqueIds, [], deletedItemsMeta);

  const remainingCount = countTotalQuestions(currentDb);
  console.log(`[Storage] Zero-trace batch deleted ${deletedCount} questions (${uniqueIds.length} tombstoned, ${archivedTrashItems.length} archived to Trash) by Modan Morang. Remaining: ${remainingCount}`);
  return res.json({
    success: true,
    deletedCount,
    remainingCount,
    archivedCount: archivedTrashItems.length,
    message: `${deletedCount || uniqueIds.length} টা প্ৰশ্ন মচা হ’ল (Trash-ত Restore-ৰ বাবে সুৰক্ষিত আছে)।`,
    ...(autoPurgeRes.updatedTests > 0 || autoPurgeRes.removedTests > 0
      ? { autoMockTests: readAutoMockTests() }
      : {}),
  });
});

// GET /api/questions/trash - Owner-only list of deleted questions available for 1-click restoration
app.get('/api/questions/trash', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to access Deleted Questions Trash.' });
  }
  const items = migrationService.listTrashedQuestions();
  return res.json({ success: true, items, total: items.length });
});

// POST /api/questions/restore-item - Owner-only 1-click restore of an archived deleted question
app.post('/api/questions/restore-item', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to restore deleted questions.' });
  }
  const id = String(req.body?.id || '').trim();
  if (!id) {
    return res.status(400).json({ success: false, error: 'Missing question ID to restore.' });
  }
  const trashed = migrationService.takeTrashedQuestion(id);
  const fallbackQuestion = req.body?.question && typeof req.body.question === 'object' ? req.body.question : null;
  const qToRestore = trashed?.question || fallbackQuestion;
  if (!qToRestore || !qToRestore.id) {
    return res.status(404).json({ success: false, error: 'Question not found in Deleted Questions Trash.' });
  }

  removeDeletedIdsFromDisk([id]);
  const currentDb = readQuestionsFromDisk();
  const targetCat = String(req.body?.targetCategory || trashed?.category || qToRestore.category || 'GK');
  const existingList: any[] = Array.isArray(currentDb[targetCat]) ? [...currentDb[targetCat]] : [];
  const restoredItem = {
    ...qToRestore,
    category: targetCat,
    updatedAt: Date.now(),
  };
  const idx = existingList.findIndex((q: any) => q && q.id === restoredItem.id);
  if (idx >= 0) {
    existingList[idx] = restoredItem;
  } else {
    existingList.unshift(restoredItem);
  }
  currentDb[targetCat] = existingList;
  const saved = saveQuestionsToDisk(currentDb);
  if (!saved) {
    return res.status(500).json({ success: false, error: 'Failed to save restored question to disk.' });
  }
  const verifiedDb = readQuestionsFromDisk();
  return res.json({
    success: true,
    question: restoredItem,
    totalInCategory: (verifiedDb[targetCat] || []).length,
    totalOnDisk: countTotalQuestions(verifiedDb),
  });
});

// DELETE /api/questions/trash/:id - Owner-only permanent purge from Trash
app.delete('/api/questions/trash/:id', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required.' });
  }
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ success: false, error: 'Missing question ID' });
  const removed = migrationService.deleteFromTrashPermanently(id);
  return res.json({ success: true, removed });
});

// Safe Updates, Versioned Migrations, Full System Snapshots & Rollback (Owner-only)
app.get('/api/system/update-safety-status', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required.' });
  }
  const report = migrationService.runUpdateSafetyCheck(__dirname);
  const snapshots = migrationService.listSystemSnapshots();
  return res.json({ success: true, report, snapshots });
});

app.post('/api/system/safety-check', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required.' });
  }
  const report = migrationService.runUpdateSafetyCheck(__dirname);
  const snapshots = migrationService.listSystemSnapshots();
  return res.json({ success: true, report, snapshots });
});

app.post('/api/system/run-migrations', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to run migrations.' });
  }
  const createPreBackup = req.body?.createPreBackup !== false;
  const result = migrationService.runPendingMigrations({ createPreBackup });
  const report = migrationService.runUpdateSafetyCheck(__dirname);
  const snapshots = migrationService.listSystemSnapshots();
  return res.json({ success: true, ...result, report, snapshots });
});

app.get('/api/system/snapshots', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required.' });
  }
  return res.json({ success: true, snapshots: migrationService.listSystemSnapshots() });
});

app.post('/api/system/snapshots', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required.' });
  }
  const reason = String(req.body?.reason || 'Manual pre-update snapshot by Owner').trim();
  const snapshot = migrationService.createFullSystemSnapshot(reason);
  const snapshots = migrationService.listSystemSnapshots();
  const report = migrationService.runUpdateSafetyCheck(__dirname);
  return res.json({ success: true, snapshot, snapshots, report });
});

app.post('/api/system/rollback-snapshot', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to rollback snapshot.' });
  }
  const filename = String(req.body?.filename || '').trim();
  if (!filename) {
    return res.status(400).json({ success: false, error: 'Missing snapshot filename.' });
  }
  const preserveNewStudentsAndPayments = req.body?.preserveNewStudentsAndPayments !== false;
  const resRollback = migrationService.rollbackFromSnapshot(filename, { preserveNewStudentsAndPayments });
  if (!resRollback.ok) {
    return res.status(400).json({ success: false, error: resRollback.error || 'Rollback failed.' });
  }
  const report = migrationService.runUpdateSafetyCheck(__dirname);
  const snapshots = migrationService.listSystemSnapshots();
  return res.json({
    success: true,
    ...resRollback,
    report,
    snapshots,
    questionsDb: readQuestionsFromDisk(),
  });
});

// GET /api/questions/backup-download - 1-Click JSON backup download for Modan Morang (Owner-protected)
app.get('/api/questions/backup-download', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.query?.adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to download question bank backups.' });
  }
  const data = readQuestionsFromDisk();
  const dateStr = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="modan_morang_questions_backup_${dateStr}.json"`);
  res.send(JSON.stringify(data, null, 2));
});

// POST /api/questions/auto-backup - Creates a permanent timestamped snapshot backup (Owner-protected)
app.post('/api/questions/auto-backup', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner authorization required to create server backups.' });
    }
    const data = req.body?.data || readQuestionsFromDisk();
    const count = countTotalQuestions(data);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFilename = `questions_auto_backup_${ts}.json`;
    const backupFilePath = path.join(BACKUPS_DIR, backupFilename);
    fs.writeFileSync(backupFilePath, JSON.stringify(data, null, 2), 'utf-8');

    // Keep up to 30 rolling automated backups on server disk
    const allBackups = fs.readdirSync(BACKUPS_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse();
    if (allBackups.length > 30) {
      for (const oldFile of allBackups.slice(30)) {
        try { fs.unlinkSync(path.join(BACKUPS_DIR, oldFile)); } catch {}
      }
    }

    console.log(`[Backup] Automated snapshot created: ${backupFilename} with ${count} questions`);
    return res.json({ success: true, backupFilename, count, timestamp: new Date().toISOString() });
  } catch (err: any) {
    console.error('Auto backup error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/backup/create-snapshot - Full multi-file JSON snapshot inside data/backups/ (Admin PIN protected)
app.post('/api/backup/create-snapshot', async (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  try {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const snapDirName = `full_snapshot_${ts}`;
    const snapDirPath = path.join(BACKUPS_DIR, snapDirName);
    if (!fs.existsSync(snapDirPath)) {
      fs.mkdirSync(snapDirPath, { recursive: true });
    }
    const entries = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.json'));
    const copiedFiles: string[] = [];
    for (const file of entries) {
      const src = path.join(DATA_DIR, file);
      const dest = path.join(snapDirPath, file);
      try {
        if (fs.statSync(src).isFile()) {
          fs.copyFileSync(src, dest);
          copiedFiles.push(file);
        }
      } catch {}
    }
    const db = readQuestionsFromDisk();
    return res.json({
      success: true,
      snapshotDir: snapDirName,
      files: copiedFiles,
      totalQuestions: countTotalQuestions(db),
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Snapshot backup failed' });
  }
});

// GET /api/questions/backups - List all automated backup snapshots (Owner-protected)
app.get('/api/questions/backups', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.query?.adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to list server backups.' });
  }
  try {
    if (!fs.existsSync(BACKUPS_DIR)) {
      return res.json({ success: true, backups: [] });
    }
    const files = fs.readdirSync(BACKUPS_DIR).filter((f) => f.endsWith('.json')).sort().reverse();
    const list = files.slice(0, 20).map((file) => {
      const stats = fs.statSync(path.join(BACKUPS_DIR, file));
      return {
        id: file,
        filename: file,
        sizeBytes: stats.size,
        createdAt: stats.mtime.toISOString(),
      };
    });
    return res.json({ success: true, backups: list });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

function resolveSafeBackupFilePath(rawFilename: unknown): string | null {
  const raw = String(rawFilename || '').trim();
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('..')) {
    return null;
  }
  const safeBase = path.basename(raw);
  if (!safeBase || !safeBase.endsWith('.json') || safeBase === '.' || safeBase === '..') {
    return null;
  }
  const resolved = path.resolve(BACKUPS_DIR, safeBase);
  const resolvedDir = path.resolve(BACKUPS_DIR);
  if (!resolved.startsWith(resolvedDir + path.sep)) {
    return null;
  }
  return resolved;
}

// POST /api/questions/restore-backup - Restore questions from an automated backup (safe basename + returns restored data)
app.post('/api/questions/restore-backup', (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
  const { filename } = req.body || {};
  if (!verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'এডমিন PIN প্ৰয়োজন' });
  }
  try {
    const backupPath = resolveSafeBackupFilePath(filename);
    if (!backupPath) {
      return res.status(400).json({ success: false, error: 'Invalid backup filename' });
    }
    if (!fs.existsSync(backupPath)) {
      return res.status(404).json({ success: false, error: 'Backup file not found' });
    }
    const content = fs.readFileSync(backupPath, 'utf-8');
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return res.status(400).json({ success: false, error: 'Invalid backup data format' });
    }
    saveQuestionsToDisk(parsed);
    const restoredDb = readQuestionsFromDisk();
    const count = countTotalQuestions(restoredDb);
    return res.json({
      success: true,
      count,
      data: restoredDb,
      message: 'সফলভাৱে বেকআপৰ পৰা প্ৰশ্নসমূহ পুনৰুদ্ধাৰ কৰা হ’ল।',
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/settings - Load persistent settings
app.get('/api/settings', (_req, res) => {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const raw = fs.readFileSync(SETTINGS_FILE, 'utf-8');
      return res.json({ success: true, settings: JSON.parse(raw) });
    }
  } catch {}
  return res.json({ success: true, settings: null });
});

// POST /api/settings - Save persistent settings atomically with Owner authorization
app.post('/api/settings', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner) {
      return res.status(403).json({ success: false, error: 'Owner authorization required to update exam settings.' });
    }
    const { settings } = req.body;
    if (!settings || typeof settings !== 'object') {
      return res.status(400).json({ success: false, error: 'Missing valid settings object' });
    }
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpPath = `${SETTINGS_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2), 'utf-8');
    fs.renameSync(tmpPath, SETTINGS_FILE);
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

const FIRESTORE_QUOTA_PAUSE_FILE = path.join(DATA_DIR, 'firestore_quota_pause.json');

function getServerPacificDateKey(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

app.get('/api/firestore-quota-pause', (_req, res) => {
  try {
    const todayPacific = getServerPacificDateKey();
    if (fs.existsSync(FIRESTORE_QUOTA_PAUSE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(FIRESTORE_QUOTA_PAUSE_FILE, 'utf-8'));
      if (parsed && parsed.pacificDate === todayPacific && typeof parsed.until === 'number' && parsed.until > Date.now()) {
        return res.json({ success: true, paused: true, ...parsed });
      }
      if (parsed && parsed.pacificDate !== todayPacific) {
        try { fs.unlinkSync(FIRESTORE_QUOTA_PAUSE_FILE); } catch {}
      }
    }
  } catch {}
  return res.json({ success: true, paused: false });
});

function getServerNextMidnightPacificMs(): number {
  try {
    const now = Date.now();
    const todayKey = getServerPacificDateKey();
    let lo = now;
    let hi = now + 26 * 60 * 60 * 1000;
    const fmt = (ms: number) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(ms));
    for (let t = now + 15 * 60 * 1000; t <= now + 26 * 60 * 60 * 1000; t += 15 * 60 * 1000) {
      if (fmt(t) !== todayKey) {
        lo = t - 15 * 60 * 1000;
        hi = t;
        break;
      }
    }
    while (hi - lo > 60_000) {
      const mid = Math.floor((lo + hi) / 2);
      if (fmt(mid) === todayKey) lo = mid;
      else hi = mid;
    }
    return hi + 60_000;
  } catch {
    return Date.now() + 12 * 60 * 60 * 1000;
  }
}

app.post('/api/firestore-quota-pause', async (req, res) => {
  try {
    if (req.body?.clear) {
      const ownerCheck = await resolveOwnerAuth(req);
      if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
        return res.status(403).json({ success: false, error: 'Owner authorization required to clear quota pause.' });
      }
      if (fs.existsSync(FIRESTORE_QUOTA_PAUSE_FILE)) {
        try { fs.unlinkSync(FIRESTORE_QUOTA_PAUSE_FILE); } catch {}
      }
      return res.json({ success: true, paused: false });
    }
    const todayPacific = getServerPacificDateKey();
    const nextMidnightMs = getServerNextMidnightPacificMs();
    const until =
      typeof req.body?.until === 'number' && req.body.until > Date.now()
        ? Math.min(req.body.until, nextMidnightMs)
        : nextMidnightMs;
    const payload = {
      pacificDate: todayPacific,
      until,
      message: String(req.body?.message || 'Firestore free daily write quota exceeded.').slice(0, 300),
      markedAt: Date.now(),
    };
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    writeJsonFileAtomic(FIRESTORE_QUOTA_PAUSE_FILE, payload, true);
    return res.json({ success: true, paused: true, ...payload });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

function readPdfCheckpointsFromDisk(): Record<string, any> {
  try {
    if (fs.existsSync(PDF_CHECKPOINTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PDF_CHECKPOINTS_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.warn('[Storage] PDF checkpoints read warning:', err);
  }
  return {};
}

function savePdfCheckpointsToDisk(map: Record<string, any>): void {
  try {
    writeJsonFileAtomic(PDF_CHECKPOINTS_FILE, map, true);
  } catch (err) {
    console.error('Error writing PDF checkpoints to disk:', err);
  }
}

// GET /api/pdf-checkpoints - List all incomplete PDF extraction checkpoints
app.get('/api/pdf-checkpoints', (_req, res) => {
  const map = readPdfCheckpointsFromDisk();
  return res.json({ success: true, checkpoints: Object.values(map) });
});

// POST /api/pdf-checkpoints - Persist or update an active PDF extraction checkpoint (Admin-protected)
app.post('/api/pdf-checkpoints', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Owner authorization required' });
  }
  const { checkpoint } = req.body || {};
  if (!checkpoint || !checkpoint.fingerprint) {
    return res.status(400).json({ success: false, error: 'Missing checkpoint or fingerprint' });
  }
  const map = readPdfCheckpointsFromDisk();
  map[checkpoint.fingerprint] = { ...checkpoint, updatedAt: Date.now() };
  savePdfCheckpointsToDisk(map);
  return res.json({ success: true });
});

// DELETE /api/pdf-checkpoints/:fingerprint - Clear completed or discarded checkpoint (Admin-protected)
app.delete('/api/pdf-checkpoints/:fingerprint', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Owner authorization required' });
  }
  const fp = decodeURIComponent(req.params.fingerprint || '');
  if (!fp) return res.status(400).json({ success: false, error: 'Missing fingerprint' });
  const map = readPdfCheckpointsFromDisk();
  if (map[fp]) {
    delete map[fp];
    savePdfCheckpointsToDisk(map);
  }
  return res.json({ success: true });
});

const RESULTS_FILE = path.join(DATA_DIR, 'server_results.json');

function readResultsFromDisk(): any[] {
  try {
    if (fs.existsSync(RESULTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf-8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.warn('[Storage] Results read warning:', err);
  }
  return [];
}

function saveResultsToDisk(results: any[]): void {
  try {
    writeJsonFileAtomic(RESULTS_FILE, results, true);
  } catch (err) {
    console.error('Error writing results to disk:', err);
  }
}

// GET /api/results - Load independent per-category results & scoreboard
app.get('/api/results', (req, res) => {
  const category = req.query.category as string | undefined;
  const all = readResultsFromDisk();
  const results = category ? all.filter((r) => r && r.category === category) : all;
  return res.json({ success: true, results });
});

// POST /api/results - Append a test result strictly under its category (no PII stored in leaderboard)
app.post('/api/results', (req, res) => {
  const { entry } = req.body || {};
  if (!entry || typeof entry !== 'object' || !entry.category || !entry.id) {
    return res.status(400).json({ success: false, error: 'Invalid result entry' });
  }
  const { email: _e, phone: _p, password: _pw, idToken: _tok, ...safeFields } = entry;
  const sanitizedEntry = {
    ...safeFields,
    id: String(entry.id).slice(0, 128),
    category: String(entry.category).slice(0, 100),
    name: String(entry.name || 'Student').slice(0, 100),
    score: Number.isFinite(Number(entry.score)) ? Number(entry.score) : 0,
    totalQuestions: Math.max(0, Math.min(500, Math.floor(Number(entry.totalQuestions) || 0))),
    accuracy: Number.isFinite(Number(entry.accuracy)) ? Math.max(0, Math.min(100, Number(entry.accuracy))) : 0,
  };
  const all = readResultsFromDisk().filter((r) => r && r.id !== sanitizedEntry.id);
  all.unshift(sanitizedEntry);
  // Keep up to 25 results per category so categories never evict each other
  const byCat = new Map<string, any[]>();
  for (const item of all) {
    if (!item || !item.category) continue;
    const arr = byCat.get(item.category) || [];
    arr.push(item);
    byCat.set(item.category, arr);
  }
  const trimmed: any[] = [];
  for (const [, list] of byCat) {
    list.sort((a, b) => (b.score || 0) - (a.score || 0) || (b.accuracy || 0) - (a.accuracy || 0) || (b.createdAt || 0) - (a.createdAt || 0));
    trimmed.push(...list.slice(0, 25));
  }
  saveResultsToDisk(trimmed);
  return res.json({ success: true, results: trimmed });
});

// DELETE /api/results - Clear results for a specific category (or all if omitted) — Owner-protected
app.delete('/api/results', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to clear leaderboard results.' });
  }
  const category = req.query.category as string | undefined;
  if (!category) {
    saveResultsToDisk([]);
    return res.json({ success: true, results: [] });
  }
  const remaining = readResultsFromDisk().filter((r) => r && r.category !== category);
  saveResultsToDisk(remaining);
  return res.json({ success: true, results: remaining });
});

// GET /api/admin-config - Load public bank details & unlock price from server (NEVER leaks ownerPin or passcodes)
app.get('/api/admin-config', (_req, res) => {
  const subCfg = subService.readConfig();
  const lifetimePlan = subCfg.plans.find((p) => p.id === 'lifetime');
  try {
    if (fs.existsSync(ADMIN_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf-8'));
      const { ownerPin: _omitPin, ownerPinHash: _omitPinHash, passcodes: _omitCodes, activePasscodes: _omitActive, ...publicFields } = raw || {};
      return res.json({
        success: true,
        config: {
          ...publicFields,
          upiId: subCfg.upiId || publicFields.upiId || 'modanmorang97@okaxis',
          unlockTestPrice: lifetimePlan?.priceInr ?? publicFields.unlockTestPrice ?? 449,
          bankDetails: subCfg.bankDetails || publicFields.bankDetails,
          whatsappNumber: subCfg.whatsappNumber || '',
        },
      });
    }
  } catch (e) {
    console.error('Error reading admin config from disk:', e);
  }
  return res.json({
    success: true,
    config: {
      unlockTestPrice: lifetimePlan?.priceInr ?? 449,
      upiId: subCfg.upiId,
      bankDetails: subCfg.bankDetails,
      whatsappNumber: subCfg.whatsappNumber,
    },
  });
});

// POST /api/admin-config - Save admin bank details & price permanently to server (Owner-only)
app.post('/api/admin-config', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner authorization required' });
  }
  const { config } = req.body;
  if (!config) {
    return res.status(400).json({ success: false, error: 'Missing config payload' });
  }
  try {
    const existing = fs.existsSync(ADMIN_CONFIG_FILE)
      ? JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf-8'))
      : {};
    const { ownerPin: incomingPin, ...restConfig } = config || {};
    const mergedToSave: Record<string, any> = {
      ...existing,
      ...restConfig,
      updatedAt: Date.now(),
    };
    if (typeof incomingPin === 'string' && incomingPin.trim()) {
      const salt = crypto.randomBytes(16).toString('hex');
      const derived = crypto.scryptSync(incomingPin.trim(), salt, 32).toString('hex');
      mergedToSave.ownerPinHash = `${salt}:${derived}`;
      delete mergedToSave.ownerPin;
    }
    writeJsonFileAtomic(ADMIN_CONFIG_FILE, mergedToSave, true);
    subService.updateSubscriptionConfig(
      {
        upiId: config.upiId || config.bankDetails?.upiId,
        bankDetails: config.bankDetails
          ? {
              accountHolder: config.bankDetails.accountHolderName || config.bankDetails.accountHolder || 'Modan Morang',
              bankName: config.bankDetails.bankName || 'State Bank of India (SBI)',
              accountNumber: config.bankDetails.accountNumber || '',
              ifscCode: config.bankDetails.ifscCode || '',
              upiId: config.bankDetails.upiId || config.upiId || 'modanmorang97@okaxis',
              branchName: config.bankDetails.branchName,
            }
          : undefined,
      },
      ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL
    );
    console.log('[Storage] Admin config and bank details permanently saved to server');
    return res.json({ success: true, message: 'Admin bank details and price permanently saved' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

const CLASS_5_EXPLANATION_PROMPT = `EXPLANATION STYLE RULE (CRITICAL — CLASS V / 5TH STANDARD LEVEL):
- Write explanations in VERY EASY, child-friendly words so even a Class V (10-year-old) student understands on first read.
- Use 1 to 3 very short, clear sentences. Avoid tough academic vocabulary, complex jargon, or heavy formulas.
- For Maths & Reasoning: show simple 1-2-3 counting or arithmetic steps with plain numbers (e.g., "Step 1: Add 5 + 3 = 8. Step 2: Double 8 = 16.").
- For Assamese explanations ('explanationAs' / 'explanation_as'): use natural, warm, everyday simple Assamese script with letters ৰ and ৱ (NEVER Bengali).`;

function isDailyQuotaExhausted(err: any): boolean {
  return Boolean(err?.dailyQuotaExhausted) || isTrueDailyQuotaError(err);
}

function isRetryableAiError(err: any): boolean {
  if (!err) return false;
  if (isDailyQuotaExhausted(err)) return false;
  const status = Number(err?.status ?? err?.statusCode ?? err?.code);
  if ([408, 429, 500, 502, 503, 504].includes(status)) return true;

  const raw = `${err?.message || ''} ${err?.statusText || ''} ${
    typeof err?.error === 'string' ? err.error : JSON.stringify(err?.error || '')
  }`.toLowerCase();

  return (
    raw.includes('503') ||
    raw.includes('429') ||
    raw.includes('502') ||
    raw.includes('504') ||
    raw.includes('unavailable') ||
    raw.includes('overloaded') ||
    raw.includes('high demand') ||
    raw.includes('rate limit') ||
    raw.includes('try again later') ||
    raw.includes('econnreset') ||
    raw.includes('etimedout') ||
    raw.includes('socket hang up') ||
    raw.includes('fetch failed') ||
    raw.includes('timeout') ||
    raw.includes('timed out') ||
    raw.includes('aborted') ||
    raw.includes('terminated') ||
    raw.includes('other side closed') ||
    raw.includes('network') ||
    raw.includes('empty response') ||
    raw.includes('unreadable json') ||
    raw.includes('invalid json')
  );
}

function salvageTruncatedQuestionsFromText(trimmed: string): { passages: any[]; questions: any[] } | null {
  const qArrayMatch = trimmed.match(/"questions"\s*:\s*\[/);
  const scanStart = qArrayMatch && qArrayMatch.index !== undefined
    ? qArrayMatch.index + qArrayMatch[0].length
    : trimmed.indexOf('[');
  if (scanStart < 0) return null;

  const salvaged: any[] = [];
  let inStr = false;
  let escape = false;
  let depth = 0;
  let objStart = -1;

  for (let i = scanStart; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inStr) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) depth--;
      if (depth === 0 && objStart >= 0) {
        const candidate = trimmed.slice(objStart, i + 1);
        try {
          const parsedObj = JSON.parse(candidate);
          if (parsedObj && typeof parsedObj === 'object' && (parsedObj.qEn || parsedObj.qAs || parsedObj.question_en || parsedObj.question)) {
            salvaged.push(parsedObj);
          }
        } catch {}
        objStart = -1;
      }
    } else if (ch === ']' && depth === 0 && salvaged.length > 0) {
      break;
    }
  }

  if (salvaged.length === 0) return null;
  let passages: any[] = [];
  const pMatch = trimmed.match(/"passages"\s*:\s*(\[[\s\S]*?\])\s*,\s*"questions"/);
  if (pMatch && pMatch[1]) {
    try {
      const pArr = JSON.parse(pMatch[1]);
      if (Array.isArray(pArr)) passages = pArr;
    } catch {}
  }
  return { passages, questions: salvaged };
}

function extractJsonFromText(raw: string): any {
  const trimmed = (raw || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {}

  const matchBlock = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (matchBlock && matchBlock[1]) {
    try {
      return JSON.parse(matchBlock[1].trim());
    } catch {}
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {}
  }

  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      return JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
    } catch {}
  }

  const salvaged = salvageTruncatedQuestionsFromText(trimmed);
  if (salvaged && salvaged.questions.length > 0) {
    console.warn(`[JSON Salvage] Recovered ${salvaged.questions.length} question(s) from truncated AI JSON output.`);
    return salvaged;
  }

  throw new Error('Unable to parse JSON from AI response: ' + trimmed.slice(0, 100));
}

// Photo question solver endpoint using Unified AI Gateway (TokenRex <-> Gemini)
app.post('/api/solve-photo', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required for photo extraction.' });
    }
    const { imageBase64, mimeType = 'image/jpeg', examCategory = 'Reasoning', reasoningTopic = 'General' } = req.body;

    if (!imageBase64) {
      return res.status(400).json({ success: false, error: 'No image data provided' });
    }

    if (!isAnyAiProviderReady()) {
      return res.status(503).json({
        success: false,
        error: 'No AI provider (TokenRex or Gemini) is active/ready. Configure TokenRex or GEMINI_API_KEY in Admin AI Settings.',
      });
    }

    const dataUriMatch = String(imageBase64).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
    const resolvedMimeType = dataUriMatch?.[1] || mimeType;
    const cleanBase64 = String(imageBase64).replace(/^data:image\/[^;]+;base64,/, '');

    const systemPrompt = `You are a fast, high-accuracy exam question extractor and friendly school teacher for Assam competitive exams (Assam Police SI/Constable, ADRE Grade III & IV, Logical & Non-Verbal Reasoning).
Analyze the provided exam question / diagram image directly and carefully extract ALL data, including visual Reasoning figures, tables/charts, and 4 picture options if present.

Tasks:
1. Extract or transcribe the exact question text faithfully verbatim: 'question_en' in English and 'question_as' in authentic Assamese (অসমীয়া script with letters ৰ and ৱ; NEVER Bengali).
   - IMPORTANT FOR HARD / MULTI-STATEMENT QUESTIONS ("Consider the following statements", Assertion-Reason, Match List-I with List-II, Statements & Conclusions, Chronological Order): NEVER truncate or omit any numbered statement (1., 2., 3. / I., II.), list item, assertion/reason, or concluding question line! Preserve line breaks (\n) between statements cleanly.
2. Extract the exact 4 multiple choice options verbatim: 'options_en' (array of 4 English strings) and 'options_as' (array of 4 Assamese strings).
   - If the 4 options are pictures/figures/diagrams (like Mirror Image, Water Image, Paper Folding, Embedded Figure, Figure Series, Cube/Dice choices), set 'options_en' to ["Figure A", "Figure B", "Figure C", "Figure D"] (or short printed labels) and 'options_as' to ["চিত্ৰ A", "চিত্ৰ B", "চিত্ৰ C", "চিত্ৰ D"].
3. REASONING FIGURE & 4-OPTION PICTURE BOUNDING BOXES (normalized 0..1000 [ymin, xmin, ymax, xmax] relative to this photo):
   - If there is a visual figure/diagram/table/chart/map belonging to the question stem (e.g., question figure X, triangle/shape counting figure, mirror/water figure, dice net, unfolded paper, matrix box, Venn circles, embedded target figure, geometry/chart/table), set "has_question_image": true and provide tight "question_image_box": [ymin, xmin, ymax, xmax] enclosing ONLY the drawn figure/table (not the entire page or the 4 option figures!). Otherwise set "has_question_image": false and "question_image_box": [].
   - If options A, B, C, D are drawn figures/pictures, set "has_option_images": true and provide EXACTLY 4 tight boxes "option_image_boxes": [[yminA,xminA,ymaxA,xmaxA], [yminB,xminB,ymaxB,xmaxB], [yminC,xminC,ymaxC,xmaxC], [yminD,xminD,ymaxD,xmaxD]] in order A, B, C, D. Otherwise set "has_option_images": false and "option_image_boxes": [].
4. Carefully solve the question visually (inspect mirror/water reflection orientation, paper fold punches, dice opposite faces, embedded sub-shapes, hidden rotations, figure counting, clock angle, Venn overlap) and verify the exact 'answer_index' (0 for A, 1 for B, 2 for C, or 3 for D).
5. Provide 'explanation_en' and 'explanation_as':
${CLASS_5_EXPLANATION_PROMPT}
6. Identify the topic: "Figure Counting" | "Mirror Image" | "Water Image" | "Clock Angle" | "Cube & Dice" | "Number Series" | "Venn Diagram" | "General".
7. Identify solution_type: "triangle" | "mirror" | "clock" | "dice" | "matrix" | "venn" | "custom".

Output strictly valid JSON with no markdown wrapping and keys:
{
  "question_en": string,
  "question_as": string,
  "options_en": [string, string, string, string],
  "options_as": [string, string, string, string],
  "answer_index": number,
  "explanation_en": string,
  "explanation_as": string,
  "topic": string,
  "solution_type": string,
  "has_question_image": boolean,
  "question_image_box": [number, number, number, number],
  "has_option_images": boolean,
  "option_image_boxes": [[number, number, number, number]]
}`;

    const gwRes = await callUnifiedAi({
      operationName: 'solve-photo',
      prompt: systemPrompt,
      images: [{ mimeType: resolvedMimeType, data: cleanBase64 }],
      trailingText: `Exam target: ${examCategory}. Topic hint: ${reasoningTopic}. Extract the COMPLETE question, all 4 options (with bounding boxes if question figure or 4 picture options exist), verified answer index, and very simple Class 5 level explanation.`,
      responseMimeType: 'application/json',
      maxOutputTokens: 8192,
      preferBalancedThinking: true,
    });

    const parsed = extractJsonFromText(gwRes.text || '{}');
    const photoItem = {
      qEn: parsed.question_en || '',
      qAs: parsed.question_as || '',
      optionsEn: Array.isArray(parsed.options_en) ? parsed.options_en : ['', '', '', ''],
      optionsAs: Array.isArray(parsed.options_as) ? parsed.options_as : ['', '', '', ''],
      explanationEn: parsed.explanation_en || '',
      explanationAs: parsed.explanation_as || '',
    };
    await ensureQuestionsAssamese(null, [photoItem], String(examCategory || ''));
    const checkedPhoto = verifyAndRepairAnswerIndexFromExplanation({
      oEn: photoItem.optionsEn,
      oAs: photoItem.optionsAs,
      a: typeof parsed.answer_index === 'number' ? parsed.answer_index : 0,
      eEn: photoItem.explanationEn,
      eAs: photoItem.explanationAs,
    });
    parsed.question_as = photoItem.qAs;
    parsed.options_as = photoItem.optionsAs;
    parsed.answer_index = checkedPhoto.question.a;
    parsed.explanation_en = checkedPhoto.question.eEn || photoItem.explanationEn;
    parsed.explanation_as = checkedPhoto.question.eAs || photoItem.explanationAs;
    return res.json({ success: true, data: parsed, modelUsed: gwRes.modelUsed, providerUsed: gwRes.providerUsed });
  } catch (err: any) {
    console.error('Error solving photo:', err);
    const retryable = isRetryableAiError(err);
    return res.status(retryable ? 503 : 500).json({
      success: false,
      retryable,
      error: err.message || 'Failed to analyze and solve question photo',
    });
  }
});

// Reading Comprehension Passage OCR & Extractor endpoint using Unified AI Gateway
app.post('/api/extract-passage', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    const { imageBase64, mimeType = 'image/jpeg' } = req.body;

    if (!imageBase64) {
      return res.status(400).json({ success: false, error: 'No image data provided' });
    }

    if (!isAnyAiProviderReady()) {
      return res.status(503).json({
        success: false,
        error: 'No AI provider is configured/ready on the server.',
      });
    }

    const dataUriMatch = String(imageBase64).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
    const resolvedMime = dataUriMatch?.[1] || mimeType;
    const cleanBase64 = String(imageBase64).replace(/^data:image\/[^;]+;base64,/, '');

    const systemPrompt = `You are an expert, high-speed OCR and exam comprehension extractor for competitive exams (Assam Police SI, ADRE Grade III/IV).
Analyze the provided image of a Reading Comprehension passage from an exam paper/booklet.

Tasks:
1. Extract or determine an appropriate title/heading: 'passageTitle' (e.g., "Reading Comprehension: Kaziranga Wildlife" or "Directions: Read the passage carefully").
2. Extract the complete English text of the passage: 'passageText'. Preserve paragraphs with double newlines. Clean up hyphenation breaks, scanner artifacts, and retain exact names/facts.
3. Questions & Solutions:
   - If questions and options are printed on the image below or beside the passage, extract all of them faithfully into the 'questions' array.
   - If NO questions are visibly printed on the image (only passage text), generate 2 to 3 clear comprehension questions directly based on the passage facts into the 'questions' array.
   - For every question, provide:
     * 'qNum': question index number (1, 2, 3...)
     * 'qEn': the question text in English
     * 'optionsEn': exactly 4 options [string, string, string, string] in English
     * 'answerIndex': verified correct answer index (0 for A, 1 for B, 2 for C, or 3 for D)
     * 'explanationEn': 1-2 VERY simple Class V (5th standard) sentences pointing directly to the easy line in the passage.
4. Also populate top-level 'hasQuestion': true, 'questionEn', 'optionsEn', 'answerIndex', 'explanationEn' using the first question.

Output strictly valid JSON with no markdown wrapping and keys:
{
  "passageTitle": string,
  "passageText": string,
  "hasQuestion": boolean,
  "questionEn": string,
  "optionsEn": [string, string, string, string],
  "answerIndex": number,
  "explanationEn": string,
  "questions": [
    {
      "qNum": number,
      "qEn": string,
      "optionsEn": [string, string, string, string],
      "answerIndex": number,
      "explanationEn": string
    }
  ]
}`;

    const gwRes = await callUnifiedAi({
      operationName: 'extract-passage',
      prompt: systemPrompt,
      images: [{ mimeType: resolvedMime, data: cleanBase64 }],
      trailingText: 'Extract the reading comprehension passage English text and title immediately with high accuracy.',
      responseMimeType: 'application/json',
      maxOutputTokens: 8192,
    });

    const parsed = extractJsonFromText(gwRes.text || '{}');
    return res.json({ success: true, data: parsed, modelUsed: gwRes.modelUsed, providerUsed: gwRes.providerUsed });
  } catch (err: any) {
    console.error('Error extracting passage:', err);
    const retryable = isRetryableAiError(err);
    return res.status(retryable ? 503 : 500).json({
      success: false,
      retryable,
      error: err.message || 'Failed to extract passage text from photo',
    });
  }
});

// Translation endpoint using Unified AI Gateway + reliable automatic Google Translate GTX / MyMemory fallback
app.post('/api/translate', async (req, res) => {
  try {
    const { text, texts, targetLang = 'as' } = req.body || {};
    const resolvedLang: 'as' | 'en' = targetLang === 'en' ? 'en' : 'as';
    if (!text && (!texts || !Array.isArray(texts) || texts.length === 0)) {
      return res.status(400).json({ success: false, error: 'Text or texts array is required' });
    }

    if (Array.isArray(texts)) {
      const cleanInputs = texts.map((x: any) => String(x ?? ''));
      const { translations, modelUsed, translatedCount, rateLimited } = await translateBatchSmart(
        null,
        cleanInputs,
        resolvedLang
      );
      const normalized = translations.map((s) =>
        resolvedLang === 'as' ? fixAssameseScript(String(s || '').trim()) : String(s || '').trim()
      );
      return res.json({ success: true, translations: normalized, modelUsed, translatedCount, rateLimited });
    }

    const singleStr = String(text || '');
    const { translations, modelUsed, translatedCount, rateLimited } = await translateBatchSmart(
      null,
      [singleStr],
      resolvedLang
    );
    const translated = resolvedLang === 'as'
      ? fixAssameseScript(String(translations[0] || '').trim())
      : String(translations[0] || '').trim();

    return res.json({ success: true, translated, modelUsed, translatedCount, rateLimited });
  } catch (err: any) {
    console.warn('Translation fallback notice:', err?.message || err);
    const dailyQuota = isDailyQuotaExhausted(err);
    const retryable = !dailyQuota && isRetryableAiError(err);
    return res.status(dailyQuota ? 429 : retryable ? 503 : 500).json({
      success: false,
      retryable,
      dailyQuotaExhausted: dailyQuota,
      error: err.message || 'Translation failed',
    });
  }
});

// Checks if raw text contains multi-statement / assertion-reason / match-the-following / syllogism blocks that regex should never split
function hasComplexMultiStatementText(rawText: string): boolean {
  return /consider\s+the\s+following|following\s+statements?|statements?\s+given\s+above|in\s+the\s+light\s+of\s+the\s+above|assertion\s*\(a\)|reason\s*\(r\)|match\s+(?:the\s+)?(?:following|list)|list[\s\-]*(?:i|ii|1|2)|statements?\s*(?:i|ii|1|2)\s*[:.\-]|conclusions?\s*[:.\-]|arrange\s+the\s+following|তলৰ\s+(?:বিবৃতি|উক্তি|তালিকা)/i.test(
    rawText
  );
}

// Parse Answer Key pairs at bottom of page / paper (e.g. "1. (A)  2. B  3-C" or "Ans: 1-A, 2-C")
function extractAnswerKeyMapFromText(rawText: string): Map<number, number> {
  const ansMap = new Map<number, number>();
  if (!rawText) return ansMap;
  const keySectionMatch = rawText.match(/(?:Answer\s*Key|Answers?|উত্তৰমালা)\s*[:\-]?([\s\S]+)$/i);
  const scanTarget = keySectionMatch ? keySectionMatch[1] : rawText;
  const pairRegex = /(?:^|\s|,)(\d{1,3})\s*[\.\)\-:\s]+\(?([A-Da-d])\)?(?=\s|,|;|$)/g;
  let m: RegExpExecArray | null;
  while ((m = pairRegex.exec(scanTarget)) !== null) {
    const qN = parseInt(m[1], 10);
    const idx = m[2].toUpperCase().charCodeAt(0) - 65;
    if (qN > 0 && idx >= 0 && idx <= 3) {
      ansMap.set(qN, idx);
    }
  }
  return ansMap;
}

function normalizeAssameseDigitsForNumbers(text: string): string {
  return String(text || '').replace(/[\u09E6-\u09EF]/g, (ch) => String(ch.charCodeAt(0) - 0x09e6));
}

// Fast local regex parser for simple & inline serial MCQs (also powers PDF native-text fallback)
function parseQuestionsWithRegex(
  rawText: string,
  allowComplexFallback = false,
  documentAnswerKey?: Record<number, number>
): any[] {
  let normalized = normalizeAssameseDigitsForNumbers(rawText.replace(/\r\n/g, '\n')).trim();
  if (!normalized) return [];
  if (!allowComplexFallback && hasComplexMultiStatementText(normalized)) return [];

  // Skip pure Answer-Key tables (e.g. "Q. Ans Q. Ans ... 1 C 22 24 D") that lack actual MCQ option lines
  const looksLikeAnswerKeySheet =
    (/\bq\.?\s*ans\b/i.test(normalized) || /(?:^|\n)\s*(?:answer\s*key|উত্তৰমালা)\b/i.test(normalized)) &&
    (normalized.match(/(?:^|\n|\s)(?:\([A-Da-d]\)|[A-Da-d][\.\)])\s+[A-Za-z0-9\u0980-\u09FF]{2,}/g) || []).length < 4;
  if (looksLikeAnswerKeySheet) {
    return [];
  }

  // Normalize single-line PDF/OCR text layers so Q numbers & options sit on clean lines
  normalized = normalized
    .replace(/\s+(?=(?:Q\.?\s*\d{1,3}[\.\)\:\-]|\(\d{1,3}\)\s+[A-Z\u0980-\u09FF]))/g, '\n')
    .replace(/(?:^|\s)(?=\(\s*[A-Da-d]\s*\)|[A-Da-d][\)\.](?=\s+\S)|\(?[ক-ঘ]\)?[\)\.]?(?=\s+\S)|\([1-4]\)(?=\s+\S))/g, '\n')
    .replace(/\s+(?=(?:Ans(?:wer)?|Correct\s*(?:Option|Answer)?|সঠিক\s*উত্তৰ|উত্তৰ)\s*[\:\-\.=])/gi, '\n');

  const bottomAnswerKey = extractAnswerKeyMapFromText(normalized);
  const textWithoutAnswerKey = normalized.replace(/(?:^|\n)\s*(?:Answer\s*Key|উত্তৰমালা)\s*[:\-]?[\s\S]*$/i, '').trim();

  const lines = textWithoutAnswerKey.split('\n');
  const blocks: Array<{ qNum: number; bodyLines: string[] }> = [];
  let current: { qNum: number; bodyLines: string[] } | null = null;
  let sawOptionInCurrent = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const numStartMatch = trimmed.match(/^(?:(?:Q(?:uestion)?\.?\s*)?(\d{1,3})[\.\)\:\-]|\((\d{1,3})\))\s*(.*)$/i);
    if (numStartMatch) {
      const candidateNum = parseInt(numStartMatch[1] || numStartMatch[2], 10);
      const bodyPart = (numStartMatch[3] || '').trim();
      const hasExplicitQPrefix = /^Q(?:uestion)?\.?\s*\d+/i.test(trimmed);
      const currentTextSoFar = current ? current.bodyLines.join('\n') : '';
      const insideMultiStatement =
        Boolean(current) &&
        !sawOptionInCurrent &&
        !hasExplicitQPrefix &&
        /consider\s+the\s+following|following\s+statements?|statements?\s+given\s+above|assertion\s*\(a\)|match\s+(?:the\s+)?(?:list|following)|given\s+below\s+are\s+two\s+statements|তলৰ\s+(?:বিবৃতি|উক্তি|তালিকা)/i.test(
          currentTextSoFar
        );
      const isExpectedNext =
        !insideMultiStatement &&
        Boolean(bodyPart) &&
        (!current ||
          sawOptionInCurrent ||
          hasExplicitQPrefix ||
          (candidateNum === current.qNum + 1 && candidateNum > 1));

      if (isExpectedNext && candidateNum > 0) {
        if (current) blocks.push(current);
        current = { qNum: candidateNum, bodyLines: [bodyPart] };
        sawOptionInCurrent = false;
        continue;
      }
    }

    if (!current) {
      if (!trimmed) continue;
      if (isPaperMetadataLine(trimmed) || /^(?:Page\s*\d+|Mock\s*Test|Assam|Time\s*:|Full\s*Marks)/i.test(trimmed)) continue;
      current = { qNum: 1, bodyLines: [rawLine] };
    } else {
      current.bodyLines.push(rawLine);
    }

    if (/^\s*(?:\([A-Da-d]\)|[A-Da-d][\.\)\:\-]|\(?[ক-ঘ]\)[\.\)\:\-]?|[ক-ঘ][\.\)\-]|\([1-4]\)|[1-4]\))(?:\s|$)/.test(trimmed)) {
      sawOptionInCurrent = true;
    }
  }
  if (current) blocks.push(current);
  if (blocks.length === 0) return [];

  const assameseOptMap: Record<string, number> = { 'ক': 0, 'খ': 1, 'গ': 2, 'ঘ': 3 };
  const visualClueRe =
    /\b(?:mirror\s*images?|water\s*images?|venn\s*diagrams?|paper\s*fold(?:ing)?|paper\s*cut(?:ting)?|embedded\s*figures?|figure\s*counting|how\s*many\s*(?:triangles?|squares?|rectangles?|circles?|cubes?|straight\s*lines?)|figure\s*series|matrix\s*figures?|unfolded\s*(?:dice|cubes?)|which\s*(?:answer\s*)?figures?|dice|cubes?|given\s*figures?|question\s*figures?|answer\s*figures?|odd\s*figure|rotated\s*figure|pattern\s*completion|complete\s*the\s*(?:pattern|figure)|diagrams?|charts?|graphs?)\b|দাপোণ\s*প্ৰতিবিম্ব|পানীৰ\s*প্ৰতিবিম্ব|ভেন\s*চিত্ৰ|কাগজ\s*ভাঁজ|ত্ৰিভুজ\s*আছে|বৰ্গ\s*আছে|পাশা|উত্তৰ\s*চিত্ৰ|প্ৰশ্ন\s*চিত্ৰ|চিত্ৰ(?:টো|ত)/i;

  const results: any[] = [];
  for (const blk of blocks) {
    const content = blk.bodyLines.join('\n').trim();
    if (!content) continue;

    const optMatch = content.match(/(?:^|\n)\s*(?:\([A-Da-d]\)|[A-Da-d][\.\)\:\-]|\(?[ক-ঘ]\)[\.\)\:\-]?|[ক-ঘ][\.\)\-]|\([1-4]\)|[1-4]\))(?:\s|$)/);
    let questionText = content;
    let optBlock = '';
    if (optMatch && optMatch.index !== undefined) {
      questionText = content.slice(0, optMatch.index).trim();
      optBlock = content.slice(optMatch.index);
    }

    const options: string[] = ['', '', '', ''];
    const markerSeen = [false, false, false, false];
    const optRegex = /(?:^|\n)\s*(?:\(([A-Da-d])\)|([A-Da-d])[\.\)\:\-]|\(([ক-ঘ])\)|([ক-ঘ])[\.\)\-]|\(([1-4])\)|([1-4])\))([^\n]*)/g;
    let m: RegExpExecArray | null;
    while ((m = optRegex.exec(optBlock)) !== null) {
      const letter = (m[1] || m[2] || '').toUpperCase();
      const asLetter = m[3] || m[4] || '';
      const numOpt = m[5] || m[6] || '';
      const idx = letter
        ? letter.charCodeAt(0) - 65
        : asLetter
          ? (assameseOptMap[asLetter] ?? -1)
          : numOpt
            ? parseInt(numOpt, 10) - 1
            : -1;
      const val = String(m[7] || '')
        .replace(/\s*(?:Ans(?:wer)?|Correct\s*(?:Option|Answer)?|সঠিক\s*উত্তৰ|উত্তৰ)\s*[:=\-\.]\s*\(?([A-Da-d1-4ক-ঘ])\)?.*$/i, '')
        .trim();
      if (idx >= 0 && idx <= 3) {
        markerSeen[idx] = true;
        if (val) options[idx] = val;
      }
    }

    const realOptCount = options.filter(Boolean).length;
    const markerCount = markerSeen.filter(Boolean).length;
    const hasVisualClue = visualClueRe.test(content);
    const hasPictureOptionMarkers = markerCount >= 2 && realOptCount < 2;

    if (realOptCount < 2 && !hasVisualClue && !hasPictureOptionMarkers) {
      continue;
    }

    const qSerialNum = blk.qNum || results.length + 1;
    const docAnsRaw =
      documentAnswerKey && typeof documentAnswerKey[qSerialNum] === 'number'
        ? documentAnswerKey[qSerialNum]
        : undefined;
    let hasValidAnswer = false;
    let answerIndex = 0;
    if (typeof docAnsRaw === 'number' && docAnsRaw >= 0 && docAnsRaw <= 3) {
      answerIndex = Math.round(docAnsRaw);
      hasValidAnswer = true;
    } else if (bottomAnswerKey.has(blk.qNum)) {
      answerIndex = bottomAnswerKey.get(blk.qNum)!;
      hasValidAnswer = true;
    }

    const ansMatch = content.match(/(?:^|\n|\s)(?:Ans(?:wer)?|Correct\s*(?:Option|Answer|Ans)|সঠিক\s*উত্তৰ|উত্তৰ)\s*[:=\-\.]\s*\(?([A-Da-d1-4ক-ঘ])\)?(?=\s|$|[.)।])/i);
    if (ansMatch) {
      const aChar = ansMatch[1].toUpperCase();
      if (aChar === 'A' || aChar === '1' || aChar === 'ক') {
        answerIndex = 0;
        hasValidAnswer = true;
      } else if (aChar === 'B' || aChar === '2' || aChar === 'খ') {
        answerIndex = 1;
        hasValidAnswer = true;
      } else if (aChar === 'C' || aChar === '3' || aChar === 'গ') {
        answerIndex = 2;
        hasValidAnswer = true;
      } else if (aChar === 'D' || aChar === '4' || aChar === 'ঘ') {
        answerIndex = 3;
        hasValidAnswer = true;
      }
    }

    let explanation = '';
    const expMatch = content.match(/(?:Exp(?:lanation)?|ব্যাখ্যা|Reason)[\s\:\-\.]+([^\n]+(?:\n[^\n]+)?)/i);
    if (expMatch) {
      explanation = expMatch[1].trim();
    }

    questionText = stripLeadingPaperMetadataFromStem(
      questionText
        .replace(/(?:^|\n)\s*(?:Ans(?:wer)?|Correct\s*(?:Option|Answer))\s*[:=\-][\s\S]*$/i, '')
        .replace(/(?:^|\n)\s*(?:Exp(?:lanation)?)\s*[:=\-][\s\S]*$/i, '')
        .trim()
    );

    const expectsOptionImages =
      hasPictureOptionMarkers ||
      (hasVisualClue && realOptCount === 0) ||
      options.filter((o) => /^(?:figure|fig\.?|image|diagram|চিত্ৰ)\s*[a-d1-4]?$/i.test(o)).length >= 2;

    if (expectsOptionImages) {
      for (let oi = 0; oi < 4; oi++) {
        if (!options[oi]) options[oi] = `Figure ${String.fromCharCode(65 + oi)}`;
      }
    } else {
      for (let oi = 0; oi < 4; oi++) {
        if (!options[oi]) options[oi] = `Option ${String.fromCharCode(65 + oi)}`;
      }
    }

    if (
      isPaperMetadataOrNonQuestion({
        qEn: questionText,
        oEn: options,
        hasQuestionImage: hasVisualClue,
        hasOptionImages: expectsOptionImages,
      })
    ) {
      continue;
    }

    const hasAssameseScript = /[\u0980-\u09FF]/.test(questionText);
    if (questionText && questionText.length >= 2) {
      results.push({
        qNum: qSerialNum,
        qEn: hasAssameseScript ? '' : questionText,
        qAs: hasAssameseScript ? questionText : '',
        optionsEn: hasAssameseScript ? ['', '', '', ''] : options,
        optionsAs: hasAssameseScript ? options : ['', '', '', ''],
        answerIndex,
        hasValidAnswer,
        hasPaperAnswerKey: hasValidAnswer,
        explanationEn: explanation,
        explanationAs: '',
        hasQuestionImage: hasVisualClue || expectsOptionImages,
        hasOptionImages: expectsOptionImages,
      });
    }
  }

  return results;
}

const QUESTION_BOUNDARY_RE =
  /^(?:Q\.?\s*)?(\d{1,3})(?:[\.\)]\s+|\s*[\:\-]\s*|[\.\)](?=[A-Za-z\u0980-\u09FF"'‘“\(]))/i;

// Splits large raw text cleanly at serial question boundaries so Gemini never truncates beyond 14 questions per call
function splitBulkTextIntoQuestionChunks(
  rawText: string,
  maxQuestionsPerChunk = 14
): { chunks: string[]; detectedQuestionNums: number[]; totalDetectedCount: number } {
  let normalized = normalizeAssameseDigitsForNumbers(String(rawText || '').replace(/\r\n/g, '\n'));
  normalized = normalized
    .replace(/\s+(?=(?:Q\.?\s*\d{1,3}[\.\)\:\-]))/g, '\n')
    .replace(/(?:\bAns(?:wer)?\s*[:=\-]\s*\(?[A-Da-d1-4ক-ঘ]\)?[.)]?)\s+(?=\d{1,3}[\.\)]\s+\S)/gi, '$&\n');
  const lines = normalized.split('\n');
  const questionBlocks: Array<{ qNum: number; text: string }> = [];
  let buf: string[] = [];
  let sawOpt = false;
  let lastNum = 0;

  for (const line of lines) {
    const t = line.trim();
    const qMatch = t.match(QUESTION_BOUNDARY_RE);
    const cand = qMatch ? parseInt(qMatch[1], 10) : null;
    const isQPrefix = Boolean(qMatch && /^Q\.?\s*\d+/i.test(t));
    const isMultiStmtCont =
      /consider\s+the\s+following|following\s+statements?|statements?\s+given\s+above|assertion\s*\(a\)|match\s+(?:the\s+)?(?:list|following)|given\s+below\s+are\s+two\s+statements/i.test(
        buf.join('\n')
      ) && !sawOpt;

    const isNewBoundary =
      cand !== null &&
      cand > 0 &&
      !isMultiStmtCont &&
      (buf.length === 0 || isQPrefix || (sawOpt && (cand === lastNum + 1 || cand > lastNum || cand === 1)));

    if (isNewBoundary && buf.length > 0) {
      questionBlocks.push({ qNum: lastNum || questionBlocks.length + 1, text: buf.join('\n') });
      buf = [line];
      sawOpt = false;
      lastNum = cand!;
    } else {
      if (buf.length === 0 && cand !== null) lastNum = cand;
      if (buf.length === 0 && isPaperMetadataLine(t)) continue;
      buf.push(line);
      if (/^\s*(?:\([A-Da-d]\)\s*\S|[A-Da-d][\.\)\:\-]\s+\S|\(?[ক-ঘ]\)[\.\)\:\-]?\s*\S)/.test(t)) {
        sawOpt = true;
      }
    }
  }
  if (buf.length > 0) {
    questionBlocks.push({ qNum: lastNum || questionBlocks.length + 1, text: buf.join('\n') });
  }

  const detectedQuestionNums = questionBlocks.map((b) => b.qNum).filter((n) => n > 0);
  const totalDetectedCount = questionBlocks.length;

  if (questionBlocks.length <= maxQuestionsPerChunk) {
    // Even if single block is huge (> 4500 chars without numbered boundaries), slice by blank lines
    if (normalized.length > 4500 && questionBlocks.length <= 2) {
      const paras = normalized.split(/\n{2,}/);
      const chunks: string[] = [];
      let cur = '';
      for (const p of paras) {
        if (cur.length + p.length > 4000 && cur.length > 0) {
          chunks.push(cur.trim());
          cur = p;
        } else {
          cur += (cur ? '\n\n' : '') + p;
        }
      }
      if (cur.trim()) chunks.push(cur.trim());
      return {
        chunks: chunks.length > 0 ? chunks : [rawText],
        detectedQuestionNums,
        totalDetectedCount: Math.max(totalDetectedCount, chunks.length),
      };
    }
    return { chunks: [rawText], detectedQuestionNums, totalDetectedCount };
  }

  const chunks: string[] = [];
  for (let i = 0; i < questionBlocks.length; i += maxQuestionsPerChunk) {
    chunks.push(questionBlocks.slice(i, i + maxQuestionsPerChunk).map((b) => b.text).join('\n\n'));
  }
  return { chunks, detectedQuestionNums, totalDetectedCount };
}

// Bulk Question Parser Endpoint (handles 1 to 50, 55, 100, 150+ questions from text or image, including complex statement questions)
app.post('/api/parse-bulk-questions', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    const { rawText, imageBase64, mimeType = 'image/jpeg', category = 'GK' } = req.body;
    const chunkInfo =
      !imageBase64 && rawText && typeof rawText === 'string'
        ? splitBulkTextIntoQuestionChunks(rawText, 14)
        : { chunks: ['__IMAGE__'], detectedQuestionNums: [], totalDetectedCount: 0 };

    // Only use fast regex parser if simple text, NO fewer than detected questions, AND all 4 real options + explicit answers are cleanly present
    if (rawText && typeof rawText === 'string' && !hasComplexMultiStatementText(rawText)) {
      const fastParsed = parseQuestionsWithRegex(rawText);
      const minRequiredCount = Math.max(2, chunkInfo.totalDetectedCount);
      const allCompleteRealOpts =
        fastParsed.length >= minRequiredCount &&
        fastParsed.every(
          (q) =>
            (q.qEn || q.qAs) &&
            Array.isArray(q.optionsEn) &&
            q.optionsEn.length === 4 &&
            q.optionsEn.every((o: string, idx: number) => (o && !/^Option\s+[A-D]$/i.test(o)) || Boolean(q.optionsAs?.[idx]))
        ) &&
        /(?:Ans(?:wer)?|Correct|উত্তৰ)/i.test(rawText);
      if (allCompleteRealOpts) {
        await ensureQuestionsAssamese(null, fastParsed, category);
        const flaggedFast = fastParsed.map((q: any) =>
          normalizeQuestionTopicAndLanguageFields(
            {
              ...q,
              hasPaperAnswerKey: Boolean(q.hasPaperAnswerKey || q.hasValidAnswer),
            },
            category
          )
        );
        return res.json({
          success: true,
          count: flaggedFast.length,
          questions: flaggedFast,
          source: 'fast-regex',
        });
      }
    }

    // Use Unified AI Gateway (TokenRex <-> Gemini) for images, complex multi-statement questions, or completion
    if (!isAnyAiProviderReady()) {
      let fallbackList = rawText ? parseQuestionsWithRegex(rawText, true) : [];
      let ocrAnchors: any[] = [];
      if (fallbackList.length === 0 && imageBase64) {
        try {
          const ocrRes = await extractStructuredOcrFromImage(String(imageBase64), 24000);
          ocrAnchors = ocrRes.anchors || [];
          if (ocrRes.text.length >= 20) {
            fallbackList = parseQuestionsWithRegex(ocrRes.text, true);
          }
        } catch {}
      }
      if (fallbackList.length > 0) {
        await ensureQuestionsAssamese(null, fallbackList, category);
        fallbackList = fallbackList.map((q: any) => normalizeQuestionTopicAndLanguageFields(q, category));
      }
      const cfgSnapshot = getPublicAiProviderConfig();
      return res.json({
        success: fallbackList.length > 0,
        count: fallbackList.length,
        questions: fallbackList,
        ocrAnchors,
        source: imageBase64 ? 'local-ocr-regex-fallback' : 'regex-fallback',
        dailyQuotaExhausted: cfgSnapshot.geminiQuotaExhausted && !cfgSnapshot.hasTokenrexKey,
      });
    }

    const systemPrompt = `You are an exact exam question extractor and friendly Class V teacher for Assam competitive exams (Previous Year Question Papers, Assam Police, ADRE, General Knowledge, Mathematics, English, Reasoning).
Extract ALL questions numbered serially (e.g. 1 to 50, 55, 60 or more) from the provided input EXACTLY as written, without changing numbers, wording, or order.${category === 'PreviousYear' ? ' This is an Official Previous Year Question Paper — preserve year/exam tags in wording if printed and solve every question accurately.' : ''}

CRITICAL EXCLUSION RULE (STRICT — ONLY QUESTIONS ALLOWED!):
- Extract ONLY genuine numbered MCQ questions that have real answer options!
- COMPLETELY IGNORE and NEVER include Exam/Paper Name or Title, Institution/Board Name, Booklet Code/Series, Time Allowed / Duration, Total/Full/Maximum Marks, Negative Marking notices, Candidate Name/Roll No boxes, Section/Part Titles, General Instructions, Watermarks, Page Numbers, or Answer Key summary tables — neither as separate items in "questions" nor prepended inside Question 1's text!

CRITICAL MULTI-STATEMENT & HARD QUESTION PRESERVATION RULE:
- NEVER truncate, summarize, or split hard multi-part questions into fragments!
- For "Consider the following statements...", "Which of the following statements is/are correct?", "Statement I / Statement II", "Assertion (A) / Reason (R)", "Match List-I with List-II", "Statements & Conclusions / Syllogism", or "Chronological Order" questions:
  * Keep the ENTIRE question together inside ONE single question's 'qEn' (and 'qAs') using clean newlines (\n):
    1) Introductory line (e.g. "Consider the following statements:")
    2) EVERY SINGLE numbered/lettered statement, pair, list item, Assertion (A), Reason (R), and Conclusion verbatim! (NEVER turn internal statements 1., 2., 3. or I., II. into separate questions!)
    3) The concluding prompt (e.g. "Which of the statements given above is/are correct?" or "Select the correct answer using the code given below:")
  * Extract ALL 4 code/statement options verbatim (e.g. "1 only", "1 and 2 only", "A-2, B-1, C-4, D-3", "Both A and R are true and R is the correct explanation of A").
  * Carefully solve every sub-statement and verify the exact 'answerIndex' (0=A, 1=B, 2=C, 3=D) so that BOTH 'optionsEn[answerIndex]' and 'optionsAs[answerIndex]' LITERALLY contain the exact true answer proven in 'explanationEn'. Never guess or vary 'answerIndex' randomly!

${CLASS_5_EXPLANATION_PROMPT}

For EVERY question, extract:
- 'qNum': serial question number (1, 2, 3...)
- 'qEn': COMPLETE exact question text in English (including ALL statements/lists/assertions/conclusions with \n line breaks; or clean English translation if printed only in Assamese)
- 'qAs': COMPLETE exact Assamese question text if printed in Assamese (or easy Assamese translation with \n line breaks) — EXCEPT leave empty string "" for English language / Reading Comprehension questions!
- 'optionsEn': array of exactly 4 multiple-choice options [A, B, C, D] verbatim in EXACT printed order from source (DO NOT reorder/shuffle/rename; if options are pictures/diagrams only, set ["Figure A", "Figure B", "Figure C", "Figure D"])
- 'optionsAs': array of 4 Assamese options (or ["চিত্ৰ A", "চিত্ৰ B", "চিত্ৰ C", "চিত্ৰ D"] for figure-only options) — EXCEPT set ["", "", "", ""] for English language / Reading Comprehension questions!
- 'hasPrintedAnswerKey': boolean — set true whenever the input explicitly prints/marks an answer key for this question (e.g. "Ans: (B)", "Correct: C", ticked/bolded answer, answer key); false if no answer is marked in input
- 'answerIndex': (0 for A, 1 for B, 2 for C, or 3 for D). CRITICAL: If 'hasPrintedAnswerKey' is true, keep the EXACT printed answer index and printed options UNCHANGED! Only solve from scratch when no answer is provided in input.
- 'explanationEn': ultra-simple Class V (5th standard) explanation in 1-3 short easy sentences explaining why optionsEn[answerIndex] is right
- 'explanationAs': ultra-simple Class V (5th standard) explanation in easy everyday Assamese (ৰ, ৱ) matching optionsAs[answerIndex] — EXCEPT leave "" for English language / Reading Comprehension questions!
- 'topic':
  * Set to "Reading Comprehension" and 'isRC': true ONLY if there is an actual Reading Comprehension passage!
  * Set to "English" and 'isRC': false for standalone English grammar, vocabulary, synonym, antonym, preposition, article, tense, voice, narration, idiom, spelling, or error-spotting questions WITHOUT a passage!
  * Set to exact Reasoning topic ("Figure Counting" | "Mirror Image" | "Water Image" | "Clock Angle" | "Cube & Dice" | "Number Series" | "Venn Diagram") if applicable, otherwise "General" (for GK, Mathematics, Science, etc., including GK questions like "Who is the author of..."). All GK, Reasoning, and Mathematics questions MUST have complete Assamese translations (qAs, optionsAs, explanationAs).
- 'isRC': boolean (true ONLY if this question belongs to an actual Reading Comprehension passage; false for standalone English grammar/vocab/GK/Maths/Reasoning!)
- 'passageTitle': exact Reading Comprehension Title / Heading (or "Reading Comprehension: <clear short topic title>" if printed without a short heading) whenever isRC is true
- 'passageEn': FULL verbatim English comprehension passage text whenever isRC is true
- 'passageAs': Assamese passage text if printed in Assamese (else empty string)
- 'passageId': shared passage identifier slug (e.g. "rc_passage_1") linking all questions under the same passage
- 'passageRange': e.g. "Questions 95 to 100" if printed
- 'hasQuestionImage': boolean (when input is a photo: true if the question has a drawn visual figure/diagram/dice/mirror/folding/Venn/chart; false for plain text)
- 'questionImageBox': normalized 0..1000 bounding box [ymin, xmin, ymax, xmax] enclosing ONLY that question's figure (or [] if none)
- 'hasOptionImages': boolean (when input is a photo: true if options A, B, C, D contain pictures/shapes)
- 'optionImageBoxes': array of 4 normalized 0..1000 boxes [[yminA,xminA,ymaxA,xmaxA], [yminB,xminB,ymaxB,xmaxB], [yminC,xminC,ymaxC,xmaxC], [yminD,xminD,ymaxD,xmaxD]] in order A, B, C, D (or [] if text options)

Output strictly valid JSON with no markdown wrapping:
{
  "questions": [
    {
      "qNum": number,
      "topic": string,
      "isRC": boolean,
      "passageId": string,
      "passageTitle": string,
      "passageEn": string,
      "passageAs": string,
      "passageRange": string,
      "qEn": string,
      "qAs": string,
      "optionsEn": [string, string, string, string],
      "optionsAs": [string, string, string, string],
      "hasPrintedAnswerKey": boolean,
      "answerIndex": number,
      "explanationEn": string,
      "explanationAs": string,
      "hasQuestionImage": boolean,
      "questionImageBox": [number, number, number, number],
      "hasOptionImages": boolean,
      "optionImageBoxes": [[number, number, number, number]]
    }
  ]
}`;

    const textChunks = chunkInfo.chunks;

    const parseSingleChunkWithAi = async (chunkText: string, chunkIdx: number, totalChunks: number) => {
      const chunkCountMeta = !imageBase64
        ? splitBulkTextIntoQuestionChunks(chunkText, 999).totalDetectedCount
        : 0;
      const runCall = async (extraInstruction = '') => {
        const images: UnifiedAiImagePart[] = [];
        let trailingText = '';
        if (imageBase64) {
          const dataUriMatch = String(imageBase64).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
          const resolvedBulkMimeType = dataUriMatch?.[1] || mimeType;
          const cleanBase64 = String(imageBase64).replace(/^data:image\/[^;]+;base64,/, '');
          images.push({ mimeType: resolvedBulkMimeType, data: cleanBase64 });
          trailingText = `Extract ALL serial questions completely (preserving any Reasoning figures with questionImageBox, 4-option pictures with optionImageBoxes, tables, multi-statement blocks, Match tables, and 4 options verbatim) from this document image for ${category}.`;
        } else {
          trailingText = `Category: ${category} (Part ${chunkIdx + 1}/${totalChunks}${chunkCountMeta > 0 ? `, ~${chunkCountMeta} questions in this part` : ''}). Extract EVERY SINGLE question completely — NEVER omit or skip a single numbered question.${extraInstruction ? ` ${extraInstruction}` : ''}\n\n${chunkText}`;
        }

        const gwRes = await callUnifiedAi({
          operationName: `parse-bulk-questions-${chunkIdx + 1}`,
          prompt: systemPrompt,
          images,
          trailingText,
          responseMimeType: 'application/json',
          maxOutputTokens: 16384,
          preferBalancedThinking: true,
        });

        const parsed = extractJsonFromText(gwRes.text || '{}');
        const chunkRaw = Array.isArray(parsed.questions) ? parsed.questions : (Array.isArray(parsed) ? parsed : []);
        return { chunkRaw, modelUsed: gwRes.modelUsed };
      };

      const first = await runCall();
      // If text chunk missed questions vs detected count, run 1 targeted recovery pass on this small chunk
      if (!imageBase64 && chunkCountMeta >= 2 && first.chunkRaw.length < chunkCountMeta) {
        try {
          const gotNums = new Set(
            first.chunkRaw.map((q: any) => Number(q?.qNum)).filter((n: number) => !isNaN(n) && n > 0)
          );
          const expectedNums = splitBulkTextIntoQuestionChunks(chunkText, 999).detectedQuestionNums;
          const missing = expectedNums.filter((n) => !gotNums.has(n));
          if (missing.length > 0) {
            const second = await runCall(
              `IMPORTANT: Previous pass missed question(s) [${missing.join(', ')}]. Extract ALL ${chunkCountMeta} questions cleanly, especially Q.${missing.join(', Q.')}.`
            );
            if (second.chunkRaw.length > first.chunkRaw.length) {
              return second;
            }
            if (second.chunkRaw.length > 0) {
              const merged = [...first.chunkRaw];
              for (const item of second.chunkRaw) {
                const n = Number(item?.qNum);
                if (!isNaN(n) && n > 0 && !gotNums.has(n)) {
                  merged.push(item);
                  gotNums.add(n);
                }
              }
              return { chunkRaw: merged, modelUsed: second.modelUsed || first.modelUsed };
            }
          }
        } catch {
          // keep first pass
        }
      }
      return first;
    };

    const rawQuestions: any[] = [];
    let lastModelUsed = '';
    const CONCURRENCY = 3;
    for (let i = 0; i < textChunks.length; i += CONCURRENCY) {
      const batch = textChunks.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(
        batch.map((chunk, offset) => parseSingleChunkWithAi(chunk, i + offset, textChunks.length))
      );
      for (const r of batchResults) {
        if (r.modelUsed) lastModelUsed = r.modelUsed;
        if (Array.isArray(r.chunkRaw)) {
          rawQuestions.push(...r.chunkRaw);
        }
      }
    }

    const rawTextHasInlineKeys = Boolean(
      rawText && /(?:Ans(?:wer)?|Correct\s*(?:Ans(?:wer)?|Option)?|সঠিক\s*উত্তৰ|উত্তৰ)\s*[:=\-\.]/i.test(rawText)
    );
    const normalizedRawQuestions = rawQuestions.map((q: any) => ({
      ...q,
      hasQuestionImage: Boolean(q?.hasQuestionImage || (Array.isArray(q?.questionImageBox) && q.questionImageBox.length === 4)),
      hasOptionImages: Boolean(q?.hasOptionImages || (Array.isArray(q?.optionImageBoxes) && q.optionImageBoxes.length === 4)),
    }));
    const questions = filterGenuineMcqQuestions(normalizedRawQuestions).map((q: any) => {
      const qHasPrintedKey = Boolean(q.hasPrintedAnswerKey || q.hasPaperAnswerKey);
      const rawAnsIdx =
        typeof q.answerIndex === 'number' && !isNaN(q.answerIndex) && q.answerIndex >= 0 && q.answerIndex <= 3
          ? Math.round(q.answerIndex)
          : null;
      if (qHasPrintedKey && rawAnsIdx !== null) {
        return {
          ...q,
          answerIndex: rawAnsIdx,
          hasPaperAnswerKey: true,
          hasValidAnswer: true,
          explanationEn: q.explanationEn || q.eEn || '',
          explanationAs: q.explanationAs || q.eAs || '',
        };
      }
      const checked = verifyAndRepairAnswerIndexFromExplanation({
        oEn: q.optionsEn || q.oEn,
        oAs: q.optionsAs || q.oAs,
        a: rawAnsIdx !== null ? rawAnsIdx : 0,
        eEn: q.explanationEn || q.eEn,
        eAs: q.explanationAs || q.eAs,
      });
      return {
        ...q,
        answerIndex: checked.question.a,
        hasPaperAnswerKey: qHasPrintedKey || (rawTextHasInlineKeys && rawAnsIdx !== null),
        explanationEn: checked.question.eEn || q.explanationEn,
        explanationAs: checked.question.eAs || q.explanationAs,
      };
    });
    await ensureQuestionsAssamese(null, questions, category);
    const finalizedBulk = questions.map((q: any) => normalizeQuestionTopicAndLanguageFields(q, category));

    return res.json({
      success: true,
      count: finalizedBulk.length,
      questions: finalizedBulk,
      source: textChunks.length > 1 ? `ai-chunked-${textChunks.length}` : 'ai-gateway',
      modelUsed: lastModelUsed,
    });
  } catch (err: any) {
    const reqCategory = String(req.body?.category || 'GK');
    const dailyQuotaHit = isDailyQuotaExhausted(err);
    if (dailyQuotaHit) {
      console.warn('[ParseBulk] Gemini daily quota hit — trying local text/OCR fallback.');
    } else {
      console.error('Error parsing bulk questions:', err);
    }
    let fallbackList = req.body.rawText ? parseQuestionsWithRegex(req.body.rawText, true) : [];
    let ocrAnchors: any[] = [];
    if (fallbackList.length === 0 && req.body.imageBase64) {
      try {
        const ocrRes = await extractStructuredOcrFromImage(String(req.body.imageBase64), 24000);
        ocrAnchors = ocrRes.anchors || [];
        if (ocrRes.text.length >= 20) {
          fallbackList = parseQuestionsWithRegex(ocrRes.text, true);
        }
      } catch {}
    }
    if (fallbackList.length > 0) {
      await ensureQuestionsAssamese(null, fallbackList, reqCategory);
      fallbackList = fallbackList.map((q: any) => normalizeQuestionTopicAndLanguageFields(q, reqCategory));
    }
    const retryable = !dailyQuotaHit && isRetryableAiError(err);
    if (fallbackList.length === 0 && retryable) {
      return res.status(503).json({
        success: false,
        retryable: true,
        count: 0,
        questions: [],
        error: err.message || 'AI temporarily unavailable (503)',
      });
    }
    return res.json({
      success: fallbackList.length > 0,
      count: fallbackList.length,
      questions: fallbackList,
      ocrAnchors,
      source: fallbackList.length > 0 ? 'local-ocr-regex-fallback' : 'local-regex-fallback',
      retryable,
      dailyQuotaExhausted: dailyQuotaHit,
      error: fallbackList.length === 0 ? err.message : undefined,
    });
  }
});

function looksLikeNonMcqPdfPageText(text: string): boolean {
  const s = String(text || '').trim();
  if (!s) return false; // Never assume image-only / non-ASCII scanned pages with 0 ASCII text are empty non-MCQ cover pages!
  const optMarkers = (s.match(/(?:^|\n|\s)(?:\([A-Da-d1-4]\)|[A-Da-d1-4][\.\)]|\(?[ক-ঘ]\)[\.\)]?)(?:\s|$)/g) || []).length;
  if (optMarkers >= 2) return false;
  const hasQuestionNum = /(?:^|\n)\s*(?:Q\.?\s*)?\d{1,3}[\.\)\:]\s+[A-Za-z\u0980-\u09FF]/m.test(s);
  const hasMcqOrVisualClue =
    /\?|\b(?:mirror|water|figure|diagram|triangle|square|cube|dice|venn|pattern|which\s+of\s+the|who\s+(?:is|was)|what\s+is|find\s+the)\b|চিত্ৰ|দাপোণ|ত্ৰিভুজ|কোনটো|কিমান/i.test(
      s
    );
  if (hasQuestionNum || hasMcqOrVisualClue) return false;
  return (
    s.length >= 45 &&
    /\b(?:answer\s*key|instructions\s*(?:to|for)\s*candidates|general\s*instructions|booklet\s*series|time\s*allowed|maximum\s*marks|syllabus|table\s*of\s*contents|roll\s*no)\b|উত্তৰমালা|নিৰ্দেশাৱলী|মুঠ\s*নম্বৰ/i.test(s)
  );
}

async function tryRecoverPdfPageLocally(params: {
  pageNumber: number;
  rawPageText: string;
  pageImageBase64: string;
  docKey?: Record<number, number>;
  category?: string;
}): Promise<{ recovered: boolean; skippedNonMcq?: boolean; questions: any[]; modelUsed: string; ocrAnchors?: any[] }> {
  const { rawPageText, pageImageBase64, docKey, category } = params;

  // 1. Native PDF text layer recovery (fast, exact text)
  if (rawPageText.length >= 25) {
    const regexQs = parseQuestionsWithRegex(rawPageText, true, docKey);
    if (regexQs.length > 0) {
      await ensureQuestionsAssamese(null, regexQs, category);
      return {
        recovered: true,
        questions: regexQs.map((q: any) => normalizeQuestionTopicAndLanguageFields(q, category)),
        modelUsed: 'native-pdf-text-fallback',
      };
    }
  }

  // 2. Offline Tesseract OCR recovery for scanned/image-only PDF pages (with column sorting + bounding-box anchors)
  let ocrText = '';
  let ocrAnchors: any[] = [];
  try {
    const ocrRes = await extractStructuredOcrFromImage(pageImageBase64, 24000);
    ocrText = ocrRes.text;
    ocrAnchors = ocrRes.anchors || [];
    if (ocrText.length >= 20) {
      const ocrQs = parseQuestionsWithRegex(ocrText, true, docKey);
      if (ocrQs.length > 0) {
        await ensureQuestionsAssamese(null, ocrQs, category);
        return {
          recovered: true,
          questions: ocrQs.map((q: any) => normalizeQuestionTopicAndLanguageFields(q, category)),
          modelUsed: 'local-ocr-fallback',
          ocrAnchors,
        };
      }
    }
  } catch (ocrErr: any) {
    console.warn(`[PDF Page ${params.pageNumber}] Local OCR fallback error:`, ocrErr?.message || ocrErr);
  }

  // 3. Only confirmed Cover/Instructions/Answer-Key pages (NEVER scanned question pages) skip cleanly
  const combinedInspectText = `${rawPageText}\n${ocrText}`.trim();
  if (looksLikeNonMcqPdfPageText(combinedInspectText)) {
    return { recovered: true, skippedNonMcq: true, questions: [], modelUsed: 'local-skipped-non-mcq' };
  }

  return { recovered: false, questions: [], modelUsed: '', ocrAnchors };
}

// Exact PDF Page Extractor (Preserves exact PDF questions, detects diagrams & 4-option pictures with bounding boxes)
app.post('/api/parse-pdf-page', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    const {
      pageImageBase64,
      pageText = '',
      mimeType = 'image/jpeg',
      pageNumber = 1,
      totalPages = 1,
      category = 'Reasoning',
      previousPassageContext,
      documentAnswerKey,
    } = req.body;

    if (!pageImageBase64) {
      return res.status(400).json({ success: false, error: 'Missing rendered PDF page image' });
    }

    const rawPageText = typeof pageText === 'string' ? pageText.trim() : '';
    const docKey =
      documentAnswerKey && typeof documentAnswerKey === 'object'
        ? documentAnswerKey
        : undefined;

    const pageConfirmedNonMcqByNative = rawPageText.length > 0 && looksLikeNonMcqPdfPageText(rawPageText);
    if (pageConfirmedNonMcqByNative) {
      return res.json({
        success: true,
        pageNumber,
        passages: [],
        questions: [],
        skippedNonMcq: true,
        ocrAnchors: [],
        modelUsed: 'local-skipped-non-mcq',
        attempts: 0,
      });
    }

    if (!isAnyAiProviderReady()) {
      const localRec = await tryRecoverPdfPageLocally({
        pageNumber: Number(pageNumber) || 1,
        rawPageText,
        pageImageBase64: String(pageImageBase64),
        docKey,
        category: String(category || ''),
      });
      if (localRec.recovered) {
        return res.json({
          success: true,
          pageNumber,
          passages: [],
          questions: localRec.questions,
          skippedNonMcq: Boolean(localRec.skippedNonMcq),
          ocrAnchors: localRec.ocrAnchors || [],
          modelUsed: localRec.modelUsed,
          attempts: 1,
        });
      }
      const aiCfgSnap = getPublicAiProviderConfig();
      const quotaExhausted = aiCfgSnap.geminiQuotaExhausted && !aiCfgSnap.hasTokenrexKey;
      return res.status(quotaExhausted ? 429 : 503).json({
        success: false,
        retryable: !quotaExhausted,
        dailyQuotaExhausted: quotaExhausted,
        error: quotaExhausted
          ? 'Gemini daily quota exhausted today — switch to TokenRex in Admin AI Settings or wait until reset.'
          : 'No AI provider API key is configured on the server.',
      });
    }

    const cleanBase64 = pageImageBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, '');
    const pageTextHint =
      typeof pageText === 'string' && pageText.trim().length > 20
        ? `\nNATIVE PDF TEXT LAYER ON THIS PAGE (use exact wording/numbers here to avoid OCR delays; verify layout, columns & diagrams from the image):\n${pageText.trim().slice(0, 12000)}`
        : '';
    const prevContextHint =
      previousPassageContext && (previousPassageContext.passageTitle || previousPassageContext.passageEn)
        ? `\nPREVIOUS PAGE READING COMPREHENSION CONTEXT (use this if questions at the top of THIS page continue the passage from the previous page without reprinting it):
- passageId: "${previousPassageContext.passageId || `rc_p${Math.max(1, pageNumber - 1)}`}"
- passageTitle: "${previousPassageContext.passageTitle || ''}"
- passageRange: "${previousPassageContext.passageRange || ''}"
- passageEn: "${String(previousPassageContext.passageEn || '').slice(0, 900)}"`
        : '';

    const prompt = `You are a precision PDF Exam Paper Extractor for Axom Prep (Previous Year Question Bank, Assam Police SI/Constable, ADRE Grade III & IV, Reasoning, Maths, GK, English).
Look closely at PDF Page ${pageNumber} of ${totalPages} (Target section: ${category}).${category === 'PreviousYear' ? ' This PDF is a Previous Year Question Paper — preserve all printed question text, serial numbers, tables/diagrams, and options verbatim.' : ''}${pageTextHint}

CRITICAL FIDELITY RULES:
0. ONLY GENUINE MCQ QUESTIONS — STRICT METADATA & ANTI-HALLUCINATION RULE:
   - Extract ONLY numbered MCQ questions that are ACTUALLY PRINTED on THIS page!
   - If THIS page is a cover page, instructions sheet, blank page, table of contents, or pure answer key with NO actual multiple-choice questions visibly printed on it, you MUST return {"passages": [], "questions": []} — NEVER invent or fabricate sample questions!
   - COMPLETELY IGNORE and NEVER include as a question (and NEVER prepend to Q.1): Exam/Paper Name or Title, Coaching/Board Header, Booklet Series/Code, Time Allowed / Duration, Total/Full/Maximum Marks, Negative Marking rule, Roll No / Candidate Name box, Section/Part Heading (e.g. "Part-A: General Knowledge"), General Instructions to Candidates, Page Numbers, Headers/Footers, or Answer Key summaries.
1. Extract EVERY SINGLE question visible on this PDF page IN THE EXACT ORDER AND EXACT SERIAL NUMBERING (qNum) printed on the page (for 2-column pages, scan the entire LEFT column top-to-bottom completely, then the entire RIGHT column top-to-bottom completely). NEVER skip or omit any question — neither hard multi-statement questions nor Reading Comprehension questions!
2. Copy printed wording verbatim AND NEVER TRUNCATE OR SPLIT HARD QUESTIONS:
   - MULTI-STATEMENT / "CONSIDER THE FOLLOWING STATEMENTS" / ASSERTION-REASON / MATCH LIST / SYLLOGISM RULE (MANDATORY!):
     * Whenever a question has introductory text + numbered statements (e.g. "Consider the following statements:\n1. ...\n2. ...\n3. ...\nWhich of the statements given above is/are correct?"), OR Roman statements ("Statement I: ...\nStatement II: ..."), OR "Assertion (A): ...\nReason (R): ...", OR "Match List-I with List-II" (List-I A/B/C/D + List-II 1/2/3/4), OR "Statements:\nI. ...\nII. ...\nConclusions:\nI. ...\nII. ...":
       -> Put the COMPLETE introductory text + ALL statements/assertions/lists/conclusions verbatim (with \n newlines separating each statement/line) + the concluding question sentence INSIDE ONE SINGLE question's 'qEn' (and 'qAs')!
       -> NEVER turn internal statement numbers (1., 2., 3., I., II.) or match rows into separate questions!
       -> ALWAYS extract ALL 4 code/statement options verbatim (e.g. "1 only", "1 and 2 only", "2 and 3 only", "1, 2 and 3" or "A-2, B-1, C-4, D-3").
    - English printed question (GK / Reasoning / Mathematics / Social Science): COMPLETE exact text in 'qEn' + exact options in 'optionsEn', PLUS accurate natural Assamese translation in 'qAs' AND all 4 'optionsAs' (using Assamese 'ৰ' and 'ৱ', NEVER Bengali 'র'). Only keep numbers/codes unchanged!
    - STANDALONE ENGLISH LANGUAGE QUESTIONS (Synonyms, Antonyms, Grammar, Prepositions, Articles, Tenses, Voice, Narration, Idioms, Spellings, Fill-in-the-blanks, Error Spotting, One-word substitution — even inside mixed ADRE Grade III/IV, SI, Constable papers!): Set "topic": "English", "isRC": false, and keep them STRICTLY ENGLISH-ONLY ("qAs": "", "optionsAs": ["","","",""], "explanationAs": ""). NEVER translate standalone English grammar/vocab questions into Assamese and NEVER label them "Reading Comprehension"!
    - Assamese printed question -> COMPLETE exact text in 'qAs' + exact options in 'optionsAs', plus accurate English translation in 'qEn' / 'optionsEn'.
    - Both languages printed -> copy BOTH verbatim completely!
    - Picture-only option -> set text label to "Figure A", "Figure B", "Figure C", "Figure D" (or small printed label).
3. Answer Key & Exact Option Preservation (CRITICAL!): Keep ALL 4 options in the EXACT A, B, C, D order printed on the paper without changing, rewriting, or shuffling them! If the page prints or marks the correct answer for a question (e.g. Answer Key, tick/bold mark, inline Ans), set "hasPrintedAnswerKey": true and keep that exact printed "answerIndex" (0=A, 1=B, 2=C, 3=D) untouched! Otherwise set "hasPrintedAnswerKey": false, verify every sub-statement carefully, solve accurately, and verify that optionsEn[answerIndex] matches the exact solved truth in explanationEn.
4. Keep 'explanationEn' & 'explanationAs' super crisp (1 short Class-V sentence each naming the right value/reason cleanly; leave 'explanationAs': "" for English / Reading Comprehension).
5. REASONING, TABLES & DIAGRAM PICTURES (CRITICAL — DO NOT MISS ANY FIGURE, TABLE, CHART, OR 4-OPTION PICTURE!):
   Coordinates use normalized 0..1000 integer scale relative to THIS page image: [ymin, xmin, ymax, xmax].
   - ANY visual Reasoning/Math/GK/Data question with a drawn figure, diagram, geometric shape, box/matrix, grid, mirror/water image, paper folding/cutting, embedded figure, figure series/analogy/odd-one-out, cube/dice, triangle/shape counting, Venn diagram, clock, graph, bar/pie/line chart, map, OR printed multi-column data table/match diagram MUST set "hasQuestionImage": true and provide tight "questionImageBox": [ymin, xmin, ymax, xmax] enclosing the FULL figure/table cleanly!
   - NEVER set "hasQuestionImage": true for printed Reading Comprehension passage paragraphs or pure linear text blocks!
   - If options A, B, C, D contain pictures/shapes/diagrams/symbols, you MUST set "hasOptionImages": true and provide 4 tight "optionImageBoxes" in exact A, B, C, D order (and set optionsEn to ["Figure A","Figure B","Figure C","Figure D"]). Otherwise "hasOptionImages": false and [].
6. READING COMPREHENSION / PASSAGES (STRICT — ONLY WHEN AN ACTUAL PASSAGE EXISTS!):
   - Put EVERY Reading Comprehension passage printed on this page ONCE inside the top-level "passages" array (so long passage text is NEVER truncated or repeated):
     * "passageId": slug e.g. "rc_p${pageNumber}_1"
     * "passageTitle": Exact printed passage heading/title verbatim! If the PDF prints only "Directions (Q. 95-100): Read the following passage..." without a topical title, generate a sharp exam title in the format "Reading Comprehension: <3-7 Word Exact Passage Topic>". NEVER leave "passageTitle" empty!
     * "passageRange": exact printed range e.g. "Questions 95 to 100"
     * "passageEn": Copy the FULL complete passage text verbatim (every paragraph cleanly!).
     * "passageAs": "" (keep Reading Comprehension strictly English-only).
   - ONLY mark questions that ACTUALLY belong to that printed passage with "isRC": true, "topic": "Reading Comprehension", "passageId", "passageTitle", "passageRange", and empty Assamese ("qAs": "", "optionsAs": ["","","",""], "explanationAs": "")!
   - NEVER mark standalone English Grammar/Vocabulary questions OR GK questions like "Who is the author of..." as "Reading Comprehension"!
   - If a Reading Comprehension passage appears on this page BEFORE its questions (e.g. passage at bottom, questions on next page), STILL include it in "passages"!
   - If questions at the top of this page continue a passage from the PREVIOUS page (see PREVIOUS PAGE CONTEXT below), mark EVERY continuation question belonging to that passage with "isRC": true, "topic": "Reading Comprehension", and copy the exact same "passageId", "passageTitle", and "passageRange"!${prevContextHint}`;

    const schemaHint = `\nOutput strictly valid JSON matching: {"passages":[{"passageId":string,"passageTitle":string,"passageRange":string,"passageEn":string,"passageAs":string}],"questions":[{"qNum":number,"topic":string,"isRC":boolean,"passageId":string,"passageTitle":string,"passageRange":string,"passageEn":string,"passageAs":string,"qEn":string,"qAs":string,"optionsEn":[string,string,string,string],"optionsAs":[string,string,string,string],"hasPrintedAnswerKey":boolean,"answerIndex":number,"explanationEn":string,"explanationAs":string,"hasQuestionImage":boolean,"questionImageBox":[number,number,number,number],"hasOptionImages":boolean,"optionImageBoxes":[[number,number,number,number]]}]}`;

    const normalizeAiQuestionFields = (q: any, fallbackIdx: number) => {
      const qEn = String(q?.qEn ?? q?.question_en ?? q?.questionEn ?? q?.question ?? '').trim();
      const qAs = String(q?.qAs ?? q?.question_as ?? q?.questionAs ?? '').trim();
      const rawOptsEn = Array.isArray(q?.optionsEn)
        ? q.optionsEn
        : Array.isArray(q?.options_en)
          ? q.options_en
          : Array.isArray(q?.oEn)
            ? q.oEn
            : Array.isArray(q?.options)
              ? q.options
              : [];
      const rawOptsAs = Array.isArray(q?.optionsAs)
        ? q.optionsAs
        : Array.isArray(q?.options_as)
          ? q.options_as
          : Array.isArray(q?.oAs)
            ? q.oAs
            : [];
      const rawAns =
        typeof q?.answerIndex === 'number'
          ? q.answerIndex
          : typeof q?.answer_index === 'number'
            ? q.answer_index
            : typeof q?.correctIndex === 'number'
              ? q.correctIndex
              : typeof q?.a === 'number'
                ? q.a
                : 0;
      const qBox = Array.isArray(q?.questionImageBox)
        ? q.questionImageBox
        : Array.isArray(q?.question_image_box)
          ? q.question_image_box
          : [];
      const oBoxes = Array.isArray(q?.optionImageBoxes)
        ? q.optionImageBoxes
        : Array.isArray(q?.option_image_boxes)
          ? q.option_image_boxes
          : [];
      return {
        ...q,
        qNum: typeof q?.qNum === 'number' && q.qNum > 0 ? q.qNum : Number(q?.q_num || q?.number) || fallbackIdx + 1,
        qEn,
        qAs,
        optionsEn: [0, 1, 2, 3].map((i) => String(rawOptsEn[i] ?? '')),
        optionsAs: [0, 1, 2, 3].map((i) => String(rawOptsAs[i] ?? '')),
        answerIndex: rawAns,
        explanationEn: String(q?.explanationEn ?? q?.explanation_en ?? q?.eEn ?? '').trim(),
        explanationAs: String(q?.explanationAs ?? q?.explanation_as ?? q?.eAs ?? '').trim(),
        hasQuestionImage: Boolean(q?.hasQuestionImage || q?.has_question_image || (Array.isArray(qBox) && qBox.length === 4)),
        questionImageBox: qBox,
        hasOptionImages: Boolean(q?.hasOptionImages || q?.has_option_images || (Array.isArray(oBoxes) && oBoxes.length === 4)),
        optionImageBoxes: oBoxes,
      };
    };

    const gwRes = await callUnifiedAi({
      operationName: `parse-pdf-page-${pageNumber}`,
      prompt: prompt + schemaHint,
      images: [{ mimeType, data: cleanBase64 }],
      trailingText: `Extract ALL questions COMPLETELY (never skipping hard multi-statement, Assertion-Reason, Match List, or RC questions!), ALL statements & 4 options verbatim, exact RC titles, Class 5 explanations, and diagram/table boxes from PDF Page ${pageNumber}.`,
      responseMimeType: 'application/json',
      maxOutputTokens: 16384,
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          passages: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                passageId: { type: Type.STRING },
                passageTitle: { type: Type.STRING },
                passageRange: { type: Type.STRING },
                passageEn: { type: Type.STRING },
                passageAs: { type: Type.STRING },
              },
              required: ['passageId', 'passageTitle', 'passageEn'],
            },
          },
          questions: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                qNum: { type: Type.INTEGER },
                topic: { type: Type.STRING },
                isRC: { type: Type.BOOLEAN },
                passageId: { type: Type.STRING },
                passageTitle: { type: Type.STRING },
                passageEn: { type: Type.STRING },
                passageAs: { type: Type.STRING },
                passageRange: { type: Type.STRING },
                qEn: { type: Type.STRING },
                qAs: { type: Type.STRING },
                optionsEn: { type: Type.ARRAY, items: { type: Type.STRING } },
                optionsAs: { type: Type.ARRAY, items: { type: Type.STRING } },
                hasPrintedAnswerKey: { type: Type.BOOLEAN },
                answerIndex: { type: Type.INTEGER },
                explanationEn: { type: Type.STRING },
                explanationAs: { type: Type.STRING },
                hasQuestionImage: { type: Type.BOOLEAN },
                questionImageBox: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                hasOptionImages: { type: Type.BOOLEAN },
                optionImageBoxes: {
                  type: Type.ARRAY,
                  items: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                },
              },
              required: ['qNum', 'qEn', 'optionsEn', 'answerIndex', 'explanationEn', 'explanationAs', 'hasQuestionImage', 'hasOptionImages'],
            },
          },
        },
        required: ['questions'],
      },
    });

    let parsed = extractJsonFromText(gwRes.text || '{"questions":[],"passages":[]}');
    let passages = Array.isArray(parsed?.passages) ? parsed.passages : [];
    let rawQuestions = Array.isArray(parsed?.questions) ? parsed.questions : (Array.isArray(parsed) ? parsed : []);
    let usedModelName = gwRes.modelUsed;
    let totalAttempts = gwRes.attempts;

    // Relaxed schema-free retry pass if primary call returned 0 questions on a page that isn't a pure Cover/TOC/AnswerKey sheet
    if (rawQuestions.length === 0 && !pageConfirmedNonMcqByNative) {
      try {
        console.warn(`[PDF Page ${pageNumber}] Primary AI returned 0 questions — running relaxed Vision extraction fallback pass...`);
        const relaxedRes = await callUnifiedAi({
          operationName: `parse-pdf-page-${pageNumber}-relaxed`,
          prompt: `Look closely at the attached PDF exam page image (Page ${pageNumber}/${totalPages}, section ${category}).${pageTextHint}\nExtract EVERY multiple-choice question (even if Assamese-only, bilingual, scanned, 2-column, or lacking printed answers) with exact serial number qNum, qEn, qAs, 4 optionsEn, 4 optionsAs, solved answerIndex (0=A..3=D), explanationEn, explanationAs, and diagram bounding boxes if any.\nReturn strictly valid JSON: {"passages":[],"questions":[{"qNum":1,"topic":"General","isRC":false,"qEn":"","qAs":"","optionsEn":["","","",""],"optionsAs":["","","",""],"hasPrintedAnswerKey":false,"answerIndex":0,"explanationEn":"","explanationAs":"","hasQuestionImage":false,"questionImageBox":[],"hasOptionImages":false,"optionImageBoxes":[]}]}`,
          images: [{ mimeType, data: cleanBase64 }],
          responseMimeType: 'application/json',
          maxOutputTokens: 16384,
          preferBalancedThinking: false,
        });
        const relaxedParsed = extractJsonFromText(relaxedRes.text || '{"questions":[]}');
        const relaxedQs = Array.isArray(relaxedParsed?.questions)
          ? relaxedParsed.questions
          : Array.isArray(relaxedParsed)
            ? relaxedParsed
            : [];
        if (relaxedQs.length > 0) {
          rawQuestions = relaxedQs;
          if (Array.isArray(relaxedParsed?.passages) && relaxedParsed.passages.length > 0) {
            passages = relaxedParsed.passages;
          }
          usedModelName = `${relaxedRes.modelUsed}-relaxed`;
          totalAttempts += relaxedRes.attempts;
        }
      } catch (relaxedErr: any) {
        console.warn(`[PDF Page ${pageNumber}] Relaxed extraction retry warning:`, relaxedErr?.message || relaxedErr);
      }
    }

    const normalizedRawPdfQuestions = rawQuestions.map((q: any, i: number) => normalizeAiQuestionFields(q, i));
    const questions = filterGenuineMcqQuestions(normalizedRawPdfQuestions).map((q: any) => {
      const qNumVal = typeof q.qNum === 'number' ? q.qNum : Number(q.qNum);
      const docKeyVal =
        documentAnswerKey && Number.isFinite(qNumVal) && typeof documentAnswerKey[qNumVal] === 'number'
          ? Math.round(documentAnswerKey[qNumVal])
          : null;
      const hasKeyMatch = docKeyVal !== null && docKeyVal >= 0 && docKeyVal <= 3;
      const hasPaperKey = hasKeyMatch || Boolean(q.hasPrintedAnswerKey || q.hasPaperAnswerKey);
      const rawAnsIdx =
        typeof q.answerIndex === 'number' && !isNaN(q.answerIndex) && q.answerIndex >= 0 && q.answerIndex <= 3
          ? Math.round(q.answerIndex)
          : 0;

      if (hasPaperKey) {
        return {
          ...q,
          answerIndex: hasKeyMatch ? docKeyVal : rawAnsIdx,
          hasValidAnswer: true,
          hasPaperAnswerKey: true,
          explanationEn: q.explanationEn || q.eEn || '',
          explanationAs: q.explanationAs || q.eAs || '',
        };
      }

      const checked = verifyAndRepairAnswerIndexFromExplanation({
        oEn: q.optionsEn || q.oEn,
        oAs: q.optionsAs || q.oAs,
        a: rawAnsIdx,
        eEn: q.explanationEn || q.eEn,
        eAs: q.explanationAs || q.eAs,
      });
      const explEnText = String(checked.question.eEn || q.explanationEn || '').trim();
      const explAsText = String(checked.question.eAs || q.explanationAs || '').trim();
      return {
        ...q,
        answerIndex: checked.question.a,
        hasValidAnswer: explEnText.length > 10 || explAsText.length > 8,
        hasPaperAnswerKey: false,
        explanationEn: checked.question.eEn || q.explanationEn,
        explanationAs: checked.question.eAs || q.explanationAs,
      };
    });

    // If AI still yielded 0 valid MCQ questions (e.g. returned [] or malformed items), fall back to native PDF text + local OCR
    if (questions.length === 0) {
      const localRec = await tryRecoverPdfPageLocally({
        pageNumber: Number(pageNumber) || 1,
        rawPageText,
        pageImageBase64: String(pageImageBase64),
        docKey,
        category: String(category || ''),
      });
      if (localRec.questions.length > 0) {
        return res.json({
          success: true,
          pageNumber,
          passages: [],
          questions: localRec.questions,
          ocrAnchors: localRec.ocrAnchors || [],
          modelUsed: localRec.modelUsed,
          attempts: totalAttempts,
        });
      }
      if (localRec.skippedNonMcq || pageConfirmedNonMcqByNative) {
        return res.json({
          success: true,
          pageNumber,
          passages,
          questions: [],
          skippedNonMcq: true,
          modelUsed: usedModelName,
          attempts: totalAttempts,
        });
      }
      // Question page returned 0 questions — surface retryable 503 instead of falsely reporting 200 empty completion!
      return res.status(503).json({
        success: false,
        retryable: true,
        error: `Page ${pageNumber} returned 0 parsed questions — retrying extraction.`,
      });
    }

    // Verify & fill missing Assamese translations cleanly using Unified AI + automatic GTX fallback (skips English/RC)
    await ensureQuestionsAssamese(null, questions, String(category || ''));
    const finalizedPdfQuestions = questions.map((q: any) =>
      normalizeQuestionTopicAndLanguageFields(q, String(category || ''))
    );

    return res.json({
      success: true,
      pageNumber,
      passages,
      questions: finalizedPdfQuestions,
      modelUsed: usedModelName,
      providerUsed: gwRes.providerUsed,
      attempts: totalAttempts,
    });
  } catch (err: any) {
    const pageNumber = Number(req.body?.pageNumber) || 1;
    const rawPageText = typeof req.body?.pageText === 'string' ? req.body.pageText.trim() : '';
    const docKey =
      req.body?.documentAnswerKey && typeof req.body.documentAnswerKey === 'object'
        ? req.body.documentAnswerKey
        : undefined;
    const dailyQuotaHit = isDailyQuotaExhausted(err);

    if (dailyQuotaHit) {
      console.warn(`[PDF Page ${pageNumber}] Gemini daily quota reached — running local text/OCR fallback.`);
    } else {
      console.error(`Error parsing PDF page ${req.body?.pageNumber || ''}:`, err?.message || err);
    }

    // Native PDF Text + Offline Local OCR Fallback
    if (req.body?.pageImageBase64 || rawPageText.length >= 25) {
      const localRec = await tryRecoverPdfPageLocally({
        pageNumber,
        rawPageText,
        pageImageBase64: String(req.body?.pageImageBase64 || ''),
        docKey,
        category: String(req.body?.category || ''),
      });
      if (localRec.recovered) {
        console.log(`[PDF Page ${pageNumber}] ${localRec.modelUsed} recovered ${localRec.questions.length} question(s).`);
        return res.json({
          success: true,
          pageNumber,
          passages: [],
          questions: localRec.questions,
          skippedNonMcq: Boolean(localRec.skippedNonMcq),
          ocrAnchors: localRec.ocrAnchors || [],
          modelUsed: localRec.modelUsed,
          attempts: 1,
        });
      }
    }

    const retryable = !dailyQuotaHit && isRetryableAiError(err);
    return res.status(dailyQuotaHit ? 429 : retryable ? 503 : 500).json({
      success: false,
      retryable,
      dailyQuotaExhausted: dailyQuotaHit,
      error: dailyQuotaHit
        ? 'AI দৈনিক ফ্ৰী সীমা (Daily Quota) সাময়িকভাৱে শেষ হৈছে — স্কেন কৰা (ছবি) PDF পৃষ্ঠা বা আন API Key ব্যৱহাৰ কৰক, অথবা Text PDF আপলোড কৰক।'
        : err.message || 'Failed to parse PDF page',
    });
  }
});

// Completes missing/truncated statements, options, answerIndex, or skipped serial questions from a PDF page
app.post('/api/complete-question-answers', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    const { pageImageBase64, incompleteQuestions = [], missingQNums = [] } = req.body || {};
    const hasIncomplete = Array.isArray(incompleteQuestions) && incompleteQuestions.length > 0;
    const hasMissingNums = Array.isArray(missingQNums) && missingQNums.length > 0;
    if (!hasIncomplete && !hasMissingNums) {
      return res.json({ success: true, repaired: [] });
    }
    if (!isAnyAiProviderReady()) {
      return res.json({ success: true, repaired: [] });
    }

    const summary = hasIncomplete
      ? incompleteQuestions
          .map(
            (q: any, i: number) =>
              `Incomplete Item ${i + 1}: qNum=${q.qNum}, reason="${q.reason || 'incomplete'}", qEn="${q.qEn || ''}", qAs="${q.qAs || ''}", currentOptions=${JSON.stringify(
                q.oEn || []
              )}, currentAnswer=${q.a}`
          )
          .join('\n')
      : 'None';

    const missingNumsText = hasMissingNums
      ? `\nAlso check the PDF page image for these potentially skipped/missing question numbers (if printed on this page, extract each one completely!): ${JSON.stringify(missingQNums)}`
      : '';

    const prompt = `These questions extracted from an exam PDF page had truncated statements (e.g. missing numbered statements 1/2/3, Assertion/Reason pairs, List-I/List-II rows, Conclusions, or ending question prompt), missing/placeholder options, missing answer index, or were skipped because of complex multi-statement formatting.
Look VERY CAREFULLY at the full PDF page image and return the COMPLETE, VERBATIM question text (including introductory line + ALL numbered statements/lists/assertions/conclusions with \\n newlines + final question line), ALL 4 EXACT OPTIONS (A, B, C, D verbatim), the verified correct "answerIndex" (0=A, 1=B, 2=C, 3=D), "topic" ("Reading Comprehension" ONLY if passage-based, "English" if standalone English grammar/vocab/synonym/antonym without a passage, or "General"), "isRC" (boolean), and short Class-5 level explanations ("explanationEn", "explanationAs") for EVERY item below!
For standalone English language or Reading Comprehension questions, keep Assamese fields empty ("qAs": "", "optionsAs": ["","","",""], "explanationAs": ""); for ALL GK, Reasoning, Mathematics questions, provide natural Assamese translations (ৰ, ৱ).
NEVER omit any statement 1, 2, 3 or Match row, and NEVER return placeholder text like "Option A", "Option B"!

${CLASS_5_EXPLANATION_PROMPT}

Items to complete/repair:
${summary}${missingNumsText}

Return strictly valid JSON:
{
  "repaired": [
    {
      "qNum": number,
      "topic": string,
      "isRC": boolean,
      "qEn": string,
      "qAs": string,
      "optionsEn": [string, string, string, string],
      "optionsAs": [string, string, string, string],
      "answerIndex": number,
      "explanationEn": string,
      "explanationAs": string
    }
  ]
}`;

    const images: UnifiedAiImagePart[] = [];
    if (pageImageBase64 && typeof pageImageBase64 === 'string') {
      images.push({
        mimeType: 'image/jpeg',
        data: pageImageBase64.replace(/^data:image\/[^;]+;base64,/, ''),
      });
    }

    const gwRes = await callUnifiedAi({
      operationName: 'complete-question-answers',
      prompt,
      images,
      responseMimeType: 'application/json',
      maxOutputTokens: 12288,
    });

    const parsed = extractJsonFromText(gwRes.text || '{"repaired":[]}');
    const rawRepaired = Array.isArray(parsed?.repaired) ? parsed.repaired : [];
    const reqCategory = String(req.body?.category || '');
    if (rawRepaired.length > 0) {
      await ensureQuestionsAssamese(null, rawRepaired, reqCategory);
    }
    const repaired = rawRepaired.map((q: any) => {
      const checked = verifyAndRepairAnswerIndexFromExplanation({
        oEn: q.optionsEn || q.oEn,
        oAs: q.optionsAs || q.oAs,
        a: typeof q.answerIndex === 'number' ? q.answerIndex : 0,
        eEn: q.explanationEn || q.eEn,
        eAs: q.explanationAs || q.eAs,
      });
      return normalizeQuestionTopicAndLanguageFields(
        {
          ...q,
          answerIndex: checked.question.a,
          explanationEn: checked.question.eEn || q.explanationEn,
          explanationAs: checked.question.eAs || q.explanationAs,
        },
        reqCategory
      );
    });
    return res.json({ success: true, repaired, modelUsed: gwRes.modelUsed });
  } catch (err: any) {
    console.warn('Error completing PDF question options/answers:', err?.message || err);
    const retryable = isRetryableAiError(err);
    return res.status(retryable ? 503 : 500).json({
      success: false,
      retryable,
      error: err?.message || 'Failed to complete question options/answers',
    });
  }
});

// Visual Verification Endpoint: Verifies cropped question picture & 4 option pictures against the question and original PDF page
app.post('/api/verify-pdf-question-images', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    const {
      pageImageBase64,
      qNum = 1,
      qEn = '',
      qAs = '',
      answerIndex = 0,
      questionCropBase64,
      optionCropsBase64,
    } = req.body;

    if (!pageImageBase64) {
      return res.status(400).json({ success: false, error: 'Missing reference page image' });
    }

    if (!isAnyAiProviderReady()) {
      return res.json({
        success: true,
        verified: false,
        questionImageValid: Boolean(questionCropBase64),
        optionImagesValid: Array.isArray(optionCropsBase64) && optionCropsBase64.some(Boolean),
        verifiedAnswerIndex: answerIndex,
      });
    }

    const images: UnifiedAiImagePart[] = [
      {
        mimeType: 'image/jpeg',
        data: String(pageImageBase64).replace(/^data:image\/[^;]+;base64,/, ''),
      },
    ];
    const imageOrderNotes: string[] = ['Image 1: FULL PDF PAGE (0..1000 coordinate reference)'];

    if (questionCropBase64) {
      images.push({
        mimeType: 'image/jpeg',
        data: String(questionCropBase64).replace(/^data:image\/[^;]+;base64,/, ''),
      });
      imageOrderNotes.push(`Image ${images.length}: CROPPED QUESTION PICTURE FOR Q#${qNum}`);
    }

    if (Array.isArray(optionCropsBase64)) {
      const letters = ['A', 'B', 'C', 'D'];
      optionCropsBase64.slice(0, 4).forEach((crop, idx) => {
        if (crop) {
          images.push({
            mimeType: 'image/jpeg',
            data: String(crop).replace(/^data:image\/[^;]+;base64,/, ''),
          });
          imageOrderNotes.push(`Image ${images.length}: CROPPED OPTION ${letters[idx]} PICTURE`);
        }
      });
    }

    const prompt = `You are verifying cropped diagrams/tables extracted from a PDF exam paper for Question #${qNum}.
Question Text (English): ${qEn}
Question Text (Assamese): ${qAs}
Tentative Answer Index: ${answerIndex} (0=A, 1=B, 2=C, 3=D)

Attached images in exact order:
${imageOrderNotes.join('\n')}

VERIFY & RECOVER COMPLETE DIAGRAMS/TABLES CAREFULLY:
1. Question Picture Check:
   - If a cropped question image is attached: does it clearly belong to Question #${qNum} AND show the complete figure/table cleanly? Set "questionImageValid": true if good; otherwise set false and provide "refinedQuestionImageBox": [ymin, xmin, ymax, xmax] (0..1000 on Image 1 full PDF page).
   - If NO cropped question image was attached yet: inspect Image 1 carefully around Question #${qNum} — if Question #${qNum} contains ANY visual diagram, geometric figure, mirror/water image, dice, grid, Venn diagram, clock, graph, table, or pattern, set "questionImageValid": false and ALWAYS provide "refinedQuestionImageBox": [ymin, xmin, ymax, xmax]! If it is purely text-only, keep "refinedQuestionImageBox": [].
2. 4 Option Pictures Check (A, B, C, D):
   - If 4 cropped option images are attached: verify they clearly match Options A, B, C, D in exact order ("optionImagesValid": true).
   - If fewer than 4 option images are attached OR any box is clipped/missing/wrong AND Options A, B, C, D on Image 1 contain visual figures/diagrams/patterns/Venn circles/symbols: set "optionImagesValid": false and ALWAYS extract ALL 4 boxes cleanly into "refinedOptionImageBoxes": [[yminA,xminA,ymaxA,xmaxA], [yminB,xminB,ymaxB,xmaxB], [yminC,xminC,ymaxC,xmaxC], [yminD,xminD,ymaxD,xmaxD]] (0..1000 coordinates on Image 1)!
3. Answer & Class V Explanation Verification:
   - Visually solve the question using the diagram(s) and 4 options, and set "verifiedAnswerIndex" (0, 1, 2, or 3).
   - Provide "verifiedExplanationEn" and "verifiedExplanationAs" following these strict rules:
${CLASS_5_EXPLANATION_PROMPT}

Return strictly valid JSON:
{
  "questionImageValid": boolean,
  "refinedQuestionImageBox": [number, number, number, number],
  "optionImagesValid": boolean,
  "refinedOptionImageBoxes": [[number, number, number, number]],
  "verifiedAnswerIndex": number,
  "verifiedExplanationEn": string,
  "verifiedExplanationAs": string
}`;

    const gwRes = await callUnifiedAi({
      operationName: 'verify-pdf-question-images',
      prompt,
      images,
      responseMimeType: 'application/json',
      maxOutputTokens: 4096,
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          questionImageValid: { type: Type.BOOLEAN },
          refinedQuestionImageBox: { type: Type.ARRAY, items: { type: Type.INTEGER } },
          optionImagesValid: { type: Type.BOOLEAN },
          refinedOptionImageBoxes: {
            type: Type.ARRAY,
            items: { type: Type.ARRAY, items: { type: Type.INTEGER } },
          },
          verifiedAnswerIndex: { type: Type.INTEGER },
          verifiedExplanationEn: { type: Type.STRING },
          verifiedExplanationAs: { type: Type.STRING },
        },
        required: ['questionImageValid', 'optionImagesValid', 'verifiedAnswerIndex'],
      },
    });

    const parsed = extractJsonFromText(gwRes.text || '{}');
    return res.json({ success: true, verified: true, modelUsed: gwRes.modelUsed, ...parsed });
  } catch (err: any) {
    console.warn('Image verification notice:', err.message || err);
    return res.json({
      success: true,
      verified: false,
      questionImageValid: Boolean(req.body?.questionCropBase64),
      optionImagesValid: Array.isArray(req.body?.optionCropsBase64) && req.body.optionCropsBase64.some(Boolean),
      verifiedAnswerIndex: typeof req.body?.answerIndex === 'number' ? req.body.answerIndex : 0,
    });
  }
});

// Restore / Re-attach Reading Comprehension Passage Titles for existing uploaded PDF question groups
app.post('/api/restore-rc-titles', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    const groups = Array.isArray(req.body?.groups) ? req.body.groups : [];
    if (groups.length === 0) {
      return res.json({ success: true, updates: [] });
    }

    if (!isAnyAiProviderReady()) {
      return res.json({
        success: true,
        updates: groups.map((g: any, idx: number) => ({
          groupKey: g.groupKey || `rc_${idx + 1}`,
          passageTitle: `Reading Comprehension Passage ${idx + 1}`,
          passageRange: g.passageRange || '',
        })),
      });
    }

    const summaryPrompt = groups
      .map((g: any, idx: number) => {
        const qsText = (g.questions || [])
          .slice(0, 8)
          .map((q: any) => `Q${q.qNum || ''}: ${q.qEn} (Note: ${(q.eEn || '').slice(0, 140)})`)
          .join('\n  ');
        return `Group ${idx + 1} [key="${g.groupKey}", range="${g.passageRange || ''}"]\n  ${qsText}`;
      })
      .join('\n\n');

    const prompt = `You are helping restore the exact Reading Comprehension Passage Title for exam question groups whose comprehension questions were imported from a PDF without the heading/title.
For EACH group below, generate a crisp, accurate exam-style Reading Comprehension title matching the subject of its questions (format: "Reading Comprehension: <3 to 7 word specific topic title>").
Return strictly JSON: {"titles":[{"groupKey":string,"passageTitle":string,"passageRange":string}]}

${summaryPrompt}`;

    const gwRes = await callUnifiedAi({
      operationName: 'restore-rc-titles',
      prompt,
      responseMimeType: 'application/json',
      maxOutputTokens: 4096,
    });

    const parsed = extractJsonFromText(gwRes.text || '{"titles":[]}');
    const updates = Array.isArray(parsed?.titles) ? parsed.titles : [];
    return res.json({ success: true, updates, modelUsed: gwRes.modelUsed });
  } catch (err: any) {
    console.warn('Error restoring RC titles:', err?.message || err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to restore RC titles' });
  }
});

// Simplify any explanation to ultra-easy Class V (5th standard) child-friendly Assamese & English
app.post('/api/simplify-explanation', async (req, res) => {
  try {
    const { qEn = '', qAs = '', optionsEn = [], answerIndex = 0, currentExplanationEn = '', currentExplanationAs = '' } = req.body;
    if (!isAnyAiProviderReady()) {
      return res.status(503).json({ success: false, retryable: true, error: 'No AI provider is configured/ready' });
    }

    const correctOpt = Array.isArray(optionsEn) ? (optionsEn[answerIndex] || `Option ${String.fromCharCode(65 + answerIndex)}`) : '';
    const prompt = `Rewrite the answer explanation for this exam question so simply that even a Class V (5th standard, 10-year-old) student understands it effortlessly.

${CLASS_5_EXPLANATION_PROMPT}

Question: ${qEn || qAs}
Correct Option (${String.fromCharCode(65 + answerIndex)}): ${correctOpt}
Existing Explanation: ${currentExplanationEn || currentExplanationAs || 'None'}

Return JSON strictly matching:
{
  "explanationEn": string,
  "explanationAs": string
}`;

    const gwRes = await callUnifiedAi({
      operationName: 'simplify-explanation',
      prompt,
      responseMimeType: 'application/json',
      maxOutputTokens: 2048,
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          explanationEn: { type: Type.STRING },
          explanationAs: { type: Type.STRING },
        },
        required: ['explanationEn', 'explanationAs'],
      },
    });

    const parsed = extractJsonFromText(gwRes.text || '{}');
    return res.json({ success: true, modelUsed: gwRes.modelUsed, ...parsed });
  } catch (err: any) {
    console.error('Error simplifying explanation:', err);
    const retryable = isRetryableAiError(err);
    return res.status(retryable ? 503 : 500).json({ success: false, retryable, error: err.message || 'Failed to simplify explanation' });
  }
});

// Batch Answer-Key & Missing-Option Verifier Endpoint:
// Solves EVERY question from first principles, fixes wrong answerIndex, AND replaces/repairs options when the genuine right answer was missing or wrong
app.post('/api/verify-question-answers', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    const items = Array.isArray(req.body?.questions)
      ? req.body.questions
      : Array.isArray(req.body?.items)
        ? req.body.items
        : [];
    if (items.length === 0) {
      return res.json({ success: true, verified: [] });
    }
    if (!isAnyAiProviderReady()) {
      return res.status(503).json({ success: false, retryable: true, error: 'No AI provider is configured/ready' });
    }

    const { verified, modelUsed } = await verifyQuestionsBatchWithAi(items);
    return res.json({ success: true, modelUsed, verified, quota: getAiQuotaSnapshot() });
  } catch (err: any) {
    console.error('Error verifying question answers:', err);
    const dailyQuotaHit = isDailyQuotaExhausted(err);
    const retryable = !dailyQuotaHit && isRetryableAiError(err);
    return res.status(dailyQuotaHit ? 429 : retryable ? 503 : 500).json({
      success: false,
      retryable,
      dailyQuotaExhausted: dailyQuotaHit,
      error: err?.message || 'Failed to verify question answers',
      quota: getAiQuotaSnapshot(),
    });
  }
});

// Dedicated AI Bilingual Explanation endpoint (Assamese with ৰ/ৱ + Easy Class V English + Quick Exam Trick)
app.post('/api/ai-bilingual-explanation', async (req, res) => {
  try {
    const {
      qEn = '',
      qAs = '',
      optionsEn = [],
      optionsAs = [],
      answerIndex = 0,
      topic = 'General',
      category = 'GK',
      currentExplanationEn = '',
      currentExplanationAs = '',
      qPhoto = '',
    } = req.body || {};

    if (!isAnyAiProviderReady()) {
      return res.status(503).json({ success: false, retryable: true, error: 'No AI provider is configured/ready' });
    }

    const optLabels = ['A', 'B', 'C', 'D'];
    const formattedOptions = [0, 1, 2, 3]
      .map((i) => {
        const en = Array.isArray(optionsEn) ? (optionsEn[i] || '') : '';
        const as = Array.isArray(optionsAs) ? (optionsAs[i] || '') : '';
        return `${optLabels[i]}. ${en}${as ? ` / ${as}` : ''}`;
      })
      .join('\n');

    const prompt = `You are a warm, friendly Assam competitive exam teacher (ADRE, Assam Police SI & Constable, Maths, Reasoning, GK, English, Previous Year Papers).
Provide a crystal-clear BILINGUAL explanation (Simple Assamese + Simple English) for the MCQ below.

${CLASS_5_EXPLANATION_PROMPT}

Rules:
- Explain clearly WHY Option ${optLabels[answerIndex] || 'A'} is right, using simple everyday words even a Class V student understands immediately.
- For Assamese ('explanationAs', 'shortcutTipAs'), strictly write natural Assamese script with 'ৰ' and 'ৱ' (NEVER Bengali 'র').
- Also include a short 1-line memory trick or shortcut rule ('shortcutTipEn' & 'shortcutTipAs') to remember the answer fast in the exam hall.

Category: ${category} | Topic: ${topic}
Question (EN): ${qEn || 'See attached image'}
Question (AS): ${qAs || ''}
Options:
${formattedOptions}
Correct Option: ${optLabels[answerIndex] || 'A'}
Existing Notes: ${currentExplanationEn || currentExplanationAs || 'None'}

Return JSON strictly matching:
{
  "explanationEn": string,
  "explanationAs": string,
  "shortcutTipEn": string,
  "shortcutTipAs": string
}`;

    const images: UnifiedAiImagePart[] = [];
    if (typeof qPhoto === 'string' && qPhoto.startsWith('data:image/')) {
      const m = qPhoto.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (m) {
        images.push({ mimeType: m[1], data: m[2] });
      }
    }

    const gwRes = await callUnifiedAi({
      operationName: 'ai-bilingual-explanation',
      prompt,
      images,
      responseMimeType: 'application/json',
      maxOutputTokens: 3072,
      preferBalancedThinking: true,
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          explanationEn: { type: Type.STRING },
          explanationAs: { type: Type.STRING },
          shortcutTipEn: { type: Type.STRING },
          shortcutTipAs: { type: Type.STRING },
        },
        required: ['explanationEn', 'explanationAs', 'shortcutTipEn', 'shortcutTipAs'],
      },
    });

    const parsed = extractJsonFromText(gwRes.text || '{}');
    return res.json({ success: true, modelUsed: gwRes.modelUsed, data: parsed });
  } catch (err: any) {
    console.error('Error generating AI bilingual explanation:', err);
    const retryable = isRetryableAiError(err);
    return res.status(retryable ? 503 : 500).json({
      success: false,
      retryable,
      error: err.message || 'Failed to generate bilingual explanation',
    });
  }
});

// Dedicated Student Performance Analysis AI Coach endpoint (Assamese + English personalized study plan)
app.post('/api/analyze-student-performance', async (req, res) => {
  try {
    const {
      studentName = 'শিক্ষাৰ্থী',
      totalTests = 0,
      overallAccuracy = 0,
      avgScorePercent = 0,
      categoryStats = [],
      weakTopics = [],
      strongTopics = [],
      recentAttempts = [],
    } = req.body || {};

    if (!isAnyAiProviderReady()) {
      return res.status(503).json({ success: false, retryable: true, error: 'No AI provider is configured/ready' });
    }

    const prompt = `You are a supportive Assam Competitive Exam Mentor (Assam Police SI, Constable, ADRE Grade III & IV, Previous Year Papers).
Analyze this student's mock test performance and give an encouraging, practical, bilingual coaching report in Simple English AND natural Assamese (strictly using ৰ and ৱ, NEVER Bengali র).

Student: ${studentName}
Total Mock Tests Taken: ${totalTests}
Overall Accuracy: ${overallAccuracy}%
Average Score %: ${avgScorePercent}%
Category Stats: ${JSON.stringify(categoryStats).slice(0, 1500)}
Strong Topics: ${JSON.stringify(strongTopics).slice(0, 600)}
Weak Topics: ${JSON.stringify(weakTopics).slice(0, 600)}
Recent Attempts: ${JSON.stringify(recentAttempts).slice(0, 1200)}

Instructions:
- Keep sentences short, encouraging, and easy to understand (Class V clarity).
- Identify specific weak subjects/topics and negative marking habits if wrong counts are noticeable.
- Give 3 concrete daily action steps in both English ('actionPlanEn') and Assamese ('actionPlanAs').

Return JSON strictly matching:
{
  "summaryEn": string,
  "summaryAs": string,
  "weakAreasAnalysisEn": string,
  "weakAreasAnalysisAs": string,
  "actionPlanEn": string[],
  "actionPlanAs": string[],
  "recommendedCategory": string
}`;

    const gwRes = await callUnifiedAi({
      operationName: 'analyze-student-performance',
      prompt,
      responseMimeType: 'application/json',
      maxOutputTokens: 4096,
      preferBalancedThinking: true,
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summaryEn: { type: Type.STRING },
          summaryAs: { type: Type.STRING },
          weakAreasAnalysisEn: { type: Type.STRING },
          weakAreasAnalysisAs: { type: Type.STRING },
          actionPlanEn: { type: Type.ARRAY, items: { type: Type.STRING } },
          actionPlanAs: { type: Type.ARRAY, items: { type: Type.STRING } },
          recommendedCategory: { type: Type.STRING },
        },
        required: [
          'summaryEn',
          'summaryAs',
          'weakAreasAnalysisEn',
          'weakAreasAnalysisAs',
          'actionPlanEn',
          'actionPlanAs',
        ],
      },
    });

    const parsed = extractJsonFromText(gwRes.text || '{}');
    return res.json({ success: true, modelUsed: gwRes.modelUsed, data: parsed });
  } catch (err: any) {
    console.error('Error analyzing student performance:', err);
    const retryable = isRetryableAiError(err);
    return res.status(retryable ? 503 : 500).json({
      success: false,
      retryable,
      error: err.message || 'Failed to analyze performance',
    });
  }
});

// =========================================================================
// AUTOMATIC AI DAILY TEST SYSTEM ROUTES (ISOLATED FROM EXISTING DATA)
// =========================================================================
function isValidDailySubject(val: unknown): val is DailyTestSubject {
  return typeof val === 'string' && (DAILY_SUBJECTS as string[]).includes(val);
}

function verifyDailyAdminPin(pin: unknown, req?: express.Request): boolean {
  const store = apiRequestContext.getStore();
  if (store?.isOwnerCookie) return true;
  const activeReq = req || store?.req;
  if (activeReq) {
    const cookies = subService.parseCookies(activeReq.headers.cookie);
    const ownerCandidates = [
      cookies['axom_owner_session'],
      String(activeReq.headers['x-owner-token'] || '').trim(),
    ].filter(Boolean);
    for (const tok of ownerCandidates) {
      const verified = subService.verifySignedTokenPayload<{ isOwner?: boolean; ownerEmail?: string }>(tok);
      if (verified?.isOwner && (!verified.ownerEmail || verified.ownerEmail.toLowerCase() === subService.DEFAULT_OWNER_EMAIL)) {
        return true;
      }
    }
    if (subService.isOwnerPinValid(activeReq.headers['x-admin-pin'])) {
      return true;
    }
  }
  return subService.isOwnerPinValid(pin);
}

app.get('/api/daily-tests', (_req, res) => {
  try {
    const store = readDailyTestsStore();
    const status = getDailyGenerationStatus();
    if (!status.isGenerating && status.completedTests === 0 && isAnyAiProviderReady()) {
      triggerDailyGeneration({ subject: 'all', forceRegenerate: false }).catch(() => {});
    }
    const results = readDailyResults();
    return res.json({
      success: true,
      data: {
        ...store,
        status: getDailyGenerationStatus(),
      },
      results,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load daily tests' });
  }
});

app.get('/api/daily-tests/status', (_req, res) => {
  return res.json({ success: true, status: getDailyGenerationStatus() });
});

app.post('/api/daily-tests/generate', async (req, res) => {
  try {
    const { subject = 'all', testNumber, forceRegenerate = false, addNewTest = false, adminPin } = req.body || {};
    if ((forceRegenerate || addNewTest) && !verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({
        success: false,
        error: 'অনুমতি নাকচ: দৈনিক টেষ্ট পুনঃতৈয়াৰ বা নতুন টেষ্ট যোগ কৰিবলৈ কেৱল Admin-ৰ অনুমতি প্ৰয়োজন।',
      });
    }
    if (subject !== 'all' && !isValidDailySubject(subject)) {
      return res.status(400).json({ success: false, error: 'Invalid daily test subject' });
    }
    const status = await triggerDailyGeneration({
      subject,
      testNumber: typeof testNumber === 'number' ? testNumber : undefined,
      forceRegenerate: Boolean(forceRegenerate),
      addNewTest: Boolean(addNewTest),
    });
    return res.json({ success: true, status });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to trigger daily generation' });
  }
});

app.post('/api/daily-tests/hydrate-cloud', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to sync daily tests to server disk.' });
  }
  try {
    const { cloudTests, deletedTestKeys } = req.body || {};
    const validList: Array<{ subject: DailyTestSubject; testSet: DailyTestSet }> = Array.isArray(cloudTests)
      ? cloudTests
      : [];
    const validDeleted: string[] = Array.isArray(deletedTestKeys) ? deletedTestKeys : [];
    const updated = hydrateDailyTestsFromCloud(validList, validDeleted);
    return res.json({
      success: true,
      data: { ...updated, status: getDailyGenerationStatus() },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Cloud hydration failed' });
  }
});

app.put('/api/daily-tests/question', (req, res) => {
  const { subject, testNumber, questionId, updates, adminPin } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  if (!isValidDailySubject(subject) || typeof testNumber !== 'number' || !questionId || !updates) {
    return res.status(400).json({ success: false, error: 'Missing required edit parameters' });
  }
  const updated = editDailyQuestion({ subject, testNumber, questionId, updates });
  if (!updated) {
    return res.status(404).json({ success: false, error: 'Daily test question not found' });
  }
  return res.json({
    success: true,
    data: { ...updated, status: getDailyGenerationStatus() },
  });
});

app.post('/api/daily-tests/question', async (req, res) => {
  try {
    const { subject, testNumber, manualQuestion, useAi = false, adminPin } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!isValidDailySubject(subject) || typeof testNumber !== 'number') {
      return res.status(400).json({ success: false, error: 'Missing subject or testNumber' });
    }
    const updated = await addOrGenerateSingleDailyQuestion({
      subject,
      testNumber,
      manualQuestion,
      useAi: Boolean(useAi),
    });
    return res.json({
      success: true,
      data: { ...updated, status: getDailyGenerationStatus() },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to add question' });
  }
});

app.delete('/api/daily-tests/question', (req, res) => {
  const { subject, testNumber, questionId, adminPin } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  if (!isValidDailySubject(subject) || typeof testNumber !== 'number' || !questionId) {
    return res.status(400).json({ success: false, error: 'Missing delete parameters' });
  }
  const updated = deleteDailyQuestion({ subject, testNumber, questionId });
  if (!updated) {
    return res.status(404).json({ success: false, error: 'Daily question not found' });
  }
  return res.json({
    success: true,
    data: { ...updated, status: getDailyGenerationStatus() },
  });
});

app.delete('/api/daily-tests/test', (req, res) => {
  const { subject, testNumber, adminPin } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  if (!isValidDailySubject(subject)) {
    return res.status(400).json({ success: false, error: 'Invalid subject' });
  }
  const updated = clearDailyTestOrSubject({
    subject,
    testNumber: typeof testNumber === 'number' ? testNumber : undefined,
  });
  return res.json({
    success: true,
    data: { ...updated, status: getDailyGenerationStatus() },
  });
});

app.get('/api/daily-tests/results', (_req, res) => {
  return res.json({ success: true, results: readDailyResults() });
});

app.post('/api/daily-tests/results', (req, res) => {
  const entry = req.body?.result;
  if (!entry || !isValidDailySubject(entry.subject) || typeof entry.testNumber !== 'number') {
    return res.status(400).json({ success: false, error: 'Invalid daily test result payload' });
  }
  const results = recordDailyTestResult(entry);
  return res.json({ success: true, results });
});

app.delete('/api/daily-tests/results/:id', (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
  if (!verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const id = decodeURIComponent(req.params.id || '');
  const results = deleteDailyTestResult(id);
  return res.json({ success: true, results });
});

// =========================================================================
// ALL ASSAM FREE TEST & LIVE STATE RANKING API ROUTES
// =========================================================================
app.get('/api/free-tests', (_req, res) => {
  try {
    return res.json({
      success: true,
      sets: readFreeTestSets(),
      results: readFreeTestResults(),
      deletedIds: readDeletedFreeTestIds(),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load All Assam Free Tests' });
  }
});

app.post('/api/free-tests/hydrate-cloud', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to sync free tests to server disk.' });
  }
  try {
    const { cloudSets, cloudResults, deletedIds } = req.body || {};
    const merged = hydrateFreeTestsFromCloud(
      Array.isArray(cloudSets) ? cloudSets : [],
      Array.isArray(cloudResults) ? cloudResults : [],
      Array.isArray(deletedIds) ? deletedIds : []
    );
    return res.json({ success: true, ...merged });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Free test cloud hydration failed' });
  }
});

app.post('/api/free-tests/save', (req, res) => {
  try {
    const {
      adminPin,
      testSet,
      existingAction,
      draftTestId,
      testSnapshot,
      publishedSetNumber,
      targetCategory,
      customPaperLabel,
      saveDestination,
    } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!testSet || !isValidFreeTestCategory(testSet.category) || !Array.isArray(testSet.questions)) {
      return res.status(400).json({ success: false, error: 'Valid category and questions array are required.' });
    }
    const savedSet = saveFreeTestSet({
      ...testSet,
      existingAction: existingAction === 'append' ? 'append' : existingAction === 'replace' ? 'replace' : undefined,
    });
    let testsAfter: any[] | undefined;
    if (draftTestId) {
      try {
        if (testSnapshot && typeof testSnapshot === 'object' && Array.isArray(testSnapshot.questions) && testSnapshot.questions.length > 0) {
          const existingList = readAutoMockTests();
          if (!existingList.some((t) => t.id === String(draftTestId))) {
            hydrateAutoMockFromCloud({ tests: [{ ...testSnapshot, id: String(draftTestId) }] });
          }
        }
        updateAutoMockPaperStatus(String(draftTestId), 'published', {
          publishedSetNumber: typeof publishedSetNumber === 'number' ? publishedSetNumber : savedSet.setNumber,
          targetCategory: typeof targetCategory === 'string' ? targetCategory : savedSet.category,
          ...(typeof customPaperLabel === 'string' && customPaperLabel.trim() ? { customPaperLabel: customPaperLabel.trim() } : {}),
          ...(saveDestination && typeof saveDestination === 'object' ? { saveDestination } : {}),
          lastSaveAttemptAt: Date.now(),
        });
        testsAfter = readAutoMockTests();
      } catch {}
    }
    return res.json({
      success: true,
      savedSet,
      sets: readFreeTestSets(),
      ...(testsAfter ? { tests: testsAfter } : {}),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to save Free Test Set' });
  }
});

app.post('/api/free-tests/resequence', (req, res) => {
  try {
    const { adminPin, category } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!isValidFreeTestCategory(category)) {
      return res.status(400).json({ success: false, error: 'Valid Free Test category is required.' });
    }
    const sets = resequenceFreeTestSets(category);
    return res.json({ success: true, sets });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to resequence Free Test Sets' });
  }
});

app.post('/api/free-tests/category-settings', (req, res) => {
  try {
    const { adminPin, category, rules } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!isValidFreeTestCategory(category)) {
      return res.status(400).json({ success: false, error: 'Valid Free Test category is required.' });
    }
    const sets = applyFreeCategoryRules(category, rules || {});
    return res.json({ success: true, sets });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed updating Free Test category rules' });
  }
});

app.put('/api/free-tests/:id/metadata', (req, res) => {
  try {
    const { adminPin, updates } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    const id = decodeURIComponent(req.params.id || '');
    const updated = updateFreeTestMetadata(id, updates || {});
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Free Test Set not found' });
    }
    return res.json({ success: true, updated, sets: readFreeTestSets() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed updating metadata' });
  }
});

app.put('/api/free-tests/:id/question', (req, res) => {
  try {
    const { adminPin, question } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    const id = decodeURIComponent(req.params.id || '');
    if (!question) {
      return res.status(400).json({ success: false, error: 'Question payload required' });
    }
    const updated = upsertFreeTestQuestion(id, question);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Free Test Set not found' });
    }
    return res.json({ success: true, updated, sets: readFreeTestSets() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed saving question' });
  }
});

app.delete('/api/free-tests/:id/question/:qId', (req, res) => {
  try {
    const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
    if (!verifyDailyAdminPin(adminPin, req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    const id = decodeURIComponent(req.params.id || '');
    const qId = decodeURIComponent(req.params.qId || '');
    const updated = deleteFreeTestQuestion(id, qId);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Free Test Set not found' });
    }
    return res.json({ success: true, updated, sets: readFreeTestSets() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed deleting question' });
  }
});

app.post('/api/free-tests/:id/delete-questions', (req, res) => {
  try {
    const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
    if (!verifyDailyAdminPin(adminPin, req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    const id = decodeURIComponent(req.params.id || '');
    const questionIds = Array.isArray(req.body?.questionIds) ? req.body.questionIds : [];
    if (questionIds.length === 0) {
      return res.status(400).json({ success: false, error: 'questionIds array required' });
    }
    const updated = deleteFreeTestQuestionsBatch(id, questionIds);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Free Test Set not found' });
    }
    return res.json({ success: true, updated, sets: readFreeTestSets() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed deleting selected questions' });
  }
});

app.delete('/api/free-tests/:id', (req, res) => {
  try {
    const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
    if (!verifyDailyAdminPin(adminPin, req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    const id = decodeURIComponent(req.params.id || '');
    deleteFreeTestSet(id);
    return res.json({ success: true, sets: readFreeTestSets(), deletedIds: readDeletedFreeTestIds() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed deleting Free Test Set' });
  }
});

app.get('/api/free-tests/results', (req, res) => {
  try {
    const freeTestId = typeof req.query.freeTestId === 'string' ? req.query.freeTestId : '';
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    let list = readFreeTestResults();
    if (freeTestId) list = list.filter((r) => r.freeTestId === freeTestId);
    else if (category) list = list.filter((r) => r.category === category);
    const ranked = freeTestId ? sortFreeResultsForRanking(list) : list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return res.json({ success: true, results: ranked });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed loading free test results' });
  }
});

app.post('/api/free-tests/results', (req, res) => {
  try {
    const entry = req.body?.result;
    if (!entry || !entry.freeTestId || !isValidFreeTestCategory(entry.category) || typeof entry.score !== 'number') {
      return res.status(400).json({ success: false, error: 'Invalid Free Test result payload' });
    }
    const summary = recordFreeTestResult(entry);
    return res.json({ success: true, ...summary, results: readFreeTestResults() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed saving Free Test result' });
  }
});

app.delete('/api/free-tests/results/:id', (req, res) => {
  try {
    const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
    if (!verifyDailyAdminPin(adminPin, req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    const id = decodeURIComponent(req.params.id || '');
    const results = deleteFreeTestResult(id);
    return res.json({ success: true, results });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed deleting result' });
  }
});

// =========================================================================
// AI AUTOMATIC PDF-PATTERN MOCK TEST SYSTEM ROUTES (ISOLATED STORAGE)
// =========================================================================
app.get('/api/auto-mock', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    const access = await subService.verifyPaidTestAccess({
      req,
      deviceId: String(req.headers['x-device-id'] || ''),
      setNumber: 2,
    });
    const rawTests = readAutoMockTests();
    const safeTests = access.authorized
      ? rawTests
      : rawTests.map((t) => {
          const isFreeOrDemo =
            t?.saveDestination?.targetPortal === 'all_assam_free' ||
            (t?.approvedByAdmin === true && Number(t?.publishedSetNumber) === 1);
          if (isFreeOrDemo) return t;
          const qCount = Array.isArray(t.questions) ? t.questions.length : Number(t.savedQuestionCount || 0);
          return {
            ...t,
            savedQuestionCount: qCount,
            questions: [],
            redactedForUnpaidViewer: true,
          };
        });
    return res.json({
      success: true,
      data: {
        patterns: readAutoMockPatterns(),
        tests: safeTests,
        deletedArchive: ownerCheck.isOwner ? readDeletedAutoMockTestsArchive() : [],
        results: readAutoMockResults(),
        status: getAutoMockStatus(),
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load AI mock system' });
  }
});

app.get('/api/auto-mock/status', (_req, res) => {
  return res.json({ success: true, status: getAutoMockStatus() });
});

app.post('/api/auto-mock/analyze-pdf', async (req, res) => {
  try {
    const {
      adminPin,
      fileName = 'demo_exam.pdf',
      extractedText = '',
      pageImagesBase64 = [],
      declaredTotalQuestions,
      customName,
      targetCategory,
      customCommand,
      uploadedQuestionsDigest,
      autoGenerateCount = 0,
    } = req.body || {};

    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({
        success: false,
        error: 'অনুমতি নাকচ: PDF বিশ্লেষণ ও নতুন মক টেষ্ট তৈয়াৰ কৰিবলৈ Admin PIN প্ৰয়োজন।',
      });
    }

    if (!extractedText && (!Array.isArray(pageImagesBase64) || pageImagesBase64.length === 0)) {
      return res.status(400).json({
        success: false,
        error: 'PDF ৰ পাঠ্য বা পৃষ্ঠাৰ ছবি পোৱা নগ’ল। অনুগ্ৰহ কৰি পুনৰ চেষ্টা কৰক।',
      });
    }

    const pattern = await analyzePdfPatternWithAi({
      fileName,
      extractedText,
      pageImagesBase64,
      declaredTotalQuestions: declaredTotalQuestions ? Number(declaredTotalQuestions) : undefined,
      customName: customName ? String(customName) : undefined,
      targetCategory: targetCategory ? String(targetCategory) : undefined,
      customCommand: typeof customCommand === 'string' ? customCommand : undefined,
      uploadedQuestionsDigest: Array.isArray(uploadedQuestionsDigest) ? uploadedQuestionsDigest : undefined,
    });

    let status = getAutoMockStatus();
    const countToGen = Number(autoGenerateCount) > 0 ? 1 : 0;
    if (countToGen > 0) {
      status = await triggerAutoMockSequentialGeneration(pattern.id, 1, typeof customCommand === 'string' ? customCommand : undefined);
    }

    return res.json({
      success: true,
      pattern,
      status,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status,
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'PDF pattern analysis failed',
    });
  }
});

app.post('/api/auto-mock/register-uploaded-paper', async (req, res) => {
  try {
    const {
      adminPin,
      patternId,
      questions,
      title,
      targetCategory,
      publishedSetNumber,
      customCommand,
      autoGenerateNextCount = 0,
    } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!patternId || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ success: false, error: 'Missing patternId or extracted questions' });
    }
    const { pattern, testPaper } = await registerUploadedPdfCompletePaper({
      patternId: String(patternId),
      questions,
      title: title ? String(title) : undefined,
      targetCategory: targetCategory ? String(targetCategory) : undefined,
      publishedSetNumber: typeof publishedSetNumber === 'number' ? publishedSetNumber : undefined,
    });
    let status = getAutoMockStatus();
    const countToGen = Number(autoGenerateNextCount) > 0 ? 1 : 0;
    if (countToGen > 0) {
      status = await triggerAutoMockSequentialGeneration(
        pattern.id,
        1,
        typeof customCommand === 'string' ? customCommand : undefined
      );
    }
    return res.json({
      success: true,
      pattern,
      testPaper,
      status,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to register uploaded PDF paper' });
  }
});

app.post('/api/auto-mock/analyze-demo-paper', async (req, res) => {
  try {
    const {
      adminPin,
      category,
      categoryLabel,
      setNumber,
      setTitle,
      timeMinutes,
      positiveMarks,
      negativeMarks,
      questions,
      customCommand,
      patternId,
    } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!category || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ success: false, error: 'Demo paper questions are required for analysis.' });
    }
    const pattern = await analyzeDemoPaperMasterTemplate({
      category: String(category),
      categoryLabel: String(categoryLabel || category),
      setNumber: typeof setNumber === 'number' ? setNumber : 1,
      setTitle: setTitle ? String(setTitle) : undefined,
      timeMinutes: timeMinutes ? Number(timeMinutes) : undefined,
      positiveMarks: positiveMarks ? Number(positiveMarks) : undefined,
      negativeMarks: typeof negativeMarks === 'number' ? negativeMarks : undefined,
      questions,
      customCommand: typeof customCommand === 'string' ? customCommand : undefined,
      patternId: typeof patternId === 'string' ? patternId : undefined,
    });
    return res.json({
      success: true,
      pattern,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: getAutoMockStatus(),
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Demo paper analysis failed' });
  }
});

app.post('/api/auto-mock/approve-draft', (req, res) => {
  const {
    adminPin,
    testId,
    publishedSetNumber,
    targetCategory,
    customPaperLabel,
    saveDestination,
    allowSaveWithWarnings,
    testSnapshot,
    patternSnapshot,
  } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  try {
    const updated = approveDraftAutoMockTest(
      String(testId || ''),
      Number(publishedSetNumber) || 1,
      targetCategory,
      {
        ...(typeof customPaperLabel === 'string' && customPaperLabel.trim() ? { customPaperLabel: customPaperLabel.trim() } : {}),
        ...(saveDestination && typeof saveDestination === 'object' ? { saveDestination } : {}),
        ...(allowSaveWithWarnings !== undefined ? { allowSaveWithWarnings: Boolean(allowSaveWithWarnings) } : {}),
        ...(testSnapshot && typeof testSnapshot === 'object' ? { testSnapshot } : {}),
        ...(patternSnapshot && typeof patternSnapshot === 'object' ? { patternSnapshot } : {}),
      }
    );
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Draft test paper not found' });
    }
    return res.json({
      success: true,
      testPaper: updated,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: getAutoMockStatus(),
      },
    });
  } catch (err: any) {
    if (err?.code === 'TEST_OP_IN_FLIGHT') {
      return res.status(409).json({
        success: false,
        inFlightConflict: true,
        error: err.message || 'Another operation is already running on this draft paper. Please wait.',
      });
    }
    const errMsg = err?.message || 'Verification FAIL — cannot approve draft until fixed.';
    const failedPaper = updateAutoMockPaperStatus(String(testId || ''), 'save_failed', {
      publishedSetNumber: typeof publishedSetNumber === 'number' ? publishedSetNumber : undefined,
      targetCategory: typeof targetCategory === 'string' ? targetCategory : undefined,
      ...(typeof customPaperLabel === 'string' && customPaperLabel.trim()
        ? { customPaperLabel: customPaperLabel.trim() }
        : {}),
      ...(saveDestination && typeof saveDestination === 'object' ? { saveDestination } : {}),
      saveError: errMsg,
      lastSaveAttemptAt: Date.now(),
    });
    return res.status(400).json({
      success: false,
      validationFailed: true,
      testPaper: failedPaper || undefined,
      error: errMsg,
    });
  }
});

app.post('/api/auto-mock/mark-published', (req, res) => {
  const { adminPin, testId, publishedSetNumber, targetCategory } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const updated = markAutoMockTestPublished(String(testId || ''), Number(publishedSetNumber) || 1, targetCategory);
  if (!updated) {
    return res.status(404).json({ success: false, error: 'Test paper not found' });
  }
  return res.json({ success: true, testPaper: updated });
});

app.post('/api/auto-mock/generate-for-category', async (req, res) => {
  try {
    const {
      adminPin,
      category,
      categoryLabel,
      targetQuestionsCount = 25,
      forceTargetCount = false,
      useCustomBlueprint = false,
      customTitle,
      customPaperLabel,
      saveDestination,
      questionOrderMode,
      difficultyLevel,
      difficultyLabel,
      timeMinutes = 30,
      positiveMarks = 1,
      negativeMarks = 0.25,
      sampleQuestions = [],
      topicSummary = [],
      subjectMarks,
      passagePlans,
      totalMaxMarks,
      tetConfig,
      patternId,
      forceNewPattern = false,
      customCommand,
      existingSetCount,
    } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!category || typeof category !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing category' });
    }
    const safeOrderMode =
      questionOrderMode === 'mix' ? 'mix' : questionOrderMode === 'serial' ? 'serial' : undefined;
    // Strictly generate ONE paper per individual Admin permission
    const result = await generateTestFromCategorySeed({
      category,
      categoryLabel: String(categoryLabel || category),
      targetQuestionsCount: Number(targetQuestionsCount) || 25,
      forceTargetCount: Boolean(forceTargetCount),
      useCustomBlueprint: Boolean(useCustomBlueprint),
      customTitle: typeof customTitle === 'string' ? customTitle : undefined,
      customPaperLabel: typeof customPaperLabel === 'string' ? customPaperLabel : undefined,
      saveDestination: saveDestination && typeof saveDestination === 'object' ? saveDestination : undefined,
      questionOrderMode: safeOrderMode,
      difficultyLevel: typeof difficultyLevel === 'number' ? difficultyLevel : undefined,
      difficultyLabel: typeof difficultyLabel === 'string' ? difficultyLabel : undefined,
      timeMinutes: Number(timeMinutes) || 30,
      positiveMarks: Number(positiveMarks) || 1,
      negativeMarks: Number(negativeMarks) || 0,
      sampleQuestions: Array.isArray(sampleQuestions) ? sampleQuestions : [],
      topicSummary: Array.isArray(topicSummary) ? topicSummary : [],
      subjectMarks: subjectMarks && typeof subjectMarks === 'object' ? subjectMarks : undefined,
      passagePlans: Array.isArray(passagePlans) ? passagePlans : undefined,
      totalMaxMarks: typeof totalMaxMarks === 'number' ? totalMaxMarks : undefined,
      tetConfig: tetConfig && typeof tetConfig === 'object' ? tetConfig : undefined,
      patternId: typeof patternId === 'string' ? patternId : undefined,
      forceNewPattern: Boolean(forceNewPattern),
      count: 1,
      customCommand: typeof customCommand === 'string' ? customCommand : undefined,
      existingSetCount: typeof existingSetCount === 'number' ? existingSetCount : undefined,
    });
    return res.json({
      success: true,
      pattern: result.pattern,
      status: result.status,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: result.status,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Category AI generation failed' });
  }
});

app.post('/api/auto-mock/resume-test', async (req, res) => {
  try {
    const { adminPin, testId, customCommand, forceRetry, patternSnapshot, testSnapshot, sampleQuestions } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!testId || typeof testId !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing paused testId' });
    }
    const result = await resumePausedAutoMockTest({
      testId: testId.trim(),
      customCommand: typeof customCommand === 'string' ? customCommand : undefined,
      forceRetry: Boolean(forceRetry),
      patternSnapshot: patternSnapshot && typeof patternSnapshot === 'object' ? patternSnapshot : undefined,
      testSnapshot: testSnapshot && typeof testSnapshot === 'object' ? testSnapshot : undefined,
      sampleQuestions: Array.isArray(sampleQuestions) ? sampleQuestions : undefined,
    });
    return res.json({
      success: true,
      pattern: result.pattern,
      testPaper: result.testPaper,
      status: result.status,
      repairedLocally: Boolean(result.repairedLocally),
      needsTargetedRepair: Boolean(result.needsTargetedRepair),
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: result.status,
      },
    });
  } catch (err: any) {
    const statusCode = err?.code === 'TEST_OP_IN_FLIGHT' ? 409 : 500;
    return res.status(statusCode).json({ success: false, error: err?.message || 'Failed to resume paused draft' });
  }
});

app.post('/api/auto-mock/analyze-partial', (req, res) => {
  try {
    const {
      adminPin,
      testId,
      testSnapshot,
      patternSnapshot,
      category,
      setNumber,
      targetPortal,
      targetQuestionCount,
      setTitle,
      existingQuestions,
    } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    const analysis = analyzePartialPaperForResume({
      ...(typeof testId === 'string' && testId.trim() ? { testId: testId.trim() } : {}),
      ...(testSnapshot && typeof testSnapshot === 'object' ? { testSnapshot } : {}),
      ...(patternSnapshot && typeof patternSnapshot === 'object' ? { patternSnapshot } : {}),
      ...(typeof category === 'string' && category.trim() ? { category: category.trim() } : {}),
      ...(typeof setNumber === 'number' ? { setNumber } : {}),
      ...(targetPortal === 'all_assam_free' ? { targetPortal: 'all_assam_free' } : { targetPortal: 'subscription' }),
      ...(typeof targetQuestionCount === 'number' ? { targetQuestionCount } : {}),
      ...(typeof setTitle === 'string' ? { setTitle } : {}),
      ...(Array.isArray(existingQuestions) ? { existingQuestions } : {}),
    });
    return res.json({ success: true, analysis });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to analyze partial paper' });
  }
});

app.post('/api/auto-mock/resume-from-set', async (req, res) => {
  try {
    const {
      adminPin,
      category,
      setNumber,
      targetPortal,
      targetQuestionCount,
      setTitle,
      timeMinutes,
      positiveMarks,
      negativeMarks,
      difficultyLevel,
      questionOrderMode,
      customCommand,
      existingQuestions,
      sampleQuestions,
      topicBreakdownOverride,
    } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!category || typeof category !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing category' });
    }
    const result = await resumeFromPartialSetOrDraft({
      category: category.trim(),
      setNumber: Number(setNumber) || 1,
      targetPortal: targetPortal === 'all_assam_free' ? 'all_assam_free' : 'subscription',
      ...(typeof targetQuestionCount === 'number' ? { targetQuestionCount } : {}),
      ...(typeof setTitle === 'string' ? { setTitle } : {}),
      ...(typeof timeMinutes === 'number' ? { timeMinutes } : {}),
      ...(typeof positiveMarks === 'number' ? { positiveMarks } : {}),
      ...(typeof negativeMarks === 'number' ? { negativeMarks } : {}),
      ...(typeof difficultyLevel === 'number' ? { difficultyLevel } : {}),
      ...(questionOrderMode === 'mix' || questionOrderMode === 'serial' ? { questionOrderMode } : {}),
      ...(typeof customCommand === 'string' ? { customCommand } : {}),
      ...(Array.isArray(existingQuestions) ? { existingQuestions } : {}),
      ...(Array.isArray(sampleQuestions) ? { sampleQuestions } : {}),
      ...(Array.isArray(topicBreakdownOverride) ? { topicBreakdownOverride } : {}),
    });
    return res.json({
      success: true,
      pattern: result.pattern,
      testPaper: result.testPaper,
      status: result.status,
      analysis: result.analysis,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: result.status,
      },
    });
  } catch (err: any) {
    const statusCode = err?.code === 'TEST_OP_IN_FLIGHT' ? 409 : 500;
    return res.status(statusCode).json({ success: false, error: err?.message || 'Failed to resume partial set' });
  }
});

app.post('/api/auto-mock/regenerate-paper', async (req, res) => {
  try {
    const {
      adminPin,
      testId,
      mode = 'missing_only',
      targetSlotKey,
      questionIds,
      customCommand,
      difficultyLevel,
      difficultyLabel,
      questionOrderMode,
      patternSnapshot,
      testSnapshot,
      sampleQuestions,
    } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!testId || typeof testId !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing testId for regeneration' });
    }
    const validModes = ['full', 'missing_only', 'selected', 'verify_and_fix', 'repair_topic'];
    const safeMode = validModes.includes(String(mode)) ? (String(mode) as any) : 'missing_only';
    const result = await regenerateAutoMockPaper({
      testId: testId.trim(),
      mode: safeMode,
      ...(typeof targetSlotKey === 'string' && targetSlotKey.trim() ? { targetSlotKey: targetSlotKey.trim() } : {}),
      questionIds: Array.isArray(questionIds) ? questionIds.map(String) : undefined,
      customCommand: typeof customCommand === 'string' ? customCommand : undefined,
      difficultyLevel: typeof difficultyLevel === 'number' ? difficultyLevel : undefined,
      difficultyLabel: typeof difficultyLabel === 'string' ? difficultyLabel : undefined,
      questionOrderMode: questionOrderMode === 'mix' ? 'mix' : questionOrderMode === 'serial' ? 'serial' : undefined,
      patternSnapshot: patternSnapshot && typeof patternSnapshot === 'object' ? patternSnapshot : undefined,
      testSnapshot: testSnapshot && typeof testSnapshot === 'object' ? testSnapshot : undefined,
      sampleQuestions: Array.isArray(sampleQuestions) ? sampleQuestions : undefined,
    });
    return res.json({
      success: true,
      pattern: result.pattern,
      testPaper: result.testPaper,
      status: result.status,
      repairedLocally: result.repairedLocally,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: result.status,
      },
    });
  } catch (err: any) {
    const statusCode = err?.code === 'TEST_OP_IN_FLIGHT' ? 409 : 500;
    return res.status(statusCode).json({ success: false, error: err?.message || 'Failed to regenerate paper' });
  }
});

app.post('/api/auto-mock/verify-and-fix', async (req, res) => {
  try {
    const {
      adminPin,
      testId,
      autoFix = false,
      customCommand,
      difficultyLevel,
      questionOrderMode,
      patternSnapshot,
      testSnapshot,
      sampleQuestions,
    } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!testId || typeof testId !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing testId' });
    }

    if (autoFix) {
      const result = await regenerateAutoMockPaper({
        testId: testId.trim(),
        mode: 'verify_and_fix',
        customCommand: typeof customCommand === 'string' ? customCommand : undefined,
        difficultyLevel: typeof difficultyLevel === 'number' ? difficultyLevel : undefined,
        questionOrderMode: questionOrderMode === 'mix' ? 'mix' : questionOrderMode === 'serial' ? 'serial' : undefined,
        patternSnapshot: patternSnapshot && typeof patternSnapshot === 'object' ? patternSnapshot : undefined,
        testSnapshot: testSnapshot && typeof testSnapshot === 'object' ? testSnapshot : undefined,
        sampleQuestions: Array.isArray(sampleQuestions) ? sampleQuestions : undefined,
      });
      return res.json({
        success: true,
        pattern: result.pattern,
        testPaper: result.testPaper,
        validationReport: result.testPaper.qualityValidationReport,
        status: result.status,
        repairedLocally: result.repairedLocally,
        data: {
          patterns: readAutoMockPatterns(),
          tests: readAutoMockTests(),
          results: readAutoMockResults(),
          status: result.status,
        },
      });
    }

    const allTests = readAutoMockTests();
    const targetPaper = allTests.find((t) => t.id === testId.trim()) || (testSnapshot?.id === testId.trim() ? testSnapshot : null);
    if (!targetPaper) {
      return res.status(404).json({ success: false, error: 'Draft test paper not found' });
    }
    const pat = readAutoMockPatterns().find((p) => p.id === targetPaper.patternId) || patternSnapshot || null;
    const ver = runFinalPaperVerificationStage(targetPaper, pat, {
      allowDeterministicRepair: false,
      previousCheckpoint: targetPaper.failureCheckpoint,
    });
    return res.json({
      success: true,
      testPaper: ver.paper,
      validationReport: ver.report,
      status: getAutoMockStatus(),
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: getAutoMockStatus(),
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Verification failed' });
  }
});

app.put('/api/auto-mock/pattern/:id', (req, res) => {
  const { adminPin, updates } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const updated = updateAutoMockPattern(decodeURIComponent(req.params.id || ''), updates || {});
  if (!updated) {
    return res.status(404).json({ success: false, error: 'Pattern not found' });
  }
  return res.json({
    success: true,
    pattern: updated,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.post('/api/auto-mock/generate-next', async (req, res) => {
  try {
    const { adminPin, patternId, customCommand, questionOrderMode } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!patternId || typeof patternId !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing patternId' });
    }
    const safeOrderMode =
      questionOrderMode === 'mix' ? 'mix' : questionOrderMode === 'serial' ? 'serial' : undefined;
    const status = await triggerAutoMockSequentialGeneration(
      patternId,
      1,
      typeof customCommand === 'string' ? customCommand : undefined,
      undefined,
      safeOrderMode
    );
    return res.json({ success: true, status });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Generation failed' });
  }
});

app.put('/api/auto-mock/question', (req, res) => {
  const { adminPin, testId, questionId, updates } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  if (!testId || !questionId || !updates) {
    return res.status(400).json({ success: false, error: 'Missing required edit parameters' });
  }
  const updatedTest = editAutoMockQuestion(testId, questionId, updates);
  if (!updatedTest) {
    return res.status(404).json({ success: false, error: 'Question not found' });
  }
  return res.json({
    success: true,
    updatedTest,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.post('/api/auto-mock/question', (req, res) => {
  const { adminPin, testId, question } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  if (!testId || !question || (!question.qEn && !question.qAs && !question.qPhoto)) {
    return res.status(400).json({ success: false, error: 'Missing testId or question content' });
  }
  const added = addAutoMockQuestion(String(testId), question);
  if (!added) {
    return res.status(404).json({ success: false, error: 'Test paper not found' });
  }
  const { testPaper, question: createdQ } = added;

  let publishedQuestion: any = null;
  if (
    testPaper.approvedByAdmin &&
    testPaper.isDraft !== true &&
    testPaper.targetCategory &&
    typeof testPaper.publishedSetNumber === 'number'
  ) {
    const cat = String(testPaper.targetCategory);
    const setNum = Math.floor(testPaper.publishedSetNumber);
    const currentDb = readQuestionsFromDisk();
    const list: any[] = Array.isArray(currentDb[cat]) ? [...currentDb[cat]] : [];
    const mapped = {
      id: createdQ.id,
      category: cat,
      testSetNumber: setNum,
      sourceAutoMockTestId: testPaper.id,
      ownerSetKey: `${cat}::set::${setNum}`,
      qNum: createdQ.qNum,
      topic: createdQ.topic || 'General',
      examSource: `${testPaper.patternName} (${testPaper.difficultyLabel})`,
      qEn: createdQ.qEn,
      qAs: createdQ.qAs || '',
      oEn: [...(createdQ.oEn || [])],
      oAs: [...(createdQ.oAs || ['', '', '', ''])],
      a: createdQ.a,
      eEn: createdQ.eEn || '',
      eAs: createdQ.eAs || '',
      ...(createdQ.qPhoto ? { qPhoto: createdQ.qPhoto } : {}),
      ...(createdQ.oPhoto ? { oPhoto: createdQ.oPhoto } : {}),
      ...(createdQ.aPhoto ? { aPhoto: createdQ.aPhoto } : {}),
      ...(typeof createdQ.marks === 'number' ? { marks: createdQ.marks } : {}),
      ...(typeof createdQ.negativeMarks === 'number' ? { negativeMarks: createdQ.negativeMarks } : {}),
      ...(createdQ.hasCustomMarks ? { hasCustomMarks: true } : {}),
      createdAt: createdQ.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    list.push(mapped);
    currentDb[cat] = list;
    saveQuestionsToDisk(currentDb);
    publishedQuestion = mapped;
  }

  return res.json({
    success: true,
    updatedTest: testPaper,
    question: createdQ,
    ...(publishedQuestion ? { publishedQuestion } : {}),
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.delete('/api/auto-mock/question', (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'] || req.query?.adminPin;
  const testId = req.body?.testId || req.query?.testId;
  const questionId = req.body?.questionId || req.query?.questionId;
  const questionIdsRaw = req.body?.questionIds;
  if (!verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const targetIds: string[] = Array.isArray(questionIdsRaw)
    ? questionIdsRaw.map((x: any) => String(x || '').trim()).filter(Boolean)
    : questionId
      ? [String(questionId).trim()]
      : [];
  if (!testId || targetIds.length === 0) {
    return res.status(400).json({ success: false, error: 'Missing testId or questionId(s)' });
  }

  const currentDb = readQuestionsFromDisk();
  const idSet = new Set(targetIds);
  const deletedItemsMeta: Array<{ id?: string; sourceAutoMockTestId?: string; qEn?: string; qAs?: string }> = [];
  for (const cat of Object.keys(currentDb)) {
    if (!Array.isArray(currentDb[cat])) continue;
    for (const q of currentDb[cat]) {
      if (q && idSet.has(q.id)) {
        deletedItemsMeta.push({
          id: q.id,
          sourceAutoMockTestId: q.sourceAutoMockTestId,
          qEn: q.qEn,
          qAs: q.qAs,
        });
      }
    }
  }

  const delRes = deleteAutoMockQuestions(String(testId), targetIds, deletedItemsMeta);
  if (!delRes) {
    return res.status(404).json({ success: false, error: 'Test paper not found' });
  }

  const allPurgedIds = Array.from(new Set([...targetIds, ...(delRes.purgedIds || [])]));
  const purgeSet = new Set(allPurgedIds);
  let dbChanged = false;
  for (const cat of Object.keys(currentDb)) {
    if (!Array.isArray(currentDb[cat])) continue;
    const prevLen = currentDb[cat].length;
    currentDb[cat] = currentDb[cat].filter((q: any) => !q || !purgeSet.has(q.id));
    if (currentDb[cat].length !== prevLen) dbChanged = true;
  }
  if (dbChanged || allPurgedIds.length > 0) {
    appendDeletedIdsToDisk(allPurgedIds);
    if (dbChanged) {
      saveQuestionsToDisk(currentDb, true);
      purgeDeletedIdsFromServerBackups(purgeSet, currentDb);
    }
  }

  return res.json({
    success: true,
    updatedTest: delRes.testPaper,
    deletedCount: delRes.deletedCount,
    purgedIds: allPurgedIds,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.put('/api/auto-mock/passage', (req, res) => {
  const { adminPin, testId, passageId, updates } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  if (!testId || !passageId || !updates) {
    return res.status(400).json({ success: false, error: 'Missing testId, passageId or updates' });
  }
  const updatedTest = updateAutoMockPassage(String(testId), String(passageId), updates);
  if (!updatedTest) {
    return res.status(404).json({ success: false, error: 'Passage or test paper not found' });
  }
  return res.json({
    success: true,
    updatedTest,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.post('/api/auto-mock/passage', async (req, res) => {
  try {
    const { adminPin, testId, ...passagePayload } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!testId) {
      return res.status(400).json({ success: false, error: 'Missing testId' });
    }
    const updatedTest = await addAutoMockPassage(String(testId), passagePayload);
    if (!updatedTest) {
      return res.status(404).json({ success: false, error: 'Test paper not found' });
    }
    return res.json({
      success: true,
      updatedTest,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: getAutoMockStatus(),
      },
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Failed to add reading passage' });
  }
});

app.delete('/api/auto-mock/passage', (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'] || req.query?.adminPin;
  const testId = req.body?.testId || req.query?.testId;
  const passageId = req.body?.passageId || req.query?.passageId;
  if (!verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  if (!testId || !passageId) {
    return res.status(400).json({ success: false, error: 'Missing testId or passageId' });
  }
  const updatedTest = deleteAutoMockPassage(String(testId), String(passageId));
  if (!updatedTest) {
    return res.status(404).json({ success: false, error: 'Passage or test paper not found' });
  }
  return res.json({
    success: true,
    updatedTest,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.post('/api/auto-mock/paper-status', (req, res) => {
  const {
    adminPin,
    testId,
    paperStatus,
    publishedSetNumber,
    targetCategory,
    title,
    customPaperLabel,
    saveDestination,
    saveError,
    lastSaveAttemptAt,
  } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const validStatuses = [
    'draft',
    'generating',
    'paused',
    'completed',
    'preview',
    'save_failed',
    'approved',
    'published',
    'unpublished',
    'archived',
  ];
  if (!testId || !validStatuses.includes(String(paperStatus || ''))) {
    return res.status(400).json({ success: false, error: 'Invalid testId or paperStatus' });
  }
  const updatedTest = updateAutoMockPaperStatus(String(testId), paperStatus, {
    publishedSetNumber: typeof publishedSetNumber === 'number' ? publishedSetNumber : undefined,
    targetCategory: typeof targetCategory === 'string' ? targetCategory : undefined,
    ...(typeof title === 'string' && title.trim() ? { title: title.trim() } : {}),
    ...(typeof customPaperLabel === 'string' ? { customPaperLabel } : {}),
    ...(saveDestination && typeof saveDestination === 'object' ? { saveDestination } : {}),
    ...(typeof saveError === 'string' ? { saveError } : {}),
    ...(typeof lastSaveAttemptAt === 'number' ? { lastSaveAttemptAt } : {}),
  });
  if (!updatedTest) {
    return res.status(404).json({ success: false, error: 'Test paper not found' });
  }
  return res.json({
    success: true,
    testPaper: updatedTest,
    updatedTest,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.put('/api/auto-mock/test/:id/metadata', (req, res) => {
  const {
    adminPin,
    title,
    customPaperLabel,
    publishedSetNumber,
    targetCategory,
    targetQuestionCount,
    timeMinutes,
    positiveMarks,
    negativeMarks,
    saveDestination,
  } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const testId = decodeURIComponent(req.params.id || '').trim();
  if (!testId) {
    return res.status(400).json({ success: false, error: 'Missing testId' });
  }
  const updatedTest = updateAutoMockTestMetadata(testId, {
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof customPaperLabel === 'string' ? { customPaperLabel } : {}),
    ...(typeof publishedSetNumber === 'number' ? { publishedSetNumber } : {}),
    ...(typeof targetCategory === 'string' ? { targetCategory } : {}),
    ...(typeof targetQuestionCount === 'number' ? { targetQuestionCount } : {}),
    ...(typeof timeMinutes === 'number' ? { timeMinutes } : {}),
    ...(typeof positiveMarks === 'number' ? { positiveMarks } : {}),
    ...(typeof negativeMarks === 'number' ? { negativeMarks } : {}),
    ...(saveDestination && typeof saveDestination === 'object' ? { saveDestination } : {}),
  });
  if (!updatedTest) {
    return res.status(404).json({ success: false, error: 'Test paper not found' });
  }
  return res.json({
    success: true,
    testPaper: updatedTest,
    updatedTest,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.post('/api/auto-mock/revise-questions', async (req, res) => {
  try {
    const { adminPin, category, categoryLabel, command, questions, testId, patternId, avoidSamples } = req.body || {};
    if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    if (!command || typeof command !== 'string' || !command.trim()) {
      return res.status(400).json({ success: false, error: 'Missing AI modification command' });
    }
    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ success: false, error: 'No questions selected to revise' });
    }
    const result = await reviseQuestionsWithAi({
      category: String(category || 'GK'),
      categoryLabel: String(categoryLabel || category || 'GK'),
      command: command.trim(),
      questions,
      testId: typeof testId === 'string' && testId.trim() ? testId.trim() : undefined,
      patternId: typeof patternId === 'string' && patternId.trim() ? patternId.trim() : undefined,
      avoidSamples: Array.isArray(avoidSamples) ? avoidSamples : undefined,
    });
    return res.json({
      success: true,
      revisedQuestions: result.revisedQuestions,
      updatedTest: result.updatedTest,
      data: {
        patterns: readAutoMockPatterns(),
        tests: readAutoMockTests(),
        results: readAutoMockResults(),
        status: getAutoMockStatus(),
      },
    });
  } catch (err: any) {
    const statusCode = err?.status === 429 || err?.dailyQuotaExhausted ? 429 : 500;
    return res.status(statusCode).json({
      success: false,
      error: err?.message || 'AI question modification failed',
      dailyQuotaExhausted: Boolean(err?.dailyQuotaExhausted),
    });
  }
});

app.delete('/api/auto-mock/test/:id', (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
  if (!verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const archivedExclusiveQuestions = Array.isArray(req.body?.archivedExclusiveQuestions)
    ? req.body.archivedExclusiveQuestions
    : undefined;
  const archivedSetConfig =
    req.body?.archivedSetConfig && typeof req.body.archivedSetConfig === 'object'
      ? req.body.archivedSetConfig
      : undefined;
  const ok = deleteAutoMockTest(
    decodeURIComponent(req.params.id || ''),
    archivedExclusiveQuestions,
    archivedSetConfig
  );
  if (!ok) {
    return res.status(404).json({ success: false, error: 'Test paper not found' });
  }
  return res.json({
    success: true,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      deletedArchive: readDeletedAutoMockTestsArchive(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.post('/api/auto-mock/archive-set', (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
  if (!verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const bundle = req.body?.archiveBundle;
  if (!bundle || typeof bundle !== 'object' || !bundle.id) {
    return res.status(400).json({ success: false, error: 'Invalid archive bundle' });
  }
  const archived = archiveDeletedSetOnDisk(bundle);
  if (!archived) {
    return res.status(400).json({ success: false, error: 'Unable to archive set bundle' });
  }
  return res.json({
    success: true,
    archived,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      deletedArchive: readDeletedAutoMockTestsArchive(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.post('/api/auto-mock/restore-test', (req, res) => {
  const { adminPin, testId, testPaper } = req.body || {};
  if (!verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const restored = restoreAutoMockTestOnDisk(testPaper && testPaper.id ? testPaper : String(testId || ''));
  if (!restored) {
    return res.status(404).json({ success: false, error: 'Archived or recoverable test paper not found' });
  }
  const archivedQs = Array.isArray((restored as any).archivedExclusiveQuestions)
    ? ((restored as any).archivedExclusiveQuestions as any[])
    : [];
  if (archivedQs.length > 0) {
    const restoredIds = archivedQs.map((q: any) => String(q?.id || '')).filter(Boolean);
    removeDeletedIdsFromDisk(restoredIds);
    const currentDb = readQuestionsFromDisk();
    const targetCat = String(restored.targetCategory || archivedQs[0]?.category || '').trim();
    if (targetCat) {
      const existingList = Array.isArray(currentDb[targetCat]) ? [...currentDb[targetCat]] : [];
      const existingIds = new Set(existingList.map((q: any) => q?.id).filter(Boolean));
      for (const rq of archivedQs) {
        if (rq && rq.id && !existingIds.has(rq.id)) {
          existingList.push(rq);
          existingIds.add(rq.id);
        }
      }
      currentDb[targetCat] = existingList;
      saveQuestionsToDisk(currentDb, true);
    }
  }
  return res.json({
    success: true,
    restored,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      deletedArchive: readDeletedAutoMockTestsArchive(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.delete('/api/auto-mock/pattern/:id', (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
  if (!verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const resDel = deleteAutoMockPatternAndTests(decodeURIComponent(req.params.id || ''));
  return res.json({
    success: true,
    deletedTests: resDel.deletedTests,
    data: {
      patterns: readAutoMockPatterns(),
      tests: readAutoMockTests(),
      results: readAutoMockResults(),
      status: getAutoMockStatus(),
    },
  });
});

app.post('/api/auto-mock/results', (req, res) => {
  const entry = req.body?.result;
  if (!entry || !entry.patternId || !entry.testId || typeof entry.testNumber !== 'number') {
    return res.status(400).json({ success: false, error: 'Invalid result payload' });
  }
  const results = recordAutoMockResult(entry);
  return res.json({ success: true, results });
});

app.delete('/api/auto-mock/results/:id', (req, res) => {
  const adminPin = req.body?.adminPin || req.headers['x-admin-pin'];
  if (!verifyDailyAdminPin(adminPin, req)) {
    return res.status(403).json({ success: false, error: 'Admin authorization required' });
  }
  const results = deleteAutoMockResult(decodeURIComponent(req.params.id || ''));
  return res.json({ success: true, results });
});

app.post('/api/auto-mock/hydrate-cloud', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
    return res.status(403).json({ success: false, error: 'Owner authorization required to sync mock papers to server disk.' });
  }
  try {
    const { patterns, tests, results, deletedPatternIds, deletedTestIds } = req.body || {};
    const merged = hydrateAutoMockFromCloud({
      patterns: Array.isArray(patterns) ? patterns : [],
      tests: Array.isArray(tests) ? tests : [],
      results: Array.isArray(results) ? results : [],
      deletedPatternIds: Array.isArray(deletedPatternIds) ? deletedPatternIds : [],
      deletedTestIds: Array.isArray(deletedTestIds) ? deletedTestIds : [],
    });
    return res.json({
      success: true,
      data: {
        ...merged,
        status: getAutoMockStatus(),
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Cloud hydration failed' });
  }
});

// =========================================================================
// AI DAILY QUOTA ENDPOINTS (12:00 AM IST RESET · READ-ONLY ON GET/REFRESH)
// =========================================================================
app.get('/api/ai-quota', (_req, res) => {
  try {
    return res.json({ success: true, quota: getAiQuotaSnapshot() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to read AI quota' });
  }
});

app.post('/api/ai-quota/config', async (req, res) => {
  try {
    const { adminPin, dailyLimit, clearProviderLocks } = req.body || {};
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(adminPin, req)) {
      return res.status(403).json({ success: false, error: 'Admin authorization required' });
    }
    const quota = updateAiDailyQuotaConfig({
      ...(typeof dailyLimit === 'number' && Number.isFinite(dailyLimit) ? { dailyLimit } : {}),
      ...(typeof clearProviderLocks === 'boolean' ? { clearProviderLocks } : {}),
    });
    return res.json({ success: true, quota });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to update AI quota settings' });
  }
});

// =========================================================================
// UNIFIED AI PROVIDER MANAGEMENT ROUTES (TOKENREX PUBLIC v1 <-> GEMINI)
// Keys live ONLY on server; GET returns masked metadata ONLY.
// =========================================================================
app.get('/api/ai-provider/config', (_req, res) => {
  try {
    return res.json({ success: true, config: getPublicAiProviderConfig() });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to read AI provider settings' });
  }
});

app.post('/api/ai-provider/config', async (req, res) => {
  try {
    const {
      adminPin,
      activeProvider,
      tokenrexBaseUrl,
      tokenrexApiKey,
      clearTokenrexApiKey,
      tokenrexModel,
      fallbackToBackup,
    } = req.body || {};
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin login or PIN required to change AI provider configuration.' });
    }
    const result = saveAiProviderConfig({
      ...(activeProvider === 'tokenrex' || activeProvider === 'gemini' ? { activeProvider: activeProvider as AiProviderId } : {}),
      ...(typeof tokenrexBaseUrl === 'string' ? { tokenrexBaseUrl } : {}),
      ...(typeof tokenrexApiKey === 'string' ? { tokenrexApiKey } : {}),
      ...(typeof clearTokenrexApiKey === 'boolean' ? { clearTokenrexApiKey } : {}),
      ...(typeof tokenrexModel === 'string' ? { tokenrexModel } : {}),
      ...(typeof fallbackToBackup === 'boolean' ? { fallbackToBackup } : {}),
    });
    if (!result.ok) {
      return res.status(400).json({ success: false, error: result.error });
    }
    const encryptedVaultBlob = exportEncryptedAiVaultBlob();
    return res.json({ success: true, config: result.config, encryptedVaultBlob });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to save AI provider configuration' });
  }
});

app.post('/api/ai-provider/vault', async (req, res) => {
  try {
    const { adminPin } = req.body || {};
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    return res.json({
      success: true,
      config: getPublicAiProviderConfig(),
      encryptedVaultBlob: exportEncryptedAiVaultBlob(),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to export AI vault' });
  }
});

app.post('/api/ai-provider/hydrate-vault', async (req, res) => {
  try {
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(req.body?.adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin authorization required.' });
    }
    const { encryptedVaultBlob } = req.body || {};
    if (typeof encryptedVaultBlob !== 'string' || !encryptedVaultBlob.trim()) {
      return res.status(400).json({ success: false, error: 'Missing encryptedVaultBlob' });
    }
    const hydrated = hydrateAiProviderFromEncryptedBlob(encryptedVaultBlob);
    if (!hydrated.ok) {
      return res.status(400).json({ success: false, error: hydrated.error || 'Vault restore failed' });
    }
    return res.json({
      success: true,
      restored: hydrated.restored,
      config: hydrated.config || getPublicAiProviderConfig(),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to hydrate AI vault' });
  }
});

app.post('/api/ai-provider/test', async (req, res) => {
  try {
    const { adminPin, provider, tokenrexBaseUrl, tokenrexApiKey, tokenrexModel } = req.body || {};
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin login or PIN required to test AI provider connection.' });
    }
    const targetProvider: AiProviderId = provider === 'tokenrex' ? 'tokenrex' : 'gemini';
    const result = await testAiProviderConnection({
      provider: targetProvider,
      ...(typeof tokenrexBaseUrl === 'string' ? { tokenrexBaseUrl } : {}),
      ...(typeof tokenrexApiKey === 'string' ? { tokenrexApiKey } : {}),
      ...(typeof tokenrexModel === 'string' ? { tokenrexModel } : {}),
    });
    return res.status(result.ok ? 200 : 400).json({ success: result.ok, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Connection test failed' });
  }
});

app.post('/api/ai-provider/models', async (req, res) => {
  try {
    const { adminPin, tokenrexBaseUrl, tokenrexApiKey } = req.body || {};
    const ownerCheck = await resolveOwnerAuth(req);
    if (!ownerCheck.isOwner && !verifyDailyAdminPin(adminPin || req.headers['x-admin-pin'], req)) {
      return res.status(403).json({ success: false, error: 'Owner Admin login or PIN required to fetch models.' });
    }
    const models = await fetchTokenrexModels({
      ...(typeof tokenrexBaseUrl === 'string' ? { baseUrl: tokenrexBaseUrl } : {}),
      ...(typeof tokenrexApiKey === 'string' && tokenrexApiKey.trim() ? { apiKey: tokenrexApiKey.trim() } : {}),
    });
    return res.json({ success: true, models });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Failed to fetch models' });
  }
});

// =========================================================================
// AXOM PREP SECURE SUBSCRIPTION, DEVICE LOCK, MANUAL UPI & OWNER ADMIN ROUTES
// =========================================================================

const OWNER_PIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const OWNER_PIN_MAX_FAILURES = 5;
const ownerPinFailureMap = new Map<string, { count: number; resetAt: number }>();

function getOwnerLoginClientKey(req: express.Request): string {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').trim() || 'unknown';
}

function getOwnerPinLockoutSeconds(key: string): number {
  const entry = ownerPinFailureMap.get(key);
  if (!entry) return 0;
  const now = Date.now();
  if (now >= entry.resetAt) {
    ownerPinFailureMap.delete(key);
    return 0;
  }
  if (entry.count >= OWNER_PIN_MAX_FAILURES) {
    return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  }
  return 0;
}

function recordOwnerPinFailure(key: string): void {
  const now = Date.now();
  const existing = ownerPinFailureMap.get(key);
  if (!existing || now >= existing.resetAt) {
    ownerPinFailureMap.set(key, { count: 1, resetAt: now + OWNER_PIN_RATE_WINDOW_MS });
  } else {
    existing.count += 1;
    ownerPinFailureMap.set(key, existing);
  }
  if (ownerPinFailureMap.size > 2000) {
    for (const [k, v] of ownerPinFailureMap.entries()) {
      if (now >= v.resetAt) ownerPinFailureMap.delete(k);
    }
  }
}

app.get('/api/auth/owner-status', async (req, res) => {
  // Never mint an Owner session cookie/token from a raw x-admin-pin header on GET;
  // only accept verified HttpOnly owner cookie, signed x-owner-token, or verified Firebase ID token.
  const sanitizedHeaders = { ...req.headers };
  delete sanitizedHeaders['x-admin-pin'];
  const sanitizedReq = Object.create(req, {
    headers: { value: sanitizedHeaders },
    body: { value: {} },
  });
  const ownerCheck = await resolveOwnerAuth(sanitizedReq);
  let ownerToken: string | undefined;
  if (ownerCheck.isOwner) {
    ownerToken = subService.setOwnerCookie(res, req, ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL);
  }
  return res.json({
    success: true,
    isOwner: ownerCheck.isOwner,
    ownerEmail: ownerCheck.ownerEmail || null,
    ...(ownerToken ? { ownerToken } : {}),
  });
});

// Verify Owner PIN or Owner Firebase ID Token -> issues HttpOnly axom_owner_session cookie + signed ownerToken
app.post('/api/auth/owner-login', async (req, res) => {
  try {
    const { pin, idToken } = req.body || {};
    if (idToken) {
      const identity = await subService.verifyIdToken(String(idToken));
      if (identity.email !== subService.DEFAULT_OWNER_EMAIL) {
        return res.status(403).json({ success: false, error: 'Only authorized Owner Gmail account can access Admin Panel.' });
      }
      const ownerToken = subService.setOwnerCookie(res, req, identity.email);
      return res.json({ success: true, isOwner: true, ownerEmail: identity.email, ownerToken });
    }
    const clientKey = getOwnerLoginClientKey(req);
    const retryAfterSec = getOwnerPinLockoutSeconds(clientKey);
    if (retryAfterSec > 0) {
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        error: 'Too many failed verification attempts. Please wait and try again.',
      });
    }
    if (!subService.isOwnerPinValid(pin)) {
      recordOwnerPinFailure(clientKey);
      return res.status(403).json({ success: false, error: 'Invalid Owner Master PIN.' });
    }
    ownerPinFailureMap.delete(clientKey);
    const ownerToken = subService.setOwnerCookie(res, req, subService.DEFAULT_OWNER_EMAIL);
    return res.json({ success: true, isOwner: true, ownerEmail: subService.DEFAULT_OWNER_EMAIL, ownerToken });
  } catch (err: any) {
    return res.status(401).json({ success: false, error: err?.message || 'Owner verification failed' });
  }
});

app.post('/api/auth/owner-logout', (req, res) => {
  const isSecure = Boolean(req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase().includes('https'));
  res.clearCookie('axom_owner_session', {
    httpOnly: true,
    sameSite: isSecure ? 'none' : 'lax',
    secure: isSecure,
    ...(isSecure ? { partitioned: true } : {}),
    path: '/',
  } as any);
  return res.json({ success: true });
});

// Student verified Gmail session sync + strict 1-student-1-device binding
app.post('/api/auth/student-session', async (req, res) => {
  try {
    const { idToken, deviceId, deviceName, platform, targetExam, phone, name } = req.body || {};
    const result = await subService.authenticateStudentSession({
      idToken: String(idToken || ''),
      deviceId: String(deviceId || req.headers['x-device-id'] || ''),
      deviceName: typeof deviceName === 'string' ? deviceName : undefined,
      platform: typeof platform === 'string' ? platform : undefined,
      userAgent: String(req.headers['user-agent'] || ''),
      targetExam: typeof targetExam === 'string' ? targetExam : undefined,
      phone: typeof phone === 'string' ? phone : undefined,
      name: typeof name === 'string' ? name : undefined,
    });

    if (result.ok && result.code === 'OWNER_AUTHORIZED') {
      const ownerToken = subService.setOwnerCookie(res, req, result.account?.email);
      return res.json({
        success: true,
        ...result,
        ownerToken,
      });
    }

    if (result.ok && result.account) {
      const deviceToken = subService.setDeviceCookie(
        res,
        req,
        result.account,
        String(deviceId || req.headers['x-device-id'] || '')
      );
      return res.json({
        success: true,
        ...result,
        deviceToken,
      });
    }

    subService.clearDeviceCookie(res, req);
    return res.status(result.status).json({
      success: false,
      ...result,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Student authentication failed' });
  }
});

app.post('/api/auth/student-logout', (req, res) => {
  subService.clearDeviceCookie(res, req);
  return res.json({ success: true });
});

app.post('/api/auth/request-device-change', async (req, res) => {
  try {
    const { idToken, deviceId, deviceName, platform, reason } = req.body || {};
    const result = await subService.requestDeviceChange({
      idToken: String(idToken || ''),
      deviceId: String(deviceId || req.headers['x-device-id'] || ''),
      deviceName: String(deviceName || 'New Device'),
      platform: String(platform || 'Web'),
      reason: typeof reason === 'string' ? reason : undefined,
    });
    return res.status(result.status).json({ success: result.ok, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to submit device change request' });
  }
});

// Public subscription config (plans, QRs, UPI, bank details, WhatsApp helpline — ZERO secrets)
app.get('/api/subscription/config', (_req, res) => {
  return res.json({ success: true, config: subService.readConfig() });
});

// Authorize & return paid set questions ONLY after verified Gmail + Authorized Device + Active Non-Expired Subscription
app.post('/api/subscription/authorize-paid-test', async (req, res) => {
  try {
    const { category, setNumber, idToken, deviceId } = req.body || {};
    const parsedSetNum = Math.floor(Number(setNumber) || 1);
    const access = await subService.verifyPaidTestAccess({
      req,
      idToken: typeof idToken === 'string' ? idToken : undefined,
      deviceId: typeof deviceId === 'string' ? deviceId : undefined,
      setNumber: parsedSetNum,
    });
    if (!access.authorized) {
      return res.status(access.status).json({
        success: false,
        authorized: false,
        code: access.code,
        error: access.message,
        account: access.account || null,
      });
    }
    const db = readQuestionsFromDisk();
    const catQs = category && Array.isArray(db[String(category)])
      ? db[String(category)].filter((q: any) => (Math.floor(Number(q?.testSetNumber ?? 1)) || 1) === parsedSetNum)
      : [];
    return res.json({
      success: true,
      authorized: true,
      code: access.code,
      questions: catQs,
      account: access.account || null,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, authorized: false, error: err?.message || 'Authorization error' });
  }
});

// Manual UPI payment submission (ALWAYS saved as pending until Owner manually verifies)
app.post('/api/payments/submit', async (req, res) => {
  try {
    const { idToken, planId, amountInr, paymentMethod, transactionRef, screenshotDataUrl, notes } = req.body || {};
    const result = await subService.submitManualPayment({
      idToken: String(idToken || ''),
      planId,
      amountInr: Number(amountInr),
      paymentMethod,
      transactionRef: String(transactionRef || ''),
      screenshotDataUrl: String(screenshotDataUrl || ''),
      notes: typeof notes === 'string' ? notes : undefined,
    });
    return res.status(result.status).json({ success: result.ok, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to submit payment request' });
  }
});

// Student's own payment requests
app.get('/api/payments/my', async (req, res) => {
  try {
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = bearer || String(req.headers['x-firebase-token'] || '');
    const identity = await subService.verifyIdToken(token);
    const mine = subService.readPayments().filter((p) => p.email === identity.email);
    return res.json({ success: true, payments: mine });
  } catch (err: any) {
    return res.status(401).json({ success: false, error: err?.message || 'Unauthorized' });
  }
});

// Protected payment screenshot serving (confined path + Owner OR submitting student only)
app.get('/api/subscription/proof/:filename', async (req, res) => {
  try {
    const resolved = subService.resolveProofFilePath(req.params.filename);
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Payment proof not found' });
    }
    const ownerCheck = await resolveOwnerAuth(req);
    if (ownerCheck.isOwner) {
      return res.sendFile(resolved.filePath);
    }
    const cookies = subService.parseCookies(req.headers.cookie);
    const devRaw = cookies['axom_device_token'] || String(req.headers['x-device-token'] || '').trim();
    const devToken = subService.verifySignedTokenPayload<{ email?: string }>(devRaw);
    if (devToken?.email && resolved.payment && devToken.email.toLowerCase() === resolved.payment.email.toLowerCase()) {
      return res.sendFile(resolved.filePath);
    }
    return res.status(403).json({ success: false, error: 'Forbidden' });
  } catch {
    return res.status(404).json({ success: false, error: 'Not found' });
  }
});

// Owner Admin Panel Routes (strictly Owner-only)
app.get('/api/admin/students', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  const q = String(req.query.q || '');
  return res.json({ success: true, students: subService.listStudents(q) });
});

app.get('/api/admin/students/search', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  const email = String(req.query.email || '').trim().toLowerCase();
  const exact = email ? subService.refreshAndReadAccount(email).account : null;
  const matches = subService.listStudents(email);
  return res.json({ success: true, exactAccount: exact, students: matches });
});

app.post('/api/admin/subscriptions/manage', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  try {
    const { email, action, planId, customDays, note } = req.body || {};
    const account = subService.manageSubscriptionStatus({
      email: String(email || ''),
      action,
      planId,
      customDays: typeof customDays === 'number' ? customDays : undefined,
      note: typeof note === 'string' ? note : undefined,
      actorEmail: ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL,
    });
    return res.json({ success: true, account });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Subscription update failed' });
  }
});

app.get('/api/admin/payments', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  const status = String(req.query.status || '').trim();
  const all = subService.readPayments();
  const filtered = status ? all.filter((p) => p.status === status) : all;
  return res.json({ success: true, payments: filtered });
});

app.post('/api/admin/payments/review', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  try {
    const { paymentId, action, rejectionReason } = req.body || {};
    const result = subService.reviewPaymentRequest({
      paymentId: String(paymentId || ''),
      action: action === 'reject' ? 'reject' : 'approve',
      actorEmail: ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL,
      rejectionReason: typeof rejectionReason === 'string' ? rejectionReason : undefined,
    });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Payment review failed' });
  }
});

app.get('/api/admin/devices/requests', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  return res.json({ success: true, requests: subService.readDeviceRequests() });
});

app.post('/api/admin/devices/approve-change', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  try {
    const { requestId, note } = req.body || {};
    const result = subService.approveDeviceChangeRequest({
      requestId: String(requestId || ''),
      actorEmail: ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL,
      note: typeof note === 'string' ? note : undefined,
    });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Failed to approve device change' });
  }
});

app.post('/api/admin/devices/reject-change', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  try {
    const { requestId, note } = req.body || {};
    const request = subService.rejectDeviceChangeRequest({
      requestId: String(requestId || ''),
      actorEmail: ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL,
      note: typeof note === 'string' ? note : undefined,
    });
    return res.json({ success: true, request });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Failed to reject device change' });
  }
});

app.post('/api/admin/devices/reset', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  try {
    const { email, mode, note } = req.body || {};
    const account = subService.resetOrRevokeDevice({
      email: String(email || ''),
      mode: mode === 'revoke' ? 'revoke' : 'reset',
      actorEmail: ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL,
      note: typeof note === 'string' ? note : undefined,
    });
    return res.json({ success: true, account });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Device update failed' });
  }
});

app.post('/api/admin/students/block', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  try {
    const { email, blocked, reason } = req.body || {};
    const account = subService.setStudentBlocked({
      email: String(email || ''),
      blocked: Boolean(blocked),
      reason: typeof reason === 'string' ? reason : undefined,
      actorEmail: ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL,
    });
    return res.json({ success: true, account });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Block/unblock failed' });
  }
});

app.post('/api/admin/subscription-config', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  try {
    const config = subService.updateSubscriptionConfig(
      req.body?.config || req.body || {},
      ownerCheck.ownerEmail || subService.DEFAULT_OWNER_EMAIL
    );
    return res.json({ success: true, config });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Failed to update subscription config' });
  }
});

app.get('/api/admin/activity-logs', async (req, res) => {
  const ownerCheck = await resolveOwnerAuth(req);
  if (!ownerCheck.isOwner) {
    return res.status(403).json({ success: false, error: 'Owner Admin access required' });
  }
  const emailFilter = String(req.query.email || '').trim().toLowerCase();
  const logs = subService.readLogs();
  const filtered = emailFilter ? logs.filter((l) => l.email === emailFilter) : logs;
  return res.json({ success: true, logs: filtered.slice(0, 300) });
});

// Setup Vite in development or static serving in production
async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const isCloudRunHosted = Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB);
  const disableHmr =
    process.env.DISABLE_HMR === 'true' || (isCloudRunHosted && process.env.DISABLE_HMR !== 'false');
  const httpServer = http.createServer(app);
  let viteInstance: any = null;

  if (!isProd) {
    if (disableHmr) {
      app.get('/@vite/client', (_req, res) => {
        res.type('application/javascript');
        res.setHeader('Cache-Control', 'no-store');
        res.send(`// Vite client (HMR/WebSocket disabled for hosted Cloud Run preview)
const sheetsMap = new Map();
const linkSheetsMap = new Map();
if (typeof document !== 'undefined') {
  document.querySelectorAll('style[data-vite-dev-id]').forEach((el) => {
    sheetsMap.set(el.getAttribute('data-vite-dev-id'), el);
  });
  document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id]').forEach((el) => {
    linkSheetsMap.set(el.getAttribute('data-vite-dev-id'), el);
  });
}
let lastInsertedStyle;
function updateStyle(id, content) {
  if (typeof document === 'undefined' || linkSheetsMap.has(id)) return;
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    if (!lastInsertedStyle) {
      document.head.appendChild(style);
      setTimeout(() => { lastInsertedStyle = undefined; }, 0);
    } else {
      lastInsertedStyle.insertAdjacentElement('afterend', style);
    }
    lastInsertedStyle = style;
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
function removeStyle(id) {
  if (typeof document === 'undefined') return;
  if (linkSheetsMap.has(id)) {
    document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id="' + CSS.escape(id) + '"]').forEach((el) => el.remove());
    linkSheetsMap.delete(id);
  }
  const style = sheetsMap.get(id);
  if (style) {
    style.remove();
    sheetsMap.delete(id);
  }
}
function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
function injectQuery(url, queryToInject) {
  if (url[0] !== '.' && url[0] !== '/') return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (search ? '&' + search.slice(1) : '') + (hash || '');
}
class ErrorOverlay extends HTMLElement {
  constructor(err) {
    super();
    this.err = err;
  }
  close() {
    this.remove();
  }
}
export { ErrorOverlay, createHotContext, injectQuery, removeStyle, updateStyle };
`);
      });
    }

    const viteInitPromise = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            hmr: disableHmr ? false : { server: httpServer },
            ws: disableHmr ? false : undefined,
            watch: disableHmr ? null : {},
          },
          appType: 'spa',
        })
      )
      .then((vite) => {
        viteInstance = vite;
        return vite;
      })
      .catch((err) => {
        console.error('Vite middleware initialization failed:', err);
        throw err;
      });

    app.use(async (req, res, next) => {
      try {
        const vite = viteInstance || (await viteInitPromise);
        return vite.middlewares(req, res, next);
      } catch (err) {
        return next(err);
      }
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const distIndexPath = path.join(distDir, 'index.html');
    app.use('/api', (_req, res) => {
      res.status(404).json({ success: false, error: 'API route not found' });
    });
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      if (!fs.existsSync(distIndexPath)) {
        return res.status(503).send('Application frontend build not found. Run npm run build first.');
      }
      return res.sendFile(distIndexPath);
    });
  }

  httpServer.on('error', (err: any) => {
    if (err?.code === 'EADDRINUSE') {
      console.error(`Port ${port} is already in use by another process.`);
      process.exit(1);
    }
    console.error('HTTP server failed to start:', err);
  });

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`Axom Prep Server running on http://localhost:${port}`);
    startDailyAiScheduler();
  });

  const gracefulShutdown = async (signal: string) => {
    try {
      console.log(`[Server] Received ${signal}, shutting down cleanly...`);
      if (viteInstance && typeof viteInstance.close === 'function') {
        await viteInstance.close().catch(() => {});
      }
      httpServer.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2500).unref();
    } catch {
      process.exit(0);
    }
  };
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
