export type ExamCategory =
  | 'Reasoning'
  | 'GK'
  | 'Mathematics'
  | 'English'
  | 'SI'
  | 'Constable'
  | 'Grade III|Graduation'
  | 'Grade III|Higher Secondary'
  | 'Grade IV|Matriculation'
  | 'Grade IV|Class VIII'
  | 'Assam TET|GT'
  | 'Assam TET|PGT'
  | 'Assam TET|LP'
  | 'Assam TET|UP'
  | 'PreviousYear';

export type ReasoningTopic =
  | 'General'
  | 'English'
  | 'Mirror Image'
  | 'Water Image'
  | 'Figure Counting'
  | 'Clock Angle'
  | 'Cube & Dice'
  | 'Number Series'
  | 'Venn Diagram'
  | 'Square & Rectangle'
  | 'Triangle & Angles'
  | 'Reading Comprehension';

export type QuestionDifficulty = 'Easy' | 'Moderate' | 'Difficult' | 'Hard' | 'Exam-Level' | 'Mixed';

export interface Question {
  id: string;
  category: ExamCategory;
  subject?: string; // Optional Subject tag (e.g. Mathematics, Science, Social Studies, CDP, Language I/II)
  difficulty?: QuestionDifficulty; // Question difficulty level editable by Admin
  topic?: ReasoningTopic;
  examYear?: string; // Optional Previous Year tag (e.g. "2024", "2023")
  examSource?: string; // Optional Exam Name tag (e.g. "ADRE Grade III", "Assam Police SI")
  testSetNumber?: number; // Target Set 1, 2, 3... (if undefined, legacy pool / Set 1)
  passageId?: string; // Group ID connecting multiple questions (1 to 50) to the same passage
  totalInPassage?: number; // Total questions under this passage
  qNum?: number; // Custom question number (1 to 50)
  qEn: string;
  qAs: string;
  passageTitle?: string; // Title / Heading for Reading Comprehension
  passageEn?: string; // English passage / comprehension text
  passageAs?: string; // Assamese passage text
  passagePhoto?: string; // Passage photo / diagram from camera or upload (Data URI or URL)
  passageRange?: string; // e.g. "Questions 1 to 5" or "Questions 1 to 50"
  oEn: string[];
  oAs: string[];
  a: number; // 0, 1, 2, 3
  eEn: string;
  eAs: string;
  qPhoto?: string; // Question photo / diagram (Data URI or URL)
  aPhoto?: string; // Answer / Solution diagram photo
  oPhoto?: string[]; // Pictures for options A, B, C, D if applicable
  marks?: number; // Individual question-wise custom marks (e.g. 1, 2, 3)
  negativeMarks?: number; // Individual question-wise custom negative marks (e.g. 0.25, 0.5)
  hasCustomMarks?: boolean; // True when admin explicitly overrides test-level marks for this single question
  isRC?: boolean; // Is Reading Comprehension question
  pageNumber?: number; // Source PDF page number (for resumable page-wise PDF extraction)
  pdfJobKey?: string; // Source PDF fingerprint (prevents duplicates on resume/retry)
  customOrder?: number; // Explicit mixed/custom order assigned by Admin (1..N)
  originalQNum?: number; // Original pre-shuffle question number for serial restore
  hasValidAnswer?: boolean; // False when extracted via unverified fallback so shuffler never scrambles options
  hasPaperAnswerKey?: boolean; // True when uploaded paper itself printed the answer key — never alter/shuffle unless Admin explicitly asks
  sourceAutoMockTestId?: string; // Owning AI paper ID for ownership-safe Set deletion
  ownerSetKey?: string; // Exact "${category}::set::${setNumber}" owner marker
  sharedWithSetNumbers?: number[]; // Explicit set numbers sharing this question (prevents accidental deletion)
  createdAt?: number;
  updatedAt?: number;
}

export interface SectionSetting {
  time: number; // in minutes for this category/section
  count: number; // max questions for this section
  correct: number; // marks for correct
  negative: number; // marks deducted for wrong
  rcMarks?: number; // Reading comprehension marks
  rcNegative?: number; // Reading comprehension negative deduction
}

export interface TestSetConfig {
  setNumber: number; // 1, 2, 3, 4... (unlimited)
  id: string;
  title: string;
  desc?: string;
  time: number; // custom timer in minutes for this specific test
  count: number; // custom question count for this specific test
  correct: number; // custom marks per correct answer for this specific test
  negative: number; // custom negative deduction per wrong answer for this specific test
  isDedicated?: boolean; // true for "+ Next Set" packs so old sets are never mixed/overwritten
  respectExplicitCount?: boolean; // true when Admin explicitly sets/edits question count limit
  sourceAutoMockTestId?: string; // linked AutoMockTestPaper ID when published into Test Series
  sourceAutoMockPatternId?: string; // linked AutoMockPattern ID
  status?: 'published' | 'unpublished' | 'archived'; // Admin lifecycle visibility (undefined defaults to 'published')
  createdAt?: number;
  updatedAt?: number;
}

export interface CustomSubjectConfig {
  id: string;
  label: string;
  labelAs?: string;
  parentCategory?: ExamCategory;
  description?: string;
  createdAt: number;
  updatedAt?: number;
}

export interface TestSettings {
  time: number; // in minutes (default)
  count: number; // max questions (default)
  rcCount?: number; // specific question count for Reading Comprehension (1 to 50)
  rcStart?: number; // starting question number for Reading Comprehension (1 to 50)
  correct: number; // default marks for correct
  negative: number; // default marks deducted for wrong
  rcMarks: number; // Separate marks for Reading Comprehension questions (default: 2)
  rcNegative: number; // Separate negative marking for Reading Comprehension (default: 0.5)
  start: number; // start question number
  number: 'yes' | 'no';
  mode: 'practice' | 'exam'; // practice allows viewing answer picture immediately
  autoSolvePhoto: boolean; // automatically solve and populate question, answer & explanation when photo is uploaded
  sectionSettings?: Partial<Record<ExamCategory, SectionSetting>>; // Section-wise flexible settings
  testSetsByCategory?: Partial<Record<ExamCategory, TestSetConfig[]>>; // Unlimited per-test configurations
  deletedSetNumbersByCategory?: Partial<Record<ExamCategory, number[]>>; // Explicitly deleted set numbers so they never resurrect
  deletedAutoMockTestIds?: string[]; // Tombstoned AutoMock paper IDs whose paper questions were explicitly deleted
  customSubjects?: CustomSubjectConfig[]; // Admin-defined subjects managed permanently post-publish
  updatedAt?: number;
}

export interface QuestionBackupRecord {
  id: string;
  timestamp: string;
  totalQuestions: number;
  categoryBreakdown: Record<string, number>;
  source: 'automatic' | 'manual' | 'firestore';
  createdAt?: number;
}

export interface TopicPerformanceStat {
  topic: string;
  correct: number;
  wrong: number;
  unanswered: number;
  total: number;
  accuracy: number;
}

export interface LeaderboardEntry {
  id: string;
  name: string;
  category: ExamCategory;
  score: number;
  maxScore?: number;
  totalQuestions: number;
  correct?: number;
  wrong?: number;
  unanswered?: number;
  rcCorrect?: number;
  rcWrong?: number;
  rcScore?: number;
  testSetIndex?: number;
  testSetNumber?: number;
  testSetTitle?: string;
  questionIds?: string[]; // Exact ordered question IDs attempted in this past test for PDF reconstruction
  timeMinutes?: number;
  timeTakenSeconds?: number;
  negativeMark?: number;
  userId?: string;
  accuracy: number; // percentage
  date: string;
  createdAt?: number;
  isCurrentUser?: boolean;
  topicBreakdown?: TopicPerformanceStat[];
  weakTopics?: string[];
  strongTopics?: string[];
}

export type SubscriptionPlanId = '1_month' | '3_months' | '6_months' | '1_year' | 'lifetime';
export type AccountSubscriptionStatus = 'none' | 'active' | 'expired' | 'suspended' | 'revoked';
export type DeviceStatusCode = 'unregistered' | 'authorized' | 'device_mismatch' | 'blocked';

export interface SubscriptionPlanConfig {
  id: SubscriptionPlanId;
  label: string;
  labelAs: string;
  validityDays: number | null;
  priceInr: number;
  isLifetime: boolean;
  enabled: boolean;
}

export interface AuthorizedDeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: string;
  userAgent?: string;
  boundAt: number;
  lastSeenAt: number;
}

export interface DeviceHistoryEntry {
  id: string;
  action: string;
  deviceId?: string;
  deviceName?: string;
  previousDeviceId?: string;
  previousDeviceName?: string;
  actorEmail: string;
  timestamp: number;
  note?: string;
}

export interface SubscriptionHistoryEntry {
  id: string;
  action: string;
  planId: SubscriptionPlanId | null;
  planLabel: string;
  amountInr?: number;
  previousExpiresAt?: number | null;
  newExpiresAt?: number | null;
  source: string;
  actorEmail: string;
  timestamp: number;
  note?: string;
}

export interface AccountSubscriptionData {
  status: AccountSubscriptionStatus;
  planId: SubscriptionPlanId | null;
  planLabel: string;
  validityDays: number | null;
  isLifetime: boolean;
  pricePaidInr: number;
  activatedAt: number | null;
  expiresAt: number | null;
  source: 'owner_manual' | 'manual_upi' | 'future_gateway' | 'none';
  lastPaymentId?: string | null;
  lastUpdatedBy?: string | null;
  updatedAt: number | null;
}

export interface StudentAccountRecord {
  email: string;
  uid: string | null;
  linkedUids: string[];
  name: string;
  phone: string;
  targetExam: string;
  role: 'student' | 'admin';
  blocked: boolean;
  blockedReason: string | null;
  blockedAt: number | null;
  authorizedDevice: AuthorizedDeviceInfo | null;
  deviceEpoch: number;
  deviceHistory: DeviceHistoryEntry[];
  subscription: AccountSubscriptionData;
  subscriptionHistory: SubscriptionHistoryEntry[];
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
}

export interface ManualPaymentRequest {
  id: string;
  email: string;
  uid: string | null;
  studentName: string;
  planId: SubscriptionPlanId;
  planLabel: string;
  validityDays: number | null;
  isLifetime: boolean;
  amountInr: number;
  paymentMethod: 'gpay' | 'phonepe' | 'upi' | 'bank_transfer';
  gatewayProvider: 'manual_upi' | 'future_gateway';
  transactionRef: string;
  screenshotUrl: string;
  screenshotFileName: string;
  notes?: string;
  status: 'pending' | 'approved' | 'rejected';
  submittedAt: number;
  reviewedAt: number | null;
  reviewedBy: string | null;
  rejectionReason: string | null;
  activationApplied: boolean;
}

export interface DeviceChangeRequestRecord {
  id: string;
  email: string;
  uid: string | null;
  studentName: string;
  requestedDeviceId: string;
  requestedDeviceName: string;
  requestedPlatform: string;
  previousDeviceId: string | null;
  previousDeviceName: string | null;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: number;
  reviewedAt: number | null;
  reviewedBy: string | null;
  reviewNote: string | null;
}

export interface SubscriptionConfigRecord {
  plans: SubscriptionPlanConfig[];
  gpayQrImage: string;
  phonepeQrImage: string;
  upiId: string;
  bankDetails: {
    accountHolder: string;
    bankName: string;
    accountNumber: string;
    ifscCode: string;
    upiId: string;
    branchName?: string;
  };
  paymentInstructions: string;
  whatsappNumber: string;
  whatsappSupportName: string;
  whatsappDefaultMessage: string;
  supportInstructions: string;
  supportEmail: string;
  gatewayMode: 'manual_upi' | 'future_gateway';
  updatedAt: number;
  updatedBy?: string;
}

export interface ActivityLogRecord {
  id: string;
  type: string;
  email: string;
  actorEmail: string;
  summary: string;
  metadata?: Record<string, unknown>;
  timestamp: number;
}

export type SubscriptionConfig = SubscriptionConfigRecord;
export type PaymentRequestRecord = ManualPaymentRequest;

export interface DeviceLockState {
  locked: boolean;
  code?: string;
  message?: string;
  email?: string;
  pendingRequest?: DeviceChangeRequestRecord | null;
  authorizedDeviceSummary?: {
    deviceName: string;
    platform: string;
    boundAt: number;
  } | null;
}

export interface StudentSessionSyncResponse {
  success?: boolean;
  ok?: boolean;
  httpStatus?: number;
  status?: number;
  code?: string;
  message?: string;
  error?: string;
  account?: StudentAccountRecord;
  isSubscriptionActive?: boolean;
  deviceStatus?: DeviceStatusCode;
  pendingDeviceRequest?: DeviceChangeRequestRecord | null;
  authorizedDeviceSummary?: {
    deviceName: string;
    platform: string;
    boundAt: number;
  } | null;
}

export interface SubscriptionState {
  isSubscribed: boolean;
  planName?: string;
  planId?: SubscriptionPlanId | null;
  status?: AccountSubscriptionStatus;
  isLifetime?: boolean;
  activatedAt?: string;
  expiresAt?: string;
  expiresAtMs?: number | null;
  authorizedDeviceId?: string | null;
  deviceStatus?: DeviceStatusCode;
  blocked?: boolean;
  passcodeUsed?: string;
}

export interface BankAccountDetails {
  accountHolderName: string;
  bankName: string;
  accountNumber: string;
  ifscCode: string;
  upiId: string;
}

export interface AdminConfig {
  ownerEmail: string;
  ownerPin: string;
  upiId: string;
  unlockTestPrice: number; // ₹449 as requested by user
  monthlyPrice: number;
  sixMonthsPrice: number;
  lifetimePrice: number;
  whatsappNumber?: string;
  bankDetails: BankAccountDetails;
  activePasscodes: string[];
}

export interface StudentProfile {
  uid?: string;
  email?: string;
  emailVerified?: boolean;
  name: string;
  phone: string;
  targetExam?: string;
  registeredAt?: string;
  isLoggedIn: boolean;
  isSubscribed?: boolean;
  subscriptionStatus?: AccountSubscriptionStatus;
  subscriptionPlan?: string;
  planId?: SubscriptionPlanId | null;
  isLifetime?: boolean;
  subscriptionExpiresAt?: string;
  expiresAtMs?: number | null;
  deviceStatus?: DeviceStatusCode;
  authorizedDeviceId?: string | null;
  authorizedDeviceName?: string | null;
  blocked?: boolean;
  blockedReason?: string | null;
  role?: 'student' | 'admin';
}

// =========================================================================
// AUTOMATIC AI DAILY TEST SYSTEM TYPES (ISOLATED FROM EXISTING DATA)
// =========================================================================
export type DailyTestSubject = 'GK' | 'Mathematics' | 'English' | 'Reasoning' | 'CurrentAffairs';

export interface DailyTestQuestion {
  id: string;
  date: string; // YYYY-MM-DD (IST)
  subject: DailyTestSubject;
  testNumber: number; // 1..10
  qNum: number; // 1..10
  topic: string;
  qEn: string;
  qAs: string;
  oEn: [string, string, string, string];
  oAs: [string, string, string, string];
  a: number; // 0..3
  eEn: string;
  eAs: string;
  createdAt: number;
  updatedAt?: number;
  editedByAdmin?: boolean;
}

export interface DailyTestSet {
  testNumber: number; // 1..N (cumulative, preserved permanently until Admin edits/deletes)
  title: string;
  titleAs: string;
  batchDate?: string; // YYYY-MM-DD (IST) when this set was created
  editedByAdmin?: boolean;
  questions: DailyTestQuestion[];
  generatedAt: number;
  updatedAt?: number;
}

export interface DailyGenerationStatus {
  isGenerating: boolean;
  activeSubject?: DailyTestSubject | null;
  activeTestNumber?: number | null;
  progressText: string;
  completedTests: number; // total ready tests across subjects
  totalTests: number; // total test slots across subjects
  lastRunAt?: number;
  lastError?: string | null;
}

export interface DailyTestsPayload {
  date: string; // YYYY-MM-DD (IST)
  lastDailyAppendDate?: string; // YYYY-MM-DD (IST) when daily batch was last created
  lastGeneratedAt: number;
  updatedAt: number;
  subjects: Record<DailyTestSubject, DailyTestSet[]>;
  status: DailyGenerationStatus;
}

export interface DailyTestResult {
  id: string;
  date: string; // YYYY-MM-DD (IST)
  subject: DailyTestSubject;
  testNumber: number;
  testTitle: string;
  studentName: string;
  studentPhone?: string;
  userId?: string;
  score: number;
  totalQuestions: number;
  correct: number;
  wrong: number;
  unanswered: number;
  accuracy: number;
  timeTakenSeconds: number;
  createdAt: number;
  dateLabel: string;
}

// =========================================================================
// AI AUTOMATIC PDF-PATTERN MOCK TEST SYSTEM TYPES
// =========================================================================
export type AssamTetLevel = 'GT' | 'PGT' | 'LP' | 'UP';

export type AssamTetLanguageOne =
  | 'Assamese'
  | 'Bengali'
  | 'Bodo'
  | 'Hindi'
  | 'Manipuri'
  | 'Nepali'
  | 'Karbi'
  | 'Garo'
  | 'Hmar'
  | 'English';

export interface PassagePlanConfig {
  id: string;
  title: string;
  themeHint?: string;
  questionCount: number;
  marks: number;
  negativeMarks: number;
}

export interface SubjectMarkConfig {
  marks: number;
  negativeMarks: number;
}

export interface TetBuilderConfig {
  level: AssamTetLevel;
  languageOne?: AssamTetLanguageOne;
  strictLevelIsolation: true;
}

export interface TopicProgressEntry {
  slotKey: string;
  topicId?: string;
  subject: string;
  topic: string;
  selectedCount: number;
  generatedCount: number;
  marks?: number;
  negativeMarks?: number;
}

export type PaperLifecycleStatus =
  | 'draft'
  | 'generating'
  | 'paused'
  | 'completed'
  | 'preview'
  | 'save_failed'
  | 'approved'
  | 'published'
  | 'unpublished'
  | 'archived';

export type QuestionOrderMode = 'serial' | 'mix';

export type SaveDestinationMode = 'new_set' | 'existing_set' | 'demo_paper' | 'custom';

export interface SaveDestinationConfig {
  mode: SaveDestinationMode;
  targetSetNumber: number;
  customLabel?: string;
  existingAction?: 'append' | 'replace';
  confirmedOverwrite?: boolean;
  targetPortal?: 'subscription' | 'all_assam_free';
  resumeFromExistingSet?: boolean;
}

export interface AutoMockTopicBlueprint {
  topicId?: string;
  topic: string;
  subject: string;
  questionCount: number;
  styleNotes?: string;
  marks?: number;
  negativeMarks?: number;
  tetLevel?: AssamTetLevel;
  languageOne?: AssamTetLanguageOne | string;
}

export interface AutoMockPattern {
  id: string;
  name: string;
  nameAs: string;
  examType: string;
  targetCategory?: ExamCategory;
  sourceFileName: string;
  totalQuestions: number;
  timeMinutes: number;
  positiveMarks: number;
  negativeMarks: number;
  languageStyle: 'bilingual' | 'english' | 'assamese';
  patternSummaryEn: string;
  patternSummaryAs: string;
  questionStyles: string[];
  topicBreakdown: AutoMockTopicBlueprint[];
  sampleStems: string[];
  nextTestNumber: number;
  customCommand?: string;
  customPaperTitle?: string;
  customPaperLabel?: string;
  saveDestination?: SaveDestinationConfig;
  questionOrderMode?: QuestionOrderMode;
  masterSectionOrder?: string[];
  useCustomBlueprint?: boolean;
  masterTemplateAnalyzed?: boolean;
  baselineDifficultyLevel?: number;
  baselineDifficultyLabel?: string;
  subjectTotals?: Record<string, number>;
  subjectMarks?: Record<string, SubjectMarkConfig>;
  passagePlans?: PassagePlanConfig[];
  totalMaxMarks?: number;
  tetConfig?: TetBuilderConfig;
  sourceSetNumber?: number;
  createdAt: number;
  updatedAt: number;
  editedByAdmin?: boolean;
}

export interface AutoMockQuestion {
  id: string;
  patternId: string;
  testId: string;
  testNumber: number;
  qNum: number;
  subject: string;
  topic: string;
  topicId?: string;
  difficultyLevel: number;
  difficultyLabel: string;
  qEn: string;
  qAs: string;
  oEn: [string, string, string, string];
  oAs: [string, string, string, string];
  a: number;
  eEn: string;
  eAs: string;
  qPhoto?: string;
  oPhoto?: string[];
  aPhoto?: string;
  marks?: number;
  negativeMarks?: number;
  hasCustomMarks?: boolean;
  isRC?: boolean;
  passageId?: string;
  passageOrder?: number;
  passageTitle?: string;
  passageEn?: string;
  passageAs?: string;
  passageRange?: string;
  pageNumber?: number;
  tetLevel?: AssamTetLevel;
  languageOne?: AssamTetLanguageOne | string;
  aiAssessedDifficulty?: 'Easy' | 'Moderate' | 'Difficult' | 'Hard';
  difficultyVerified?: boolean;
  difficultyReason?: string;
  createdAt: number;
  updatedAt?: number;
  editedByAdmin?: boolean;
}

export interface PaperQualityValidationReport {
  passed: boolean;
  checkedAt: number;
  failures: string[];
  checks: {
    categoryMatch: boolean;
    selectedTopicsMatch: boolean;
    serialOrderValid: boolean;
    continuousNumbering: boolean;
    difficultyMatch: boolean;
    zeroDuplicates: boolean;
    accurateAnswers: boolean;
    fourValidOptions: boolean;
    noRepeatedOptions: boolean;
    balancedAnswerDistribution: boolean;
    marksValid: boolean;
    passageContiguity: boolean;
    tetNoDiagramEnforced: boolean;
    saveDestinationValid: boolean;
  };
}

export interface PaperFailureCheckpoint {
  stage: 'generation' | 'verification' | 'save';
  message: string;
  errorCode?: string;
  failedChecks?: string[];
  failedTopic?: string;
  stoppedAtQuestion?: number;
  retryCount: number;
  maxRetriesLimit?: number;
  maxRetriesReached?: boolean;
  providerUsed?: string;
  updatedAt: number;
}

export interface DifficultyVerificationSummary {
  requestedLevel: number;
  requestedLabel: string;
  isMixedMode: boolean;
  status: 'PASS' | 'WARN' | 'FAIL';
  totalEvaluated: number;
  verifiedPassCount: number;
  mismatchedCount: number;
  replacedForDifficultyCount: number;
  easyCount: number;
  moderateCount: number;
  difficultCount: number;
  hardCount: number;
  checkedAt: number;
  notes?: string[];
}

export interface GenerationMetrics {
  requested: number;
  generated: number;
  validated: number;
  saved: number;
}

export interface AutoMockTestPaper {
  id: string;
  patternId: string;
  patternName: string;
  targetCategory?: ExamCategory;
  publishedSetNumber?: number;
  customPaperLabel?: string;
  saveDestination?: SaveDestinationConfig;
  isUploadedSourcePaper?: boolean;
  isDraft?: boolean;
  approvedByAdmin?: boolean;
  paperStatus?: PaperLifecycleStatus;
  customCommandUsed?: string;
  pausedReason?: 'quota_exhausted' | 'error' | 'aborted';
  stoppedAtQuestion?: number;
  savedQuestionCount?: number;
  lastCompletedQuestion?: number;
  pausedAt?: number;
  lastSavedAt?: number;
  saveError?: string;
  lastSaveAttemptAt?: number;
  failureCheckpoint?: PaperFailureCheckpoint;
  sourceSetNumber?: number;
  sourcePaperKey?: string;
  testNumber: number;
  title: string;
  titleAs: string;
  difficultyLevel: number; // 1=Easy, 2=Moderate, 3=Difficult, 4=Hard, 5=Mixed (matches Admin instruction or Master Template)
  difficultyLabel: string;
  difficultyLabelAs: string;
  targetQuestionCount: number;
  timeMinutes: number;
  positiveMarks: number;
  negativeMarks: number;
  questionOrderMode?: QuestionOrderMode;
  subjectTotals?: Record<string, number>;
  subjectMarks?: Record<string, SubjectMarkConfig>;
  passagePlans?: PassagePlanConfig[];
  totalMaxMarks?: number;
  tetConfig?: TetBuilderConfig;
  topicProgressReport?: TopicProgressEntry[];
  qualityValidationReport?: PaperQualityValidationReport;
  difficultyVerificationSummary?: DifficultyVerificationSummary;
  generationMetrics?: GenerationMetrics;
  isComplete: boolean;
  questions: AutoMockQuestion[];
  archivedExclusiveQuestions?: Question[];
  isManualSetArchive?: boolean;
  archivedSetConfig?: TestSetConfig;
  createdAt: number;
  updatedAt: number;
  editedByAdmin?: boolean;
  deletedAt?: number;
}

export interface AutoMockGenerationStatus {
  isGenerating: boolean;
  activePatternId?: string | null;
  activePatternName?: string | null;
  activeTestNumber?: number | null;
  activeTargetPortal?: 'subscription' | 'all_assam_free' | null;
  activeTargetCategory?: string | null;
  currentTestProgressQuestions: number;
  currentTestTargetQuestions: number;
  queuedCount: number;
  progressText: string;
  lastRunAt?: number;
  lastError?: string | null;
}

export interface PartialPaperAnalysis {
  sourceType: 'draft' | 'saved_set' | 'free_set';
  testId?: string;
  category: string;
  setNumber?: number;
  targetPortal: 'subscription' | 'all_assam_free';
  savedCount: number;
  targetCount: number;
  remainingCount: number;
  difficultyLevel?: number;
  difficultyLabel?: string;
  timeMinutes?: number;
  positiveMarks?: number;
  negativeMarks?: number;
  subjectBreakdown: Array<{
    subject: string;
    saved: number;
    target: number;
    remaining: number;
  }>;
  topicBreakdown: Array<{
    slotKey: string;
    topicId?: string;
    subject: string;
    topic: string;
    saved: number;
    target: number;
    remaining: number;
    isReconstructed?: boolean;
  }>;
  alreadyCoveredSamples: string[];
  rcPassagesCount: number;
  flaggedIssues: Array<{ qNum: number; reason: string }>;
  hasVerificationOnlyRemaining: boolean;
  usedSmartReconstruction?: boolean;
  summaryText: string;
  reconstructedPatternBreakdown: AutoMockTopicBlueprint[];
}

export interface AutoMockResult {
  id: string;
  patternId: string;
  patternName: string;
  testId: string;
  testNumber: number;
  testTitle: string;
  difficultyLevel: number;
  difficultyLabel: string;
  studentName: string;
  studentPhone?: string;
  userId?: string;
  score: number;
  maxScore: number;
  totalQuestions: number;
  correct: number;
  wrong: number;
  unanswered: number;
  accuracy: number;
  timeTakenSeconds: number;
  createdAt: number;
  dateLabel: string;
}

export interface AutoMockPayload {
  patterns: AutoMockPattern[];
  tests: AutoMockTestPaper[];
  results: AutoMockResult[];
  status: AutoMockGenerationStatus;
  deletedArchive?: Array<AutoMockTestPaper & { deletedAt?: number }>;
}

export interface PublicAiProviderConfig {
  activeProvider: 'gemini' | 'tokenrex';
  fallbackToBackup: boolean;
  tokenrexBaseUrl: string;
  tokenrexModel: string;
  hasTokenrexKey: boolean;
  maskedTokenrexKey: string;
  hasGeminiKey: boolean;
  geminiQuotaExhausted?: boolean;
  updatedAt?: number;
}

export interface AdminAiQuotaStatus {
  dateIst: string;
  dailyLimit: number;
  usedCount: number;
  remaining: number;
  failedAttemptsIgnored: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastModelUsed: string | null;
  lastResetAt: number;
  nextResetIstIso: string;
  nextResetIstLabel: string;
  secondsUntilResetIst: number;
  providerExhaustedModels: string[];
  providerAllModelsExhausted: boolean;
  byOperation: Record<string, number>;
}

export type FreeTestCategory =
  | 'SI'
  | 'Constable'
  | 'Grade III|Graduation'
  | 'Grade III|Higher Secondary'
  | 'Grade IV|Matriculation'
  | 'Grade IV|Class VIII'
  | 'Assam TET|GT'
  | 'Assam TET|PGT'
  | 'Assam TET|LP'
  | 'Assam TET|UP';

export interface FreeTestQuestion extends Question {
  subject?: string;
  sourceCategory?: ExamCategory;
  sourceSetNumber?: number;
  sourceSetTitle?: string;
  tetStreamTag?: 'math_science' | 'social_studies';
}

export interface FreeTestSet {
  id: string;
  category: FreeTestCategory;
  setNumber: number;
  title: string;
  titleAs?: string;
  desc?: string;
  timeMinutes: number;
  targetCount?: number;
  positiveMarks: number;
  negativeMarks: number;
  rcMarks?: number;
  rcNegative?: number;
  sourceType: 'subscription_pull' | 'ai_custom' | 'ai_tet' | 'manual';
  sourceSummary?: string;
  tetLevel?: AssamTetLevel;
  editedByAdmin?: boolean;
  questions: FreeTestQuestion[];
  createdAt: number;
  updatedAt: number;
}

export interface FreeTestAttemptResult {
  id: string;
  freeTestId: string;
  category: FreeTestCategory;
  setNumber: number;
  testTitle: string;
  studentName: string;
  studentPhone?: string;
  district?: string;
  userId?: string;
  score: number;
  maxScore: number;
  totalQuestions: number;
  correct: number;
  wrong: number;
  unanswered: number;
  accuracy: number;
  timeTakenSeconds: number;
  createdAt: number;
  dateLabel: string;
  answersMap?: Record<number, number>;
}

export interface FreeTestRankSummary {
  savedResult: FreeTestAttemptResult;
  rank: number;
  totalParticipants: number;
  percentile: number;
  topRankers: Array<FreeTestAttemptResult & { rank: number }>;
}

export type BookmarkSourceType = 'mock_test' | 'free_test' | 'daily_ai';

export interface BookmarkedQuestion {
  id: string;
  questionId: string;
  source: BookmarkSourceType;
  categoryLabel: string;
  setTitle?: string;
  topic: string;
  qEn: string;
  qAs?: string;
  oEn: string[];
  oAs?: string[];
  a?: number;
  eEn?: string;
  eAs?: string;
  qPhoto?: string;
  oPhoto?: string[];
  passageTitle?: string;
  passageEn?: string;
  passageAs?: string;
  isAnswerUnlocked?: boolean;
  note?: string;
  bookmarkedAt: number;
}

export interface TrashedQuestionRecord {
  id: string;
  category: ExamCategory | string;
  deletedAt: number;
  deletedBy?: string;
  reason?: string;
  question: Question;
}

export interface DbMigrationRecord {
  id: string;
  version: number;
  name: string;
  description: string;
  appliedAt: number;
  preBackupFilename?: string;
  status: 'applied' | 'skipped' | 'failed';
  details?: string;
}

export interface SystemSnapshotCounts {
  questions: number;
  freeTests: number;
  autoMockTests: number;
  dailyTests: number;
  students: number;
  payments: number;
}

export interface SystemSnapshotRecord {
  id: string;
  filename: string;
  reason: string;
  createdAt: number;
  schemaVersion: number;
  appVersion: string;
  counts: SystemSnapshotCounts;
  sizeBytes: number;
}

export interface UpdateSafetyCheckItem {
  id: string;
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface UpdateSafetyReport {
  ok: boolean;
  checkedAt: number;
  appVersion: string;
  schemaVersion: number;
  pendingMigrationsCount: number;
  pendingMigrations: Array<{ id: string; version: number; name: string; description: string }>;
  appliedMigrations: DbMigrationRecord[];
  checks: UpdateSafetyCheckItem[];
  counts: SystemSnapshotCounts;
  backupReady: boolean;
  latestSnapshot?: SystemSnapshotRecord | null;
  manualActionsRequired: string[];
}
