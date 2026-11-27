import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  AppSettings,
  ApprovalRequest,
  AuditLogEntry,
  BalanceLedgerItem,
  BalanceMilestoneSettings,
  BlacklistEntry,
  CashflowPoint,
  ChamaCircle,
  ChatMessage,
  ControlledGameKey,
  CooldownGameId,
  DayOfWeek,
  EmailLogItem,
  FraudCluster,
  FraudClusterMember,
  GameConfig,
  GameControlSettings,
  GameDefinition,
  GameStatRecord,
  HappyHourConfig,
  HighWinEvent,
  JobDefinition,
  LeaderboardConfig,
  LeaderboardEntry,
  LeaderboardPayload,
  LevelDefinition,
  LiveUpdateItem,
  NotificationItem,
  PaymentMethodConfig,
  PaymentMethodId,
  PaymentRecord,
  PayoutCircuitBreakerConfig,
  PromoCode,
  QuizQuestion,
  SavingsVault,
  SecurityAlertItem,
  StaffAdminAccount,
  ThemeColor,
  TransactionItem,
  UserAccountStatus,
  UserProfile,
  UserTimelineItem,
  VideoItem,
  WalletGameId,
  WordPuzzleItem,
} from './src/types.ts';

interface StoredUser extends UserProfile {
  passwordHash: string;
  withdrawPinHash?: string;
}

interface StoredAdminStaff extends StaffAdminAccount {
  passwordHash: string;
}

interface UserSessionRecord {
  token: string;
  userId: string;
  createdAt: number;
  lastActivityAt: number;
}

interface AdminSession {
  token: string;
  email: string;
  role?: 'owner' | 'moderator' | 'finance' | 'support' | 'readonly';
  permissions?: string[];
  ip: string;
  device: string;
  createdAt: number;
  lastActivityAt: number;
  rememberMe?: boolean;
}

interface AdminMagicLink {
  id: string;
  email: string;
  tokenHash: string;
  expiresAt: number;
  used: boolean;
  createdAt: number;
}

interface PendingOtpChallenge {
  id: string;
  email: string;
  code: string;
  purpose: 'admin_login' | 'admin_reset' | 'user_forgot';
  userId?: string;
  expiresAt: number;
  tries: number;
}

interface AviatorRound {
  id: string;
  userId: string;
  bet: number;
  crashPoint: number;
  cashedOut: boolean;
  finished: boolean;
  createdAt: number;
}

interface InteractiveRound {
  id: string;
  userId: string;
  gameId: 'mines' | 'penalty' | 'tower' | 'hilo';
  mode: 'trial' | 'bet';
  bet: number;
  baseStake: number;
  multiplier: number;
  finished: boolean;
  cashedOut: boolean;
  // Game-specific server state
  bombsCount?: number;
  revealedTiles?: number[];
  bombTiles?: number[];
  step?: number;
  maxSteps?: number;
  lastKeeperDir?: 'LEFT' | 'CENTER' | 'RIGHT';
  floor?: number;
  maxFloors?: number;
  lastTrapCol?: number;
  currentCard?: number;
  cardHistory?: number[];
  streak?: number;
  createdAt: number;
}

interface DatabaseSchema {
  users: StoredUser[];
  sessions: Record<string, string>; // token -> userId
  userSessions?: Record<string, UserSessionRecord>;
  adminCredential: {
    email: string;
    passwordHash: string; // salt:sha256Hex
    initialized: boolean;
  };
  adminSessions: Record<string, AdminSession>;
  adminMagicLinks: AdminMagicLink[];
  adminLockState: {
    wrongTries: number;
    locked: boolean;
    lockedAt: number | null;
    lockedUntil: number | null;
  };
  otpChallenges: PendingOtpChallenge[];
  requests: ApprovalRequest[];
  paymentRecords: PaymentRecord[];
  transactions: TransactionItem[];
  vaults: SavingsVault[];
  chamas: ChamaCircle[];
  config: GameConfig;
  appSettings: AppSettings;
  paymentMethods: PaymentMethodConfig[];
  gamesCatalog: GameDefinition[];
  jobsCatalog: JobDefinition[];
  levelsCatalog: LevelDefinition[];
  quizQuestions: QuizQuestion[];
  dailyTriviaQuestions: QuizQuestion[];
  wordPuzzleWords: WordPuzzleItem[];
  promoCodes: PromoCode[];
  blockedMpesaCodes: string[];
  videos: VideoItem[];
  liveUpdates: LiveUpdateItem[];
  gameControls: GameControlSettings;
  aviatorHistory: number[];
  chatMessages: ChatMessage[];
  notifications: NotificationItem[];
  auditLogs: AuditLogEntry[];
  emailOutbox: EmailLogItem[];
  securityAlerts: SecurityAlertItem[];
  gameStats: Record<string, { plays: number; staked: number; payouts: number }>;
  blacklist: BlacklistEntry[];
  balanceLedger: BalanceLedgerItem[];
  staffAdmins: StoredAdminStaff[];
  lastAutoLiveAt: number;
  gamesPlayedToday: { dateKey: string; count: number };
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'bachat-db.json');
const DEFAULT_ADMIN_SESSION_MINS = 0; // Never expires (login once, stay logged in)
const DEFAULT_USER_SESSION_MINS = 1440; // 24 hours default
const ADMIN_OTP_EXPIRY_MS = 5 * 60 * 1000;
const USER_FORGOT_EXPIRY_MS = 10 * 60 * 1000;

const DEFAULT_FREE_TRIALS_BY_GAME: Record<string, number> = {
  spin: 1,
  scratch: 1,
  math: 1,
  checkin: 1,
  quiz: 1,
  minigame: 1,
  dice: 1,
  evenodd: 1,
  trivia: 1,
  aviator: 99,
  watch: 10,
  memory: 1,
  lucky_numbers: 1,
  daily_trivia: 1,
  dice_solo: 1,
  coin_solo: 1,
  word_puzzle: 1,
  tap_coin: 1,
  mines: 1,
  plinko: 1,
  penalty: 1,
  tower: 1,
  hilo: 1,
};

const DEFAULT_HAPPY_HOUR: HappyHourConfig = {
  enabled: false,
  title: 'Nairobi Happy Hour 2X',
  multiplier: 2,
  startTime: '18:00',
  endTime: '21:00',
};

const DEFAULT_BALANCE_MILESTONE_NOTIFY: BalanceMilestoneSettings = {
  enabled: true,
  amounts: [1000, 1500, 2000],
  messageTemplate:
    'Continue playing to withdraw remaining KES {remaining}! (Your balance is KES {balance}, min withdrawal is KES {minWithdraw}).',
  notifyOnWithdrawReached: true,
  withdrawReachedMessage:
    'Congratulations {name}! Your balance has reached KES {balance} (min withdrawal KES {minWithdraw}). You can now withdraw straight to M-Pesa!',
};

const DEFAULT_LEADERBOARD_CONFIG: LeaderboardConfig = {
  enabled: true,
  title: 'Weekly Top Savers & Earners',
  prizes: {
    first: 500,
    second: 250,
    third: 100,
  },
};

const DEFAULT_PAYOUT_CIRCUIT_BREAKER: PayoutCircuitBreakerConfig = {
  enabled: false,
  hourlyLimitKes: 25000,
  dailyLimitKes: 100000,
  tripped: false,
};

// Precomputed salted hash (zero plaintext password stored in source code).
// If process.env.ADMIN_INITIAL_PASSWORD is provided, startup initializes from that env var.
const INITIAL_ADMIN_SEED_HASH =
  'bachat_adm_v2:6e56e5c5a7432a99c62e84f22c99e6bb9f426f94e2c260d55e11eb34f82e3b7a';

const AVATAR_COLORS = [
  '#10B981',
  '#F59E0B',
  '#8B5CF6',
  '#3B82F6',
  '#EC4899',
  '#14B8A6',
  '#F97316',
  '#6366F1',
];

const DEFAULT_CONFIG: GameConfig = {
  signupBonus: 500,
  referralBonus: 150,
  dailyCheckInAmount: 50,
  unlockFee: 50,
  checkinUnlockFee: 50,
  cooldownHours: 12,
  dailyEarningCap: 500,
  minDeposit: 10,
  maxDeposit: 100000,
  minWithdraw: 2500,
  maxWithdraw: 1000000,
  spinPrizes: [50, 100, 20, 500, 30, 150, 10, 250],
  scratchPrizes: [50, 100, 150, 250, 500],
  quizReward: 40,
  mathReward: 60,
  watchReward: 20,
  memoryReward: 20,
  jobRewards: {
    dataEntry: 500,
    watchAds: 200,
    survey: 300,
  },
  levelPrices: {
    2: 500,
    3: 1000,
    4: 2000,
  },
};

const DEFAULT_APP_SETTINGS: AppSettings = {
  appName: 'BACHAT',
  tagline: 'SAVE, EARN AND GROW',
  descriptionTitle: 'Kenya Mobile Savings & Instant Rewards',
  descriptionBody:
    'Build your daily KES savings habit across Kenya. Play Spin Wheel, Gold Scratch Card, Memory Match, Lucky Numbers, Daily Trivia, Word Puzzle, Tap The Coin & Aviator, complete local micro-jobs, and withdraw straight to M-Pesa.',
  welcomeBonusText: 'Get KES 500 Welcome Bonus on Sign Up',
  whatsappPhone: '254710839840',
  whatsappPhone2: '254185563084',
  adminEmail: 'barracko009@gmail.com',
  bannerText: 'Welcome to BACHAT Kenya! New 7 Daily Free-Trial Games & Instant M-Pesa STK Ready.',
  bannerActive: true,
  adPopup: {
    active: false,
    title: 'Weekend Double Rewards',
    body: 'Try all 7 Daily Games with 1 Free Trial every day at 12:00 AM EAT!',
    ctaLabel: 'Play Now',
  },
  glowEffects: {
    titleGlow: true,
    taglineGlow: true,
    headingGlow: true,
    greetingGlow: true,
    descFrameGlow: true,
    cardHoverGlow: true,
  },
  autoLiveUpdates: {
    enabled: true,
    intervalSec: 25,
    names: ['Kevin', 'Mary', 'Wanjiku', 'Otieno', 'Faith', 'Brian', 'Amina', 'Daniel', 'Mercy', 'Peter'],
    minAmount: 100,
    maxAmount: 1500,
  },
  features: {
    gamesEnabled: true,
    jobsEnabled: true,
    referralsEnabled: true,
    checkInEnabled: true,
    promoCodesEnabled: true,
    withdrawalsEnabled: true,
  },
  maintenanceMode: false,
  maintenanceMessage: 'BACHAT is undergoing a quick scheduled upgrade. We will be back online shortly!',
  minAppVersion: '1.0.0',
  forceUpdate: false,
  updateUrl: 'https://play.google.com/store',
  adminSessionDurationMins: DEFAULT_ADMIN_SESSION_MINS,
  userSessionDurationMins: DEFAULT_USER_SESSION_MINS,
  userAppPaused: false,
  userAppPauseMessage: 'App Paused - Try Again Later. Our team is performing a scheduled update.',
  freeTrialsByGame: DEFAULT_FREE_TRIALS_BY_GAME,
  happyHour: DEFAULT_HAPPY_HOUR,
  aiChatEnabled: true,
  balanceMilestoneNotify: DEFAULT_BALANCE_MILESTONE_NOTIFY,
  leaderboardConfig: DEFAULT_LEADERBOARD_CONFIG,
  depositTurnoverMultiplier: 0,
  payoutCircuitBreaker: DEFAULT_PAYOUT_CIRCUIT_BREAKER,
};

const DEFAULT_PAYMENT_METHODS: PaymentMethodConfig[] = [
  {
    id: 'mpesa_stk',
    name: 'M-Pesa STK Push',
    enabled: true,
    isDefault: true,
    order: 1,
    instructions: 'Enter your Safaricom M-Pesa number and approve the prompt on your phone.',
    feeType: 'fixed',
    feeValue: 0,
    minDeposit: 10,
    maxDeposit: 100000,
    minWithdraw: 2500,
    maxWithdraw: 1000000,
    approvalRule: 'pending_admin',
    details: {
      tillNumber: '1918092',
      stkShortcode: '1918092',
      stkMode: 'render_daraja',
    },
  },
  {
    id: 'main_balance',
    name: 'Main Balance',
    enabled: true,
    isDefault: false,
    order: 2,
    instructions: 'Pay directly using funds already available in your BACHAT Main Wallet.',
    feeType: 'fixed',
    feeValue: 0,
    minDeposit: 10,
    maxDeposit: 100000,
    minWithdraw: 2500,
    maxWithdraw: 1000000,
    approvalRule: 'pending_admin',
    details: {
      extraNote: 'Deducts from your available Main Balance.',
    },
  },
  {
    id: 'mpesa_till',
    name: 'M-Pesa Till Manual',
    enabled: true,
    isDefault: false,
    order: 3,
    instructions: 'Go to Lipa na M-Pesa -> Buy Goods & Services -> Till 1918092 -> Enter M-Pesa Code.',
    feeType: 'fixed',
    feeValue: 0,
    minDeposit: 10,
    maxDeposit: 100000,
    minWithdraw: 2500,
    maxWithdraw: 1000000,
    approvalRule: 'pending_admin',
    details: {
      tillNumber: '1918092',
      accountName: 'BACHAT KENYA',
    },
  },
  {
    id: 'mpesa_paybill',
    name: 'M-Pesa Paybill Manual',
    enabled: true,
    isDefault: false,
    order: 4,
    instructions: 'Lipa na M-Pesa -> Paybill -> Enter Business No. & Account, then submit Transaction Code.',
    feeType: 'fixed',
    feeValue: 0,
    minDeposit: 10,
    maxDeposit: 100000,
    minWithdraw: 2500,
    maxWithdraw: 1000000,
    approvalRule: 'pending_admin',
    details: {
      paybillNumber: '522533',
      accountName: 'BACHAT#USERNAME',
    },
  },
  {
    id: 'bank_transfer',
    name: 'Bank Transfer',
    enabled: false,
    isDefault: false,
    order: 5,
    instructions: 'Transfer via PesaLink/EFT and upload your bank reference code for Admin confirmation.',
    feeType: 'fixed',
    feeValue: 0,
    minDeposit: 100,
    maxDeposit: 100000,
    minWithdraw: 2500,
    maxWithdraw: 1000000,
    approvalRule: 'pending_admin',
    details: {
      bankName: 'KCB Bank Kenya',
      bankAccount: '1290485712',
      bankBranch: 'Moi Avenue, Nairobi',
    },
  },
  {
    id: 'cash_other',
    name: 'Cash / Agent Other',
    enabled: false,
    isDefault: false,
    order: 6,
    instructions: 'Deposit via verified BACHAT Kenya Agent and submit receipt code.',
    feeType: 'fixed',
    feeValue: 0,
    minDeposit: 10,
    maxDeposit: 100000,
    minWithdraw: 2500,
    maxWithdraw: 1000000,
    approvalRule: 'pending_admin',
    details: {
      extraNote: 'Contact Support on WhatsApp for nearest Nairobi/Mombasa agent.',
    },
  },
];

const DEFAULT_GAMES_CATALOG: GameDefinition[] = [
  // Existing 8 core games
  {
    id: 'aviator',
    title: 'BACHAT Aviator',
    subtitle: 'Plane Crash · Cash out before crash!',
    iconKey: 'plane',
    emoji: '✈️',
    category: 'existing',
    enabled: true,
    reward: 500,
    unlockPrice: 0,
    freeTrialsPerDay: 99,
    winChancePct: 55,
    difficulty: 'medium',
    dailyMaxWin: 5000,
    bgGradient: 'from-[#3B0D1E] to-[#170610] border-rose-400/45',
  },
  {
    id: 'spin',
    title: 'Spin Wheel',
    subtitle: 'Purple & Gold Prize Wheel',
    iconKey: 'disc',
    emoji: '🎡',
    category: 'existing',
    enabled: true,
    reward: 500,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 100,
    difficulty: 'easy',
    dailyMaxWin: 1000,
    bgGradient: 'from-[#2A0E52] to-[#17072E] border-amber-400/35',
  },
  {
    id: 'scratch',
    title: 'Gold Scratch Card',
    subtitle: 'Glowing Gold Instant Reveal',
    iconKey: 'sparkles',
    emoji: '🪙',
    category: 'existing',
    enabled: true,
    reward: 500,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 100,
    difficulty: 'easy',
    dailyMaxWin: 1000,
    bgGradient: 'from-[#2B1F06] to-[#140F04] border-amber-400/40',
  },
  {
    id: 'minigame',
    title: 'Mini Games',
    subtitle: 'Dice (1–6), Coin Flip & Even/Odd (1–20)',
    iconKey: 'gamepad',
    emoji: '🎲',
    category: 'existing',
    enabled: true,
    reward: 200,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 50,
    difficulty: 'medium',
    dailyMaxWin: 2000,
    bgGradient: 'from-[#2D115E] to-[#160830] border-purple-400/35',
  },
  {
    id: 'quiz',
    title: 'Kenya Smart Quiz',
    subtitle: 'Blue-Green Financial Trivia',
    iconKey: 'help',
    emoji: '❓',
    category: 'existing',
    enabled: true,
    reward: 40,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 100,
    difficulty: 'easy',
    dailyMaxWin: 500,
    bgGradient: 'from-[#073E40] to-[#042426] border-teal-400/35',
  },
  {
    id: 'math',
    title: 'Math Game',
    subtitle: 'Keypad 1–9 Speed Math',
    iconKey: 'calculator',
    emoji: '🧮',
    category: 'existing',
    enabled: true,
    reward: 60,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 100,
    difficulty: 'medium',
    dailyMaxWin: 500,
    bgGradient: 'from-[#0E245C] to-[#071538] border-blue-400/35',
  },
  {
    id: 'watch',
    title: 'Watch & Earn',
    subtitle: 'Watch Kenyan Finance Clips',
    iconKey: 'play',
    emoji: '🎬',
    category: 'existing',
    enabled: true,
    reward: 20,
    unlockPrice: 0,
    freeTrialsPerDay: 10,
    winChancePct: 100,
    difficulty: 'easy',
    dailyMaxWin: 300,
    bgGradient: 'from-[#0D2E20] to-[#081711] border-emerald-400/35',
  },
  // CHANGE 24: 7 Daily-Trial Games (Admin Approve First on Unlock)
  {
    id: 'memory',
    title: 'Memory Match',
    subtitle: 'Match 6 pairs in 60s · Win KES 20',
    iconKey: 'brain',
    emoji: '🧠',
    category: 'new_trial',
    enabled: true,
    reward: 20,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 100,
    difficulty: 'medium',
    dailyMaxWin: 200,
    bgGradient: 'from-[#0F2C22] to-[#081711] border-emerald-400/35',
  },
  {
    id: 'lucky_numbers',
    title: 'Lucky Numbers',
    subtitle: 'Pick 3 numbers (1–30) · Win KES 50',
    iconKey: 'hash',
    emoji: '🔢',
    category: 'new_trial',
    enabled: true,
    reward: 50,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 45,
    difficulty: 'medium',
    dailyMaxWin: 300,
    bgGradient: 'from-[#2A1B08] to-[#120B03] border-amber-400/40',
  },
  {
    id: 'daily_trivia',
    title: 'Daily Trivia',
    subtitle: '10 Questions · Score 8/10 = KES 100',
    iconKey: 'trophy',
    emoji: '🏆',
    category: 'new_trial',
    enabled: true,
    reward: 100,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 100,
    difficulty: 'medium',
    dailyMaxWin: 300,
    bgGradient: 'from-[#08303B] to-[#041920] border-cyan-400/40',
  },
  {
    id: 'dice_solo',
    title: 'Dice Roll (Get 6)',
    subtitle: 'Roll the dice · Land 6 = KES 50',
    iconKey: 'dices',
    emoji: '🎲',
    category: 'new_trial',
    enabled: true,
    reward: 50,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 35,
    difficulty: 'medium',
    dailyMaxWin: 250,
    bgGradient: 'from-[#2E104E] to-[#150726] border-purple-400/40',
  },
  {
    id: 'coin_solo',
    title: 'Coin Flip Bonus',
    subtitle: 'Heads or Tails · Correct = KES 40',
    iconKey: 'coins',
    emoji: '🪙',
    category: 'new_trial',
    enabled: true,
    reward: 40,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 50,
    difficulty: 'easy',
    dailyMaxWin: 200,
    bgGradient: 'from-[#261E07] to-[#120E03] border-yellow-400/40',
  },
  {
    id: 'word_puzzle',
    title: 'Word Puzzle',
    subtitle: 'Unscramble Kenya Words · Win KES 30',
    iconKey: 'type',
    emoji: '🔤',
    category: 'new_trial',
    enabled: true,
    reward: 30,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 100,
    difficulty: 'easy',
    dailyMaxWin: 180,
    bgGradient: 'from-[#0D253F] to-[#071222] border-blue-400/40',
  },
  {
    id: 'tap_coin',
    title: 'Tap The Coin',
    subtitle: '50 taps in 20 sec · Win KES 20',
    iconKey: 'zap',
    emoji: '⚡',
    category: 'new_trial',
    enabled: true,
    reward: 20,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 100,
    difficulty: 'easy',
    dailyMaxWin: 150,
    bgGradient: 'from-[#162C12] to-[#0A1408] border-lime-400/40',
  },
  // 5 Interactive Multiplier & Arcade Games
  {
    id: 'mines',
    title: 'Mines Treasure',
    subtitle: '5×5 Grid · Avoid bombs & Cash Out',
    iconKey: 'bomb',
    emoji: '💣',
    category: 'new_trial',
    enabled: true,
    locked: false,
    reward: 50,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 60,
    difficulty: 'medium',
    dailyMaxWin: 1000,
    minBet: 10,
    maxBet: 500,
    bgGradient: 'from-[#0E2B2E] to-[#061416] border-teal-400/40',
  },
  {
    id: 'plinko',
    title: 'Plinko Drop',
    subtitle: 'Peg Pyramid · Hit up to 5× slots',
    iconKey: 'target',
    emoji: '🟡',
    category: 'new_trial',
    enabled: true,
    locked: false,
    reward: 40,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 55,
    difficulty: 'easy',
    dailyMaxWin: 800,
    minBet: 10,
    maxBet: 500,
    multipliers: [5, 2.5, 1.5, 1.1, 0.5, 1.1, 1.5, 2.5, 5],
    bgGradient: 'from-[#2A1046] to-[#130624] border-fuchsia-400/40',
  },
  {
    id: 'penalty',
    title: 'Penalty Shootout',
    subtitle: 'Beat the Keeper · Up to 15× streak',
    iconKey: 'goal',
    emoji: '⚽',
    category: 'new_trial',
    enabled: true,
    locked: false,
    reward: 50,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 60,
    difficulty: 'medium',
    dailyMaxWin: 1000,
    minBet: 10,
    maxBet: 500,
    multipliers: [1.8, 3.2, 5.5, 9.0, 15.0],
    bgGradient: 'from-[#0B2D1B] to-[#05150C] border-emerald-400/40',
  },
  {
    id: 'tower',
    title: 'Tower Climb',
    subtitle: '6 Floors · Pick safe chest & Cash Out',
    iconKey: 'tower',
    emoji: '🗼',
    category: 'new_trial',
    enabled: true,
    locked: false,
    reward: 50,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 62,
    difficulty: 'medium',
    dailyMaxWin: 1000,
    minBet: 10,
    maxBet: 500,
    multipliers: [1.4, 2.0, 2.9, 4.2, 6.5, 10.0],
    bgGradient: 'from-[#2C1B09] to-[#140B03] border-amber-400/40',
  },
  {
    id: 'hilo',
    title: 'Hi-Lo Streak',
    subtitle: 'Higher or Lower Card · Stack Multipliers',
    iconKey: 'cards',
    emoji: '🃏',
    category: 'new_trial',
    enabled: true,
    locked: false,
    reward: 40,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    winChancePct: 60,
    difficulty: 'easy',
    dailyMaxWin: 800,
    minBet: 10,
    maxBet: 500,
    bgGradient: 'from-[#161B42] to-[#090B20] border-indigo-400/40',
  },
];

const DEFAULT_JOBS_CATALOG: JobDefinition[] = [
  {
    id: 'dataEntry',
    title: 'Data Entry',
    description: 'Verify Kenyan retail receipt codes and merchant totals.',
    reward: 500,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    enabled: true,
    kind: 'dataEntry',
  },
  {
    id: 'watchAds',
    title: 'Watch Ads',
    description: 'View a 6-second partner spotlight ad to earn.',
    reward: 200,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    enabled: true,
    kind: 'watchAds',
  },
  {
    id: 'survey',
    title: 'Survey',
    description: 'Answer 2 quick questions about mobile savings in Kenya.',
    reward: 300,
    unlockPrice: 50,
    freeTrialsPerDay: 1,
    enabled: true,
    kind: 'survey',
  },
];

const DEFAULT_LEVELS_CATALOG: LevelDefinition[] = [
  {
    level: 1,
    label: 'Level 1 · Starter',
    price: 0,
    perk: 'Access starter micro-jobs & daily free-trial games',
    dailyEarningLimit: 500,
    withdrawalLimit: 10000,
  },
  {
    level: 2,
    label: 'Level 2 · Builder',
    price: 500,
    perk: 'Priority M-Pesa payouts, 2× daily limits & Builder badge',
    dailyEarningLimit: 1500,
    withdrawalLimit: 50000,
  },
  {
    level: 3,
    label: 'Level 3 · Pro',
    price: 1000,
    perk: 'VIP tasks, faster approvals & higher daily withdrawal cap',
    dailyEarningLimit: 3500,
    withdrawalLimit: 250000,
  },
  {
    level: 4,
    label: 'Level 4 · Executive',
    price: 2000,
    perk: 'Maximum earnings tier, KES 1,000,000 withdrawal limit & VIP priority',
    dailyEarningLimit: 10000,
    withdrawalLimit: 1000000,
  },
];

const DEFAULT_QUIZ_QUESTIONS: QuizQuestion[] = [
  {
    id: 'qq-1',
    q: 'What is the official currency of Kenya?',
    options: ['Kenyan Shilling (KES)', 'Tanzanian Shilling', 'Ugandan Shilling', 'East African Dollar'],
    answer: 0,
  },
  {
    id: 'qq-2',
    q: 'Which Kenyan mobile money platform launched in 2007 and transformed digital payments?',
    options: ['M-Pesa', 'PayPal Kenya', 'Western Union', 'SwiftPay'],
    answer: 0,
  },
  {
    id: 'qq-3',
    q: 'What does the 50/30/20 budgeting rule recommend saving or investing each month?',
    options: ['5%', '10%', '20%', '50%'],
    answer: 2,
  },
  {
    id: 'qq-4',
    q: 'Which city is known as the Silicon Savannah and capital of Kenya?',
    options: ['Mombasa', 'Kisumu', 'Nairobi', 'Eldoret'],
    answer: 2,
  },
  {
    id: 'qq-5',
    q: 'What is the main benefit of an emergency savings fund?',
    options: [
      'Avoid high-interest debt during surprises',
      'Spend faster on impulse buys',
      'Reduce bank interest to zero',
      'Skip tracking expenses',
    ],
    answer: 0,
  },
  {
    id: 'qq-6',
    q: 'In BACHAT, what does your Daily Check-In streak reward you with?',
    options: ['Points only', 'Direct KES rewards', 'Coupons only', 'Nothing'],
    answer: 1,
  },
];

const DEFAULT_DAILY_TRIVIA: QuizQuestion[] = [
  {
    id: 'dt-1',
    q: 'Which mountain is the highest peak in Kenya?',
    options: ['Mount Kilimanjaro', 'Mount Kenya', 'Mount Elgon', 'Aberdare'],
    answer: 1,
  },
  {
    id: 'dt-2',
    q: 'What is the M-Pesa Buy Goods feature called?',
    options: ['Lipa na M-Pesa Till', 'Pochi la Biashara Only', 'Fuliza', 'M-Shwari'],
    answer: 0,
  },
  {
    id: 'dt-3',
    q: 'How many counties does Kenya have under the 2010 Constitution?',
    options: ['42', '47', '50', '36'],
    answer: 1,
  },
  {
    id: 'dt-4',
    q: 'What Kenyan term means "pulling together" for community savings?',
    options: ['Harambee', 'Chama', 'Boda', 'Huduma'],
    answer: 0,
  },
  {
    id: 'dt-5',
    q: 'Which ocean borders Kenya to the southeast?',
    options: ['Atlantic Ocean', 'Pacific Ocean', 'Indian Ocean', 'Arctic Ocean'],
    answer: 2,
  },
  {
    id: 'dt-6',
    q: 'What is an informal rotating savings group commonly called in Kenya?',
    options: ['Chama', 'Duka', 'Matatu', 'Shamba'],
    answer: 0,
  },
  {
    id: 'dt-7',
    q: 'Which Kenyan national park lies right next to Nairobi CBD?',
    options: ['Tsavo East', 'Nairobi National Park', 'Amboseli', 'Samburu'],
    answer: 1,
  },
  {
    id: 'dt-8',
    q: 'What does ROI stand for in personal finance?',
    options: ['Rate of Inflation', 'Return on Investment', 'Risk of Income', 'Reserve on Interest'],
    answer: 1,
  },
  {
    id: 'dt-9',
    q: 'Which lake is the largest freshwater lake in Africa, bordering western Kenya?',
    options: ['Lake Turkana', 'Lake Naivasha', 'Lake Victoria', 'Lake Baringo'],
    answer: 2,
  },
  {
    id: 'dt-10',
    q: 'In Kenya, what is the minimum deposit on BACHAT?',
    options: ['KES 1', 'KES 10', 'KES 500', 'KES 1,000'],
    answer: 1,
  },
];

const DEFAULT_WORD_PUZZLES: WordPuzzleItem[] = [
  { id: 'wp-1', word: 'NAIROBI', hint: 'Kenya capital city (Silicon Savannah)' },
  { id: 'wp-2', word: 'SAVINGS', hint: 'Money kept aside to grow' },
  { id: 'wp-3', word: 'HARAMBEE', hint: 'Kenyan spirit of pulling together' },
  { id: 'wp-4', word: 'BACHAT', hint: 'Save. Earn. Grow. app name' },
  { id: 'wp-5', word: 'MOMBASA', hint: 'Coastal port city in Kenya' },
  { id: 'wp-6', word: 'PROFIT', hint: 'Positive financial gain' },
];

const DEFAULT_GAME_CONTROLS: GameControlSettings = {
  spin: { mode: 'random', controlMode: 'random', queue: [] },
  dice: { mode: 'random', queue: [] },
  coin: { mode: 'random', queue: [] },
  evenodd: { mode: 'random', queue: [] },
  aviator: { mode: 'random', queue: [] },
  lucky_numbers: { mode: 'random', winningNumbers: [7, 14, 21] },
  mines: { mode: 'random', queue: [] },
  plinko: { mode: 'random', queue: [] },
  penalty: { mode: 'random', queue: [] },
  tower: { mode: 'random', queue: [] },
  hilo: { mode: 'random', queue: [] },
};

const DEFAULT_VIDEOS: VideoItem[] = [
  {
    id: 'vid-1',
    title: 'Smart M-Pesa Budgeting for Daily Savers',
    category: 'Finance · Kenya',
    durationSec: 12,
    reward: 20,
    thumbnail: '/src/assets/images/video_thumb_savings_1794924179706.jpg',
    summary: 'Learn the 50/30/20 rule tailored for mobile money wallets and automated daily saving habits.',
  },
  {
    id: 'vid-2',
    title: 'Growing a Nairobi Side Hustle with Mobile Payments',
    category: 'Business · Growth',
    durationSec: 15,
    reward: 20,
    thumbnail: '/src/assets/images/video_thumb_business_1794924182369.jpg',
    summary: 'How Kenyan entrepreneurs separate business float from personal spending to scale faster.',
  },
  {
    id: 'vid-3',
    title: 'Compounding Micro-Earnings into Real Capital',
    category: 'Wealth · Strategy',
    durationSec: 10,
    reward: 20,
    thumbnail: '/src/assets/images/video_thumb_growth_1794924181201.jpg',
    summary: 'Turn daily KES 50 check-ins and micro-task earnings into steady monthly savings.',
  },
];

const DEFAULT_LIVE_UPDATES: LiveUpdateItem[] = [
  {
    id: 'upd-1',
    name: 'Kevin',
    amount: 200,
    message: 'Kevin just won KES 200 on Daily Trivia',
    timeLabel: 'Just now',
    avatarColor: '#10B981',
    source: 'auto',
    createdAt: new Date().toISOString(),
  },
  {
    id: 'upd-2',
    name: 'Mary',
    amount: 500,
    message: 'Mary just won KES 500 on Gold Spin Wheel',
    timeLabel: '2m ago',
    avatarColor: '#F59E0B',
    source: 'auto',
    createdAt: new Date().toISOString(),
  },
  {
    id: 'upd-3',
    name: 'Wanjiku',
    amount: 2500,
    message: 'Wanjiku withdrew KES 2,500 via M-Pesa Payout',
    timeLabel: '5m ago',
    avatarColor: '#8B5CF6',
    source: 'manual',
    createdAt: new Date().toISOString(),
  },
];

function getNairobiDateKey(nowMs = Date.now()): string {
  const eatMs = nowMs + 3 * 60 * 60 * 1000;
  return new Date(eatMs).toISOString().slice(0, 10);
}

function getNextNairobiMidnightMs(nowMs = Date.now()): number {
  const EAT_OFFSET = 3 * 60 * 60 * 1000;
  const eatDay = Math.floor((nowMs + EAT_OFFSET) / 86400000);
  return (eatDay + 1) * 86400000 - EAT_OFFSET;
}

function hashAdminPassword(password: string, existingSalt?: string): string {
  const salt = existingSalt || crypto.randomBytes(12).toString('hex');
  const digest = crypto
    .createHash('sha256')
    .update(`bachat-admin-v2:${salt}:${password}`)
    .digest('hex');
  return `${salt}:${digest}`;
}

function verifyAdminPasswordHash(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const actual = hashAdminPassword(password, salt).split(':')[1];
  try {
    return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expectedHex, 'hex'));
  } catch {
    return false;
  }
}

function hashPassword(password: string): string {
  return crypto.createHash('sha256').update(`bachat-kenya:${password}`).digest('hex');
}

function isStrongPassword(password: string): boolean {
  if (password.length < 8) return false;
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumber = /\d/.test(password);
  const hasSpecial = /[^a-zA-Z0-9]/.test(password);
  return hasLetter && hasNumber && hasSpecial;
}

function createEmptyDb(): DatabaseSchema {
  const envAdminPass = process.env.ADMIN_INITIAL_PASSWORD;
  const initialHash = envAdminPass ? hashAdminPassword(envAdminPass) : INITIAL_ADMIN_SEED_HASH;

  return {
    users: [],
    sessions: {},
    userSessions: {},
    adminCredential: {
      email: 'admin@bachat.com',
      passwordHash: initialHash,
      initialized: Boolean(envAdminPass),
    },
    adminSessions: {},
    adminMagicLinks: [],
    adminLockState: {
      wrongTries: 0,
      locked: false,
      lockedAt: null,
      lockedUntil: null,
    },
    otpChallenges: [],
    requests: [],
    paymentRecords: [],
    transactions: [],
    vaults: [],
    chamas: [],
    config: DEFAULT_CONFIG,
    appSettings: DEFAULT_APP_SETTINGS,
    paymentMethods: DEFAULT_PAYMENT_METHODS,
    gamesCatalog: DEFAULT_GAMES_CATALOG,
    jobsCatalog: DEFAULT_JOBS_CATALOG,
    levelsCatalog: DEFAULT_LEVELS_CATALOG,
    quizQuestions: DEFAULT_QUIZ_QUESTIONS,
    dailyTriviaQuestions: DEFAULT_DAILY_TRIVIA,
    wordPuzzleWords: DEFAULT_WORD_PUZZLES,
    promoCodes: [
      {
        id: 'promo-1',
        code: 'BACHAT100',
        bonusAmount: 100,
        maxUses: 100,
        usedBy: [],
        expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ],
    blockedMpesaCodes: ['FAKE1234', 'TEST0000', '00000000'],
    videos: DEFAULT_VIDEOS,
    liveUpdates: DEFAULT_LIVE_UPDATES,
    gameControls: DEFAULT_GAME_CONTROLS,
    aviatorHistory: [2.14, 1.42, 4.85, 1.18, 3.05],
    chatMessages: [],
    notifications: [],
    auditLogs: [],
    emailOutbox: [],
    securityAlerts: [],
    gameStats: {},
    blacklist: [],
    balanceLedger: [],
    staffAdmins: [],
    lastAutoLiveAt: Date.now(),
    gamesPlayedToday: { dateKey: getNairobiDateKey(), count: 0 },
  };
}

function normalizeKenyanPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[\s\-()]/g, '');
  if (!cleaned) return null;

  let localNine = '';
  if (/^\+254([71]\d{8})$/.test(cleaned)) {
    localNine = cleaned.slice(4);
  } else if (/^254([71]\d{8})$/.test(cleaned)) {
    localNine = cleaned.slice(3);
  } else if (/^0([71]\d{8})$/.test(cleaned)) {
    localNine = cleaned.slice(1);
  } else if (/^([71]\d{8})$/.test(cleaned)) {
    localNine = cleaned;
  } else {
    return null;
  }

  if (localNine === '700000000' || localNine === '100000000' || /^(\d)\1{8}$/.test(localNine)) {
    return null;
  }

  return `+254${localNine}`;
}

function isValidKenyanPhone(raw: unknown): boolean {
  return normalizeKenyanPhone(raw) !== null;
}

function normalizeUser(
  raw: Partial<StoredUser> & Pick<StoredUser, 'id' | 'fullName' | 'username' | 'email' | 'phone' | 'passwordHash'>
): StoredUser {
  const gb: Partial<Record<WalletGameId, number>> = raw.gameBalances || {};
  const fp: Partial<Record<CooldownGameId, boolean>> = raw.freePlayUsed || {};
  const cd: Partial<Record<CooldownGameId, number>> = raw.cooldownUntil || {};
  const ul: Partial<Record<CooldownGameId, boolean>> = raw.unlockedByAdmin || {};
  const resolvedPhoto = raw.photoURL || raw.avatarUrl;

  return {
    ...raw,
    photoURL: resolvedPhoto,
    avatarUrl: resolvedPhoto,
    balance: raw.balance ?? 0,
    bonusRevealed: raw.bonusRevealed ?? false,
    level: raw.level ?? 1,
    themeColor: raw.themeColor || 'green',
    soundEnabled: raw.soundEnabled ?? true,
    checkInDays: raw.checkInDays || {
      MON: false,
      TUE: false,
      WED: false,
      THU: false,
      FRI: false,
      SAT: false,
      SUN: false,
    },
    watchedVideos: raw.watchedVideos || [],
    completedJobs: raw.completedJobs || {},
    createdAt: raw.createdAt || new Date().toISOString(),
    authProvider: raw.authProvider || 'local',
    status: raw.status || 'active',
    suspendedUntil: raw.suspendedUntil ?? null,
    lastSeenAt: raw.lastSeenAt || Date.now(),
    lastLoginAt: raw.lastLoginAt || raw.lastSeenAt || Date.now(),
    lastIp: raw.lastIp || 'unknown',
    deviceInfo: raw.deviceInfo || 'Mobile / Web',
    failedStkCount: raw.failedStkCount ?? 0,
    chatBlocked: Boolean(raw.chatBlocked),
    aiMutedByAdmin: Boolean(raw.aiMutedByAdmin),
    adminNote: typeof raw.adminNote === 'string' ? raw.adminNote : undefined,
    vipTags: Array.isArray(raw.vipTags) ? raw.vipTags.map(String) : [],
    withdrawBlocked: Boolean(raw.withdrawBlocked),
    turnoverExempt: Boolean(raw.turnoverExempt),
    consecutiveWins: Number(raw.consecutiveWins) || 0,
    notifiedBalanceMilestones: Array.isArray(raw.notifiedBalanceMilestones)
      ? Array.from(
          new Set(raw.notifiedBalanceMilestones.map(Number).filter((n) => Number.isFinite(n) && n > 0))
        ).sort((a, b) => a - b)
      : [],
    notifiedWithdrawReady: Boolean(raw.notifiedWithdrawReady),
    gamesPlayedCount: raw.gamesPlayedCount ?? 0,
    dailyEarnings: raw.dailyEarnings || { dateKey: getNairobiDateKey(), amount: 0 },
    gameDailyTrials: raw.gameDailyTrials || {},
    jobDailyTrials: raw.jobDailyTrials || {},
    unlockedJobs: raw.unlockedJobs || {},
    gameBalances: {
      spin: gb.spin ?? 0,
      scratch: gb.scratch ?? 0,
      quiz: gb.quiz ?? 0,
      math: gb.math ?? 0,
      watch: gb.watch ?? 0,
      minigame: gb.minigame ?? 0,
      aviator: gb.aviator ?? 0,
      memory: gb.memory ?? 0,
      lucky_numbers: gb.lucky_numbers ?? 0,
      daily_trivia: gb.daily_trivia ?? 0,
      dice_solo: gb.dice_solo ?? 0,
      coin_solo: gb.coin_solo ?? 0,
      word_puzzle: gb.word_puzzle ?? 0,
      tap_coin: gb.tap_coin ?? 0,
      mines: gb.mines ?? 0,
      plinko: gb.plinko ?? 0,
      penalty: gb.penalty ?? 0,
      tower: gb.tower ?? 0,
      hilo: gb.hilo ?? 0,
    },
    freePlayUsed: {
      spin: fp.spin ?? false,
      scratch: fp.scratch ?? false,
      math: fp.math ?? false,
      checkin: fp.checkin ?? false,
      dice: fp.dice ?? false,
      evenodd: fp.evenodd ?? false,
      trivia: fp.trivia ?? false,
      memory: fp.memory ?? false,
      lucky_numbers: fp.lucky_numbers ?? false,
      daily_trivia: fp.daily_trivia ?? false,
      dice_solo: fp.dice_solo ?? false,
      coin_solo: fp.coin_solo ?? false,
      word_puzzle: fp.word_puzzle ?? false,
      tap_coin: fp.tap_coin ?? false,
      mines: fp.mines ?? false,
      plinko: fp.plinko ?? false,
      penalty: fp.penalty ?? false,
      tower: fp.tower ?? false,
      hilo: fp.hilo ?? false,
    },
    cooldownUntil: {
      spin: cd.spin ?? 0,
      scratch: cd.scratch ?? 0,
      math: cd.math ?? 0,
      checkin: cd.checkin ?? 0,
      dice: cd.dice ?? 0,
      evenodd: cd.evenodd ?? 0,
      trivia: cd.trivia ?? 0,
      memory: cd.memory ?? 0,
      lucky_numbers: cd.lucky_numbers ?? 0,
      daily_trivia: cd.daily_trivia ?? 0,
      dice_solo: cd.dice_solo ?? 0,
      coin_solo: cd.coin_solo ?? 0,
      word_puzzle: cd.word_puzzle ?? 0,
      tap_coin: cd.tap_coin ?? 0,
      mines: cd.mines ?? 0,
      plinko: cd.plinko ?? 0,
      penalty: cd.penalty ?? 0,
      tower: cd.tower ?? 0,
      hilo: cd.hilo ?? 0,
    },
    unlockedByAdmin: {
      spin: ul.spin ?? false,
      scratch: ul.scratch ?? false,
      math: ul.math ?? false,
      checkin: ul.checkin ?? false,
      dice: ul.dice ?? false,
      evenodd: ul.evenodd ?? false,
      trivia: ul.trivia ?? false,
      memory: ul.memory ?? false,
      lucky_numbers: ul.lucky_numbers ?? false,
      daily_trivia: ul.daily_trivia ?? false,
      dice_solo: ul.dice_solo ?? false,
      coin_solo: ul.coin_solo ?? false,
      word_puzzle: ul.word_puzzle ?? false,
      tap_coin: ul.tap_coin ?? false,
      mines: ul.mines ?? false,
      plinko: ul.plinko ?? false,
      penalty: ul.penalty ?? false,
      tower: ul.tower ?? false,
      hilo: ul.hilo ?? false,
    },
  };
}

function readDb(): DatabaseSchema {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_FILE)) {
    const initial = createEmptyDb();
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), 'utf-8');
    return initial;
  }
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<DatabaseSchema>;
    const empty = createEmptyDb();

    // Ensure any newly added default games/payment methods merge cleanly
    const existingMethods = Array.isArray(parsed.paymentMethods) ? parsed.paymentMethods : [];
    const mergedMethods = DEFAULT_PAYMENT_METHODS.map((def) => {
      const found = existingMethods.find((m) => m.id === def.id);
      return found ? { ...def, ...found, details: { ...def.details, ...(found.details || {}) } } : def;
    });

    const existingGames = Array.isArray(parsed.gamesCatalog) ? parsed.gamesCatalog : [];
    const customAndExisting = [...existingGames];
    for (const defGame of DEFAULT_GAMES_CATALOG) {
      if (!customAndExisting.some((g) => g.id === defGame.id)) {
        customAndExisting.push(defGame);
      }
    }

    const mergedFreeTrials: Record<string, number> = {
      ...DEFAULT_FREE_TRIALS_BY_GAME,
      ...(parsed.appSettings?.freeTrialsByGame || {}),
    };
    for (const g of customAndExisting) {
      if (g.id === 'minigame' && (!g.subtitle || g.subtitle.includes('Dice Only'))) {
        g.subtitle = 'Dice (1–6), Coin Flip & Even/Odd (1–20)';
      }
      if (mergedFreeTrials[g.id] === undefined) {
        mergedFreeTrials[g.id] = g.freeTrialsPerDay ?? 1;
      } else {
        g.freeTrialsPerDay = mergedFreeTrials[g.id];
      }
    }

    return {
      ...empty,
      ...parsed,
      users: Array.isArray(parsed.users) ? parsed.users.map(normalizeUser) : [],
      userSessions:
        parsed.userSessions && typeof parsed.userSessions === 'object' ? parsed.userSessions : {},
      vaults: Array.isArray(parsed.vaults) ? parsed.vaults : [],
      chamas: Array.isArray(parsed.chamas) ? parsed.chamas : [],
      adminMagicLinks: Array.isArray(parsed.adminMagicLinks) ? parsed.adminMagicLinks : [],
      adminCredential: parsed.adminCredential?.passwordHash
        ? parsed.adminCredential
        : empty.adminCredential,
      config: {
        ...DEFAULT_CONFIG,
        ...(parsed.config || {}),
        checkinUnlockFee:
          typeof parsed.config?.checkinUnlockFee === 'number' && parsed.config.checkinUnlockFee > 0
            ? parsed.config.checkinUnlockFee
            : (parsed.config?.unlockFee || DEFAULT_CONFIG.checkinUnlockFee),
        jobRewards: { ...DEFAULT_CONFIG.jobRewards, ...(parsed.config?.jobRewards || {}) },
        levelPrices: { ...DEFAULT_CONFIG.levelPrices, ...(parsed.config?.levelPrices || {}) },
      },
      appSettings: {
        ...DEFAULT_APP_SETTINGS,
        ...(parsed.appSettings || {}),
        whatsappPhone: parsed.appSettings?.whatsappPhone?.trim() || DEFAULT_APP_SETTINGS.whatsappPhone,
        whatsappPhone2: parsed.appSettings?.whatsappPhone2?.trim() || DEFAULT_APP_SETTINGS.whatsappPhone2,
        adminSessionDurationMins: 0,
        userSessionDurationMins:
          typeof parsed.appSettings?.userSessionDurationMins === 'number'
            ? parsed.appSettings.userSessionDurationMins
            : DEFAULT_USER_SESSION_MINS,
        userAppPaused: Boolean(parsed.appSettings?.userAppPaused),
        userAppPauseMessage:
          parsed.appSettings?.userAppPauseMessage || DEFAULT_APP_SETTINGS.userAppPauseMessage,
        freeTrialsByGame: mergedFreeTrials,
        happyHour: {
          ...DEFAULT_HAPPY_HOUR,
          ...(parsed.appSettings?.happyHour || {}),
        },
        aiChatEnabled:
          parsed.appSettings?.aiChatEnabled !== undefined
            ? Boolean(parsed.appSettings.aiChatEnabled)
            : true,
        balanceMilestoneNotify: {
          enabled:
            parsed.appSettings?.balanceMilestoneNotify?.enabled !== undefined
              ? Boolean(parsed.appSettings.balanceMilestoneNotify.enabled)
              : DEFAULT_BALANCE_MILESTONE_NOTIFY.enabled,
          amounts: Array.isArray(parsed.appSettings?.balanceMilestoneNotify?.amounts)
            ? Array.from(
                new Set(
                  parsed.appSettings.balanceMilestoneNotify.amounts
                    .map(Number)
                    .filter((n) => Number.isFinite(n) && n > 0)
                )
              ).sort((a, b) => a - b)
            : [...DEFAULT_BALANCE_MILESTONE_NOTIFY.amounts],
          messageTemplate:
            typeof parsed.appSettings?.balanceMilestoneNotify?.messageTemplate === 'string' &&
            parsed.appSettings.balanceMilestoneNotify.messageTemplate.trim()
              ? parsed.appSettings.balanceMilestoneNotify.messageTemplate
              : DEFAULT_BALANCE_MILESTONE_NOTIFY.messageTemplate,
          notifyOnWithdrawReached:
            parsed.appSettings?.balanceMilestoneNotify?.notifyOnWithdrawReached !== undefined
              ? Boolean(parsed.appSettings.balanceMilestoneNotify.notifyOnWithdrawReached)
              : true,
          withdrawReachedMessage:
            typeof parsed.appSettings?.balanceMilestoneNotify?.withdrawReachedMessage === 'string' &&
            parsed.appSettings.balanceMilestoneNotify.withdrawReachedMessage.trim()
              ? parsed.appSettings.balanceMilestoneNotify.withdrawReachedMessage
              : DEFAULT_BALANCE_MILESTONE_NOTIFY.withdrawReachedMessage,
        },
        leaderboardConfig: {
          enabled:
            parsed.appSettings?.leaderboardConfig?.enabled !== undefined
              ? Boolean(parsed.appSettings.leaderboardConfig.enabled)
              : DEFAULT_LEADERBOARD_CONFIG.enabled,
          title:
            typeof parsed.appSettings?.leaderboardConfig?.title === 'string' &&
            parsed.appSettings.leaderboardConfig.title.trim()
              ? parsed.appSettings.leaderboardConfig.title.trim()
              : DEFAULT_LEADERBOARD_CONFIG.title,
          prizes: {
            first: Math.max(
              0,
              Number(parsed.appSettings?.leaderboardConfig?.prizes?.first ?? DEFAULT_LEADERBOARD_CONFIG.prizes.first)
            ),
            second: Math.max(
              0,
              Number(parsed.appSettings?.leaderboardConfig?.prizes?.second ?? DEFAULT_LEADERBOARD_CONFIG.prizes.second)
            ),
            third: Math.max(
              0,
              Number(parsed.appSettings?.leaderboardConfig?.prizes?.third ?? DEFAULT_LEADERBOARD_CONFIG.prizes.third)
            ),
          },
        },
        adPopup: { ...DEFAULT_APP_SETTINGS.adPopup, ...(parsed.appSettings?.adPopup || {}) },
        glowEffects: { ...DEFAULT_APP_SETTINGS.glowEffects, ...(parsed.appSettings?.glowEffects || {}) },
        autoLiveUpdates: {
          ...DEFAULT_APP_SETTINGS.autoLiveUpdates,
          ...(parsed.appSettings?.autoLiveUpdates || {}),
        },
        features: { ...DEFAULT_APP_SETTINGS.features, ...(parsed.appSettings?.features || {}) },
        depositTurnoverMultiplier:
          typeof parsed.appSettings?.depositTurnoverMultiplier === 'number'
            ? Math.max(0, parsed.appSettings.depositTurnoverMultiplier)
            : 0,
        payoutCircuitBreaker: {
          ...DEFAULT_PAYOUT_CIRCUIT_BREAKER,
          ...(parsed.appSettings?.payoutCircuitBreaker || {}),
        },
      },
      paymentMethods: mergedMethods.sort((a, b) => a.order - b.order),
      gamesCatalog: customAndExisting,
      jobsCatalog: Array.isArray(parsed.jobsCatalog) && parsed.jobsCatalog.length > 0
        ? parsed.jobsCatalog
        : DEFAULT_JOBS_CATALOG,
      levelsCatalog: Array.isArray(parsed.levelsCatalog) && parsed.levelsCatalog.length > 0
        ? parsed.levelsCatalog
        : DEFAULT_LEVELS_CATALOG,
      quizQuestions: Array.isArray(parsed.quizQuestions) && parsed.quizQuestions.length > 0
        ? parsed.quizQuestions
        : DEFAULT_QUIZ_QUESTIONS,
      dailyTriviaQuestions: Array.isArray(parsed.dailyTriviaQuestions) && parsed.dailyTriviaQuestions.length > 0
        ? parsed.dailyTriviaQuestions
        : DEFAULT_DAILY_TRIVIA,
      wordPuzzleWords: Array.isArray(parsed.wordPuzzleWords) && parsed.wordPuzzleWords.length > 0
        ? parsed.wordPuzzleWords
        : DEFAULT_WORD_PUZZLES,
      gameControls: {
        spin: {
          mode: 'random',
          controlMode: 'random',
          queue: [],
          ...(DEFAULT_GAME_CONTROLS.spin || {}),
          ...(parsed.gameControls?.spin || {}),
        },
        dice: { ...DEFAULT_GAME_CONTROLS.dice, ...(parsed.gameControls?.dice || {}) },
        coin: { ...DEFAULT_GAME_CONTROLS.coin, ...(parsed.gameControls?.coin || {}) },
        evenodd: { ...DEFAULT_GAME_CONTROLS.evenodd, ...(parsed.gameControls?.evenodd || {}) },
        aviator: { ...DEFAULT_GAME_CONTROLS.aviator, ...(parsed.gameControls?.aviator || {}) },
        lucky_numbers: {
          ...DEFAULT_GAME_CONTROLS.lucky_numbers,
          ...(parsed.gameControls?.lucky_numbers || {}),
        },
        mines: { ...DEFAULT_GAME_CONTROLS.mines, ...(parsed.gameControls?.mines || {}) },
        plinko: { ...DEFAULT_GAME_CONTROLS.plinko, ...(parsed.gameControls?.plinko || {}) },
        penalty: { ...DEFAULT_GAME_CONTROLS.penalty, ...(parsed.gameControls?.penalty || {}) },
        tower: { ...DEFAULT_GAME_CONTROLS.tower, ...(parsed.gameControls?.tower || {}) },
        hilo: { ...DEFAULT_GAME_CONTROLS.hilo, ...(parsed.gameControls?.hilo || {}) },
      },
      liveUpdates: (Array.isArray(parsed.liveUpdates) ? parsed.liveUpdates : DEFAULT_LIVE_UPDATES).map(
        (u, idx) => ({
          ...u,
          name: u.name || u.message.split(' ')[0] || 'Member',
          avatarColor: u.avatarColor || AVATAR_COLORS[idx % AVATAR_COLORS.length],
          source: u.source || 'manual',
        })
      ),
      aviatorHistory: Array.isArray(parsed.aviatorHistory)
        ? parsed.aviatorHistory
        : [2.14, 1.42, 4.85, 1.18, 3.05],
      chatMessages: Array.isArray(parsed.chatMessages) ? parsed.chatMessages : [],
      gameStats: parsed.gameStats && typeof parsed.gameStats === 'object' ? parsed.gameStats : {},
      blacklist: Array.isArray(parsed.blacklist) ? parsed.blacklist : [],
      balanceLedger: Array.isArray(parsed.balanceLedger) ? parsed.balanceLedger : [],
      staffAdmins: Array.isArray(parsed.staffAdmins) ? parsed.staffAdmins : [],
      adminLockState: {
        wrongTries: 0,
        locked: false,
        lockedAt: null,
        lockedUntil: null,
      },
      gamesPlayedToday: parsed.gamesPlayedToday || { dateKey: getNairobiDateKey(), count: 0 },
    };
  } catch {
    const initial = createEmptyDb();
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), 'utf-8');
    return initial;
  }
}

function writeDb(db: DatabaseSchema) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2), 'utf-8');
  fs.renameSync(tmpFile, DB_FILE);
}

function sanitizeUser(user: StoredUser, db?: DatabaseSchema): UserProfile {
  const { passwordHash: _removed, withdrawPinHash, ...rest } = user;
  const resolvedPhoto = user.photoURL || user.avatarUrl || undefined;
  const base: UserProfile = {
    ...rest,
    photoURL: resolvedPhoto,
    avatarUrl: resolvedPhoto,
    needsProfileCompletion: !isValidKenyanPhone(user.phone),
    hasWithdrawPin: Boolean(withdrawPinHash),
    language: user.language === 'sw' ? 'sw' : 'en',
    hideBalance: Boolean(user.hideBalance),
  };
  if (db) {
    const today = getNairobiDateKey();
    const syncedFreePlay = { ...base.freePlayUsed };
    const syncedCooldown = { ...base.cooldownUntil };
    const trackedGames: CooldownGameId[] = [
      'spin', 'scratch', 'math', 'checkin', 'dice', 'evenodd', 'trivia',
      'memory', 'lucky_numbers', 'daily_trivia', 'dice_solo', 'coin_solo', 'word_puzzle', 'tap_coin',
    ];
    for (const gid of trackedGames) {
      const maxFree = getEffectiveFreeTrials(db, gid, 1);
      const usage = user.gameDailyTrials?.[gid];
      const usedToday = usage && usage.dateKey === today ? usage.countUsed : 0;
      const unlocked = Boolean(user.unlockedByAdmin?.[gid]);
      const legacyLocked =
        !usage &&
        Boolean(user.freePlayUsed?.[gid]) &&
        (user.cooldownUntil?.[gid] || 0) > Date.now() &&
        maxFree <= 1;
      if (unlocked) {
        syncedFreePlay[gid] = false;
        syncedCooldown[gid] = 0;
      } else if (gid === 'checkin') {
        if (maxFree <= 0 || usedToday >= maxFree || legacyLocked) {
          syncedFreePlay.checkin = true;
          syncedCooldown.checkin = getNextNairobiMidnightMs();
        } else {
          syncedFreePlay.checkin = false;
          syncedCooldown.checkin = 0;
        }
      } else if (maxFree <= 0 || legacyLocked) {
        syncedFreePlay[gid] = true;
        if (!syncedCooldown[gid] || syncedCooldown[gid] <= Date.now()) {
          syncedCooldown[gid] = Date.now() + (db.config.cooldownHours || 12) * 60 * 60 * 1000;
        }
      } else if (usedToday < maxFree) {
        syncedFreePlay[gid] = false;
        syncedCooldown[gid] = 0;
      } else {
        syncedFreePlay[gid] = true;
        if (!syncedCooldown[gid] || syncedCooldown[gid] <= Date.now()) {
          syncedCooldown[gid] = Date.now() + (db.config.cooldownHours || 12) * 60 * 60 * 1000;
        }
      }
    }
    base.freePlayUsed = syncedFreePlay;
    base.cooldownUntil = syncedCooldown;
  }
  return base;
}

let cachedGeminiClient: GoogleGenAI | null = null;
let cachedGeminiApiKey: string | undefined;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('BACHAT AI requires GEMINI_API_KEY configured on the server.');
  }
  if (!cachedGeminiClient || cachedGeminiApiKey !== apiKey) {
    cachedGeminiApiKey = apiKey;
    cachedGeminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedGeminiClient;
}

function formatKesPlain(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString('en-KE');
}

function renderBalanceMilestoneText(
  template: string,
  user: StoredUser,
  threshold: number,
  minWithdraw: number
): { text: string; remaining: number } {
  const balance = Math.max(0, Number(user.balance) || 0);
  const remaining = Math.max(0, Number((minWithdraw - balance).toFixed(2)));
  const raw = (template || DEFAULT_BALANCE_MILESTONE_NOTIFY.messageTemplate)
    .replace(/\{balance\}/gi, formatKesPlain(balance))
    .replace(/\{remaining\}/gi, formatKesPlain(remaining))
    .replace(/\{minWithdraw\}/gi, formatKesPlain(minWithdraw))
    .replace(/\{threshold\}/gi, formatKesPlain(threshold))
    .replace(/\{name\}/gi, user.fullName)
    .replace(/\{username\}/gi, `@${user.username}`);
  return { text: raw, remaining };
}

function evaluateBalanceMilestones(db: DatabaseSchema, user: StoredUser): boolean {
  const cfg = db.appSettings.balanceMilestoneNotify;
  if (!cfg || !cfg.enabled) return false;

  const minWithdraw = Math.max(1, Number(db.config.minWithdraw) || 2500);
  const bal = Number(user.balance) || 0;
  const notified = new Set<number>(
    Array.isArray(user.notifiedBalanceMilestones) ? user.notifiedBalanceMilestones : []
  );

  let stateUpdated = false;
  for (const prev of Array.from(notified)) {
    if (bal < prev * 0.75) {
      notified.delete(prev);
      stateUpdated = true;
    }
  }
  if (user.notifiedWithdrawReady && bal < minWithdraw * 0.75) {
    user.notifiedWithdrawReady = false;
    stateUpdated = true;
  }

  const amounts = Array.from(
    new Set((cfg.amounts || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))
  ).sort((a, b) => a - b);

  // Automatic "You Can Now Withdraw!" alert when reaching or exceeding minWithdraw
  if (cfg.notifyOnWithdrawReached !== false && bal >= minWithdraw && !user.notifiedWithdrawReady) {
    user.notifiedWithdrawReady = true;
    for (const a of amounts) {
      if (a <= bal) notified.add(a);
    }
    user.notifiedBalanceMilestones = Array.from(notified).sort((a, b) => a - b);

    const { text } = renderBalanceMilestoneText(
      cfg.withdrawReachedMessage || DEFAULT_BALANCE_MILESTONE_NOTIFY.withdrawReachedMessage!,
      user,
      minWithdraw,
      minWithdraw
    );

    const msg: ChatMessage = {
      id: genId('msg'),
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      sender: 'admin',
      senderLabel: 'Withdrawal Ready!',
      isAutoMilestone: true,
      milestoneAmount: minWithdraw,
      remainingToWithdraw: 0,
      text,
      createdAt: new Date().toISOString(),
    };
    db.chatMessages.push(msg);

    db.notifications.unshift({
      id: genId('ntf'),
      target: 'user',
      targetValue: user.id,
      category: 'milestone',
      title: 'You Can Now Withdraw!',
      message: text,
      createdAt: new Date().toISOString(),
    });
    db.notifications = db.notifications.slice(0, 80);
    return true;
  }

  if (amounts.length === 0) {
    if (stateUpdated) {
      user.notifiedBalanceMilestones = Array.from(notified).sort((a, b) => a - b);
    }
    return false;
  }

  const newlyReached = amounts.filter(
    (amt) => bal >= amt && !notified.has(amt) && (bal < minWithdraw || amt >= minWithdraw)
  );

  if (newlyReached.length === 0) {
    if (stateUpdated) {
      user.notifiedBalanceMilestones = Array.from(notified).sort((a, b) => a - b);
    }
    return false;
  }

  const highestAmt = newlyReached[newlyReached.length - 1];
  for (const amt of newlyReached) {
    notified.add(amt);
  }
  user.notifiedBalanceMilestones = Array.from(notified).sort((a, b) => a - b);

  const { text, remaining } = renderBalanceMilestoneText(
    cfg.messageTemplate,
    user,
    highestAmt,
    minWithdraw
  );

  const msg: ChatMessage = {
    id: genId('msg'),
    userId: user.id,
    username: user.username,
    fullName: user.fullName,
    sender: 'admin',
    senderLabel: 'Auto Milestone Alert',
    isAutoMilestone: true,
    milestoneAmount: highestAmt,
    remainingToWithdraw: remaining,
    text,
    createdAt: new Date().toISOString(),
  };
  db.chatMessages.push(msg);

  db.notifications.unshift({
    id: genId('ntf'),
    target: 'user',
    targetValue: user.id,
    category: 'milestone',
    title: remaining > 0 ? `KES ${formatKesPlain(remaining)} left to withdraw!` : 'You Can Now Withdraw!',
    message: text,
    createdAt: new Date().toISOString(),
  });
  db.notifications = db.notifications.slice(0, 80);

  return true;
}

function maskMemberName(fullName: string): string {
  const parts = String(fullName || 'Member').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'BACHAT Saver';
  const first = parts[0];
  if (parts.length === 1) {
    return first.length <= 2 ? `${first}*` : `${first.slice(0, Math.min(4, first.length))}${'*'.repeat(Math.max(1, first.length - 4))}`;
  }
  return `${first} ${parts[1].charAt(0).toUpperCase()}.`;
}

function maskMemberHandle(username: string): string {
  const clean = String(username || 'user').replace(/^@/, '');
  if (clean.length <= 3) return `@${clean.charAt(0)}***`;
  return `@${clean.slice(0, 2)}***${clean.slice(-2)}`;
}

function computeLeaderboard(db: DatabaseSchema, currentUser?: StoredUser | null): LeaderboardPayload {
  const cfg = db.appSettings.leaderboardConfig || DEFAULT_LEADERBOARD_CONFIG;
  const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const earningCategories = new Set([
    'Game Payout',
    'Jobs',
    'Check-In',
    'Bonus',
    'Promo Bonus',
    'Referral',
    'Vault Bonus',
    'Leaderboard Prize',
  ]);

  const weeklyByUser: Record<string, number> = {};
  for (const tx of db.transactions) {
    if (tx.amount <= 0 || !earningCategories.has(tx.category)) continue;
    if (tx.status !== 'completed' && tx.status !== 'approved') continue;
    const ms = new Date(tx.createdAt).getTime();
    if (Number.isFinite(ms) && ms >= sevenDaysAgoMs) {
      weeklyByUser[tx.userId] = (weeklyByUser[tx.userId] || 0) + Number(tx.amount || 0);
    }
  }

  const eligible = db.users
    .filter((u) => u.status !== 'banned')
    .map((u) => ({
      user: u,
      weeklyEarned: Math.round((weeklyByUser[u.id] || 0) * 100) / 100,
      balance: Math.round((Number(u.balance) || 0) * 100) / 100,
      gamesPlayed: Number(u.gamesPlayedCount || 0),
    }))
    .sort((a, b) => {
      if (b.weeklyEarned !== a.weeklyEarned) return b.weeklyEarned - a.weeklyEarned;
      if (b.balance !== a.balance) return b.balance - a.balance;
      return b.gamesPlayed - a.gamesPlayed;
    });

  const ranked: LeaderboardEntry[] = eligible.map((item, idx) => {
    const isMe = Boolean(currentUser && item.user.id === currentUser.id);
    return {
      rank: idx + 1,
      userId: item.user.id,
      displayName: isMe ? `${item.user.fullName} (You)` : maskMemberName(item.user.fullName),
      maskedUsername: isMe ? `@${item.user.username}` : maskMemberHandle(item.user.username),
      weeklyEarned: item.weeklyEarned,
      balance: item.balance,
      gamesPlayed: item.gamesPlayed,
      level: item.user.level,
      isCurrentUser: isMe,
    };
  });

  return {
    enabled: cfg.enabled !== false,
    title: cfg.title || DEFAULT_LEADERBOARD_CONFIG.title,
    prizes: {
      first: Number(cfg.prizes?.first ?? DEFAULT_LEADERBOARD_CONFIG.prizes.first),
      second: Number(cfg.prizes?.second ?? DEFAULT_LEADERBOARD_CONFIG.prizes.second),
      third: Number(cfg.prizes?.third ?? DEFAULT_LEADERBOARD_CONFIG.prizes.third),
    },
    topEntries: ranked.slice(0, 10),
    currentUserEntry: currentUser ? ranked.find((r) => r.userId === currentUser.id) || null : null,
  };
}

function normalizePhoneClusterKey(phone?: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits || digits.length < 7) return '';
  if (digits.startsWith('254') && digits.length >= 12) return digits.slice(0, 12);
  if (digits.startsWith('0') && digits.length >= 10) return `254${digits.slice(1, 10)}`;
  if ((digits.startsWith('7') || digits.startsWith('1')) && digits.length === 9) return `254${digits}`;
  return digits;
}

function toFraudClusterMember(u: StoredUser): FraudClusterMember {
  return {
    id: u.id,
    fullName: u.fullName,
    username: u.username,
    phone: u.phone,
    email: u.email,
    balance: u.balance,
    level: u.level,
    status: u.status,
    lastIp: u.lastIp,
    deviceFingerprint: u.deviceFingerprint,
    lastSeenAt: u.lastSeenAt,
  };
}

function computeFraudClusters(db: DatabaseSchema): FraudCluster[] {
  const clusters: FraudCluster[] = [];

  const ipGroups = new Map<string, StoredUser[]>();
  const deviceGroups = new Map<string, StoredUser[]>();
  const phoneGroups = new Map<string, Map<string, StoredUser>>();

  const addPhoneMember = (rawPhone: string | undefined, u: StoredUser) => {
    const key = normalizePhoneClusterKey(rawPhone);
    if (!key) return;
    if (!phoneGroups.has(key)) phoneGroups.set(key, new Map());
    phoneGroups.get(key)!.set(u.id, u);
  };

  for (const u of db.users) {
    const ip = String(u.lastIp || '').trim();
    if (ip && ip !== 'unknown') {
      const list = ipGroups.get(ip) || [];
      list.push(u);
      ipGroups.set(ip, list);
    }

    const fp = String(u.deviceFingerprint || '').trim();
    if (fp) {
      const list = deviceGroups.get(fp) || [];
      list.push(u);
      deviceGroups.set(fp, list);
    }

    addPhoneMember(u.phone, u);
  }

  for (const r of db.requests) {
    if (!r.meta?.mpesaPhone) continue;
    const owner = db.users.find((u) => u.id === r.userId);
    if (owner) addPhoneMember(r.meta.mpesaPhone, owner);
  }

  for (const [fp, members] of deviceGroups.entries()) {
    if (members.length < 2) continue;
    const sorted = [...members].sort((a, b) => b.balance - a.balance);
    clusters.push({
      id: `cluster-device-${fp}`,
      kind: 'device',
      matchKey: fp,
      displayValue: `Device ID #${fp}`,
      riskLevel: 'high',
      userIds: sorted.map((m) => m.id),
      totalBalance: Number(sorted.reduce((s, m) => s + (m.balance || 0), 0).toFixed(2)),
      activeCount: sorted.filter((m) => m.status === 'active').length,
      suspendedCount: sorted.filter((m) => m.status !== 'active').length,
      members: sorted.map(toFraudClusterMember),
    });
  }

  for (const [phoneKey, map] of phoneGroups.entries()) {
    const members = Array.from(map.values());
    if (members.length < 2) continue;
    const sorted = [...members].sort((a, b) => b.balance - a.balance);
    clusters.push({
      id: `cluster-phone-${phoneKey}`,
      kind: 'phone',
      matchKey: phoneKey,
      displayValue: `+${phoneKey}`,
      riskLevel: 'high',
      userIds: sorted.map((m) => m.id),
      totalBalance: Number(sorted.reduce((s, m) => s + (m.balance || 0), 0).toFixed(2)),
      activeCount: sorted.filter((m) => m.status === 'active').length,
      suspendedCount: sorted.filter((m) => m.status !== 'active').length,
      members: sorted.map(toFraudClusterMember),
    });
  }

  for (const [ip, members] of ipGroups.entries()) {
    if (members.length < 2) continue;
    const isLocalLoopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    const sorted = [...members].sort((a, b) => b.balance - a.balance);
    clusters.push({
      id: `cluster-ip-${ip}`,
      kind: 'ip',
      matchKey: ip,
      displayValue: isLocalLoopback ? `${ip} (Local/Shared)` : ip,
      riskLevel: sorted.length >= 3 || !isLocalLoopback ? 'high' : 'medium',
      userIds: sorted.map((m) => m.id),
      totalBalance: Number(sorted.reduce((s, m) => s + (m.balance || 0), 0).toFixed(2)),
      activeCount: sorted.filter((m) => m.status === 'active').length,
      suspendedCount: sorted.filter((m) => m.status !== 'active').length,
      members: sorted.map(toFraudClusterMember),
    });
  }

  clusters.sort((a, b) => {
    if (a.riskLevel !== b.riskLevel) return a.riskLevel === 'high' ? -1 : 1;
    if (b.members.length !== a.members.length) return b.members.length - a.members.length;
    return b.totalBalance - a.totalBalance;
  });

  return clusters;
}

function buildBachatAiPromptContext(db: DatabaseSchema, user: StoredUser) {
  const minW = db.config.minWithdraw || 2500;
  const remainingToWithdraw = Math.max(0, Number((minW - user.balance).toFixed(2)));
  const totalGameWallets = Object.values(user.gameBalances || {}).reduce(
    (s, v) => s + (Number(v) || 0),
    0
  );

  // Compact 4-turn history for ultra-fast <1s TTFT
  const rawThread = db.chatMessages.filter((m) => m.userId === user.id);
  const priorMessages =
    rawThread.length > 0 && rawThread[rawThread.length - 1].sender === 'user'
      ? rawThread.slice(0, -1).slice(-4)
      : rawThread.slice(-4);

  const geminiHistory: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  for (const m of priorMessages) {
    const role: 'user' | 'model' = m.sender === 'user' ? 'user' : 'model';
    const textPart =
      m.sender === 'user'
        ? m.text
        : m.isAutoMilestone
          ? `[Auto Alert]: ${m.text}`
          : m.sender === 'admin'
            ? `[Admin]: ${m.text}`
            : m.text;
    const prev = geminiHistory[geminiHistory.length - 1];
    if (prev && prev.role === role) {
      prev.parts[0].text += `\n${textPart}`;
    } else if (geminiHistory.length > 0 || role === 'user') {
      geminiHistory.push({ role, parts: [{ text: textPart }] });
    }
  }
  if (geminiHistory.length > 0 && geminiHistory[geminiHistory.length - 1].role === 'user') {
    geminiHistory.pop();
  }

  const paymentNames = db.paymentMethods
    .filter((m) => m.enabled)
    .map((m) => m.name)
    .join(', ');

  const systemInstruction = `You are BACHAT AI inside "${db.appSettings.appName}" (${db.appSettings.tagline}), Kenya's mobile savings, games & rewards app. Reply in 1-3 crisp sentences in the user's language (English/Kiswahili/Sheng). Never claim you approved manual requests; mention Admin chat or WhatsApp +${db.appSettings.whatsappPhone} for manual reviews.
USER: ${user.fullName} (@${user.username}) | Lvl ${user.level} | Bal KES ${user.balance.toFixed(0)} | Game Wallets KES ${totalGameWallets.toFixed(0)} | Min Withdraw KES ${minW} (${remainingToWithdraw <= 0 ? 'READY NOW' : `need KES ${remainingToWithdraw.toFixed(0)} more`}) | PIN: ${user.hasWithdrawPin || Boolean(user.withdrawPinHash) ? 'Set' : 'Not set'}.
RULES: Check-in KES ${db.config.dailyCheckInAmount}/day | Unlock fee KES ${db.config.unlockFee} | Referral KES ${db.config.referralBonus} | Vaults (7d+5%,30d+12%,90d+25%), Chama & Airtime in Wallet | Payments: ${paymentNames}.`;

  return { geminiHistory, systemInstruction };
}

const AI_MODEL_PLANS: Array<{
  model: string;
  thinkingLevel: ThinkingLevel;
  isGemini4: boolean;
}> = [
  { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL, isGemini4: false },
  { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, isGemini4: true },
];

function isTransientAiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('429')
  );
}

async function generateBachatAiReply(
  db: DatabaseSchema,
  user: StoredUser,
  userText: string
): Promise<string> {
  const ai = getGeminiClient();
  const { geminiHistory, systemInstruction } = buildBachatAiPromptContext(db, user);
  const contents = [
    ...geminiHistory,
    { role: 'user' as const, parts: [{ text: userText }] },
  ];
  let lastError: unknown;

  for (let i = 0; i < AI_MODEL_PLANS.length; i++) {
    const plan = AI_MODEL_PLANS[i];
    try {
      const response = await ai.models.generateContent({
        model: plan.model,
        contents,
        config: {
          systemInstruction,
          ...(plan.isGemini4 ? {} : { maxOutputTokens: 200, temperature: 0.4 }),
          thinkingConfig: { thinkingLevel: plan.thinkingLevel },
        },
      });
      const reply = (response.text || '').trim();
      if (!reply) {
        throw new Error('BACHAT AI returned an empty reply.');
      }
      return reply;
    } catch (err) {
      lastError = err;
      if (!isTransientAiError(err) || i === AI_MODEL_PLANS.length - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 120 * (i + 1)));
    }
  }

  throw lastError instanceof Error ? lastError : new Error('BACHAT AI request failed.');
}

async function streamBachatAiReply(
  db: DatabaseSchema,
  user: StoredUser,
  userText: string,
  onChunk: (deltaText: string) => void
): Promise<string> {
  const ai = getGeminiClient();
  const { geminiHistory, systemInstruction } = buildBachatAiPromptContext(db, user);
  const contents = [
    ...geminiHistory,
    { role: 'user' as const, parts: [{ text: userText }] },
  ];
  let lastError: unknown;

  for (let i = 0; i < AI_MODEL_PLANS.length; i++) {
    const plan = AI_MODEL_PLANS[i];
    let assembled = '';
    try {
      const controller = new AbortController();
      const firstChunkTimer = setTimeout(() => {
        if (!assembled) controller.abort();
      }, 6500);

      const stream = await ai.models.generateContentStream({
        model: plan.model,
        contents,
        config: {
          systemInstruction,
          ...(plan.isGemini4 ? {} : { maxOutputTokens: 200, temperature: 0.4 }),
          thinkingConfig: { thinkingLevel: plan.thinkingLevel },
          abortSignal: controller.signal,
        },
      });
      try {
        for await (const chunk of stream) {
          const piece = chunk.text || '';
          if (piece) {
            clearTimeout(firstChunkTimer);
            assembled += piece;
            onChunk(piece);
          }
        }
      } finally {
        clearTimeout(firstChunkTimer);
      }
      const reply = assembled.trim();
      if (!reply) {
        throw new Error('BACHAT AI returned an empty reply.');
      }
      return reply;
    } catch (err) {
      lastError = err;
      if (assembled.trim()) {
        return assembled.trim();
      }
      if ((!isTransientAiError(err) && !(err instanceof Error && err.name === 'AbortError')) || i === AI_MODEL_PLANS.length - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 100 * (i + 1)));
    }
  }

  throw lastError instanceof Error ? lastError : new Error('BACHAT AI request failed.');
}

function genId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(5).toString('hex')}`;
}

function makeRef(prefix = 'BCH'): string {
  return `${prefix}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function gen6DigitCode(): string {
  return String(crypto.randomInt(100000, 999999));
}

function getClientMeta(req: express.Request): { ip: string; device: string } {
  const fwd = req.headers['x-forwarded-for'];
  const ip =
    (typeof fwd === 'string' ? fwd.split(',')[0].trim() : Array.isArray(fwd) ? fwd[0] : '') ||
    req.socket.remoteAddress ||
    '127.0.0.1';
  const ua = String(req.headers['user-agent'] || 'Web Client').slice(0, 90);
  return { ip, device: ua };
}

async function sendEmail(
  db: DatabaseSchema,
  to: string,
  subject: string,
  body: string,
  html?: string
): Promise<'smtp' | 'resend' | 'outbox'> {
  let delivery: 'smtp' | 'resend' | 'outbox' = 'outbox';

  // 1. Resend API transport when RESEND_API_KEY is configured
  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey) {
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: process.env.MAIL_FROM || 'BACHAT Admin <onboarding@resend.dev>',
          to: [to],
          subject,
          text: body,
          ...(html ? { html } : {}),
        }),
      });
      if (resp.ok) delivery = 'resend';
    } catch {
      // Fallback to SMTP or outbox
    }
  }

  // 2. Nodemailer SMTP / Gmail App Password transport when configured
  const smtpUser = process.env.SMTP_USER || process.env.GMAIL_USER;
  const smtpPass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD;
  if (delivery === 'outbox' && smtpUser && smtpPass) {
    try {
      const smtpHost = process.env.SMTP_HOST;
      const smtpPort = Number(process.env.SMTP_PORT || 465);
      const transporter = smtpHost
        ? nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpPort === 465,
            auth: { user: smtpUser, pass: smtpPass },
          })
        : nodemailer.createTransport({
            service: 'gmail',
            auth: { user: smtpUser, pass: smtpPass },
          });

      await transporter.sendMail({
        from: process.env.MAIL_FROM || `BACHAT Security <${smtpUser}>`,
        to,
        subject,
        text: body,
        ...(html ? { html } : {}),
      });
      delivery = 'smtp';
    } catch (err) {
      console.error('[BACHAT SMTP ERROR]', err);
    }
  }

  db.emailOutbox.unshift({
    id: genId('mail'),
    to,
    subject,
    body,
    delivery,
    createdAt: new Date().toISOString(),
  });
  db.emailOutbox = db.emailOutbox.slice(0, 120);
  console.info(`[BACHAT EMAIL -> ${to}] (${delivery}) ${subject}`);
  return delivery;
}

function logAudit(db: DatabaseSchema, who: string, what: string, details?: string, ip?: string) {
  db.auditLogs.unshift({
    id: genId('aud'),
    who,
    what,
    details,
    ip,
    when: new Date().toISOString(),
  });
  db.auditLogs = db.auditLogs.slice(0, 200);
}

function logSecurityAlert(
  db: DatabaseSchema,
  type: SecurityAlertItem['type'],
  message: string,
  ip: string,
  device: string
) {
  db.securityAlerts.unshift({
    id: genId('sec'),
    type,
    message,
    ip,
    device,
    createdAt: new Date().toISOString(),
  });
  db.securityAlerts = db.securityAlerts.slice(0, 150);
}

function getTodayKey(): DayOfWeek {
  const map: DayOfWeek[] = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const eatMs = Date.now() + 3 * 60 * 60 * 1000;
  return map[new Date(eatMs).getUTCDay()];
}

function getEffectiveFreeTrials(db: DatabaseSchema, gameId: string, fallback = 1): number {
  const map = db.appSettings?.freeTrialsByGame || {};
  const mapVal =
    gameId === 'trivia'
      ? (map.trivia ?? map.quiz)
      : gameId === 'quiz'
        ? (map.quiz ?? map.trivia)
        : map[gameId];
  if (typeof mapVal === 'number' && Number.isFinite(mapVal) && mapVal >= 0) {
    return Math.floor(mapVal);
  }
  const cat = db.gamesCatalog.find((g) => g.id === gameId || (gameId === 'trivia' && g.id === 'quiz'));
  if (cat && typeof cat.freeTrialsPerDay === 'number') {
    return Math.max(0, Math.floor(cat.freeTrialsPerDay));
  }
  return fallback;
}

function isHappyHourActive(db: DatabaseSchema): boolean {
  const hh = db.appSettings?.happyHour;
  if (!hh || !hh.enabled) return false;
  const eatMs = Date.now() + 3 * 60 * 60 * 1000;
  const d = new Date(eatMs);
  const nowMins = d.getUTCHours() * 60 + d.getUTCMinutes();
  const [sh, sm] = String(hh.startTime || '18:00').split(':').map(Number);
  const [eh, em] = String(hh.endTime || '21:00').split(':').map(Number);
  if (!Number.isFinite(sh) || !Number.isFinite(eh)) return true;
  const startMins = (sh || 0) * 60 + (sm || 0);
  const endMins = (eh || 0) * 60 + (em || 0);
  if (startMins <= endMins) {
    return nowMins >= startMins && nowMins <= endMins;
  }
  return nowMins >= startMins || nowMins <= endMins;
}

function applyHappyHourMultiplier(db: DatabaseSchema, reward: number): number {
  if (reward <= 0) return 0;
  if (!isHappyHourActive(db)) return reward;
  const mult = Math.max(1, Number(db.appSettings.happyHour?.multiplier || 2));
  return Math.round(reward * mult);
}

function hashPin(pin: string): string {
  return crypto.createHash('sha256').update(`bachat-pin-v1:${pin}`).digest('hex');
}

function findDuplicateMpesaCode(db: DatabaseSchema, code: string): ApprovalRequest | PaymentRecord | null {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean || clean === 'MAIN_BAL' || clean.length < 4) return null;
  const existingReq = db.requests.find(
    (r) =>
      r.status !== 'rejected' &&
      ((r.meta?.mpesaCode && r.meta.mpesaCode.toUpperCase() === clean) ||
        (r.meta?.mpesaReceipt && r.meta.mpesaReceipt.toUpperCase() === clean))
  );
  if (existingReq) return existingReq;
  const existingPay = db.paymentRecords.find(
    (p) =>
      p.status !== 'rejected' &&
      p.status !== 'cancelled' &&
      p.mpesaReceipt &&
      p.mpesaReceipt.toUpperCase() === clean
  );
  return existingPay || null;
}

function computeWithdrawalRisk(db: DatabaseSchema, user: StoredUser, amount: number) {
  const userTotalDeposited = db.requests
    .filter((r) => r.userId === user.id && r.type === 'deposit' && r.status === 'approved')
    .reduce((s, r) => s + r.amount, 0);
  const userTotalWithdrawn = db.requests
    .filter((r) => r.userId === user.id && r.type === 'withdraw' && r.status === 'approved')
    .reduce((s, r) => s + r.amount, 0);
  const createdMs = new Date(user.createdAt).getTime();
  const accountAgeDays = Number.isFinite(createdMs)
    ? Math.max(0, Math.floor((Date.now() - createdMs) / (24 * 60 * 60 * 1000)))
    : 0;
  const riskFlags: string[] = [];
  if (userTotalDeposited === 0) {
    riskFlags.push('Zero approved deposits');
  } else if (userTotalWithdrawn + amount > userTotalDeposited * 3) {
    riskFlags.push('Withdrawing >3× deposits');
  }
  if (accountAgeDays < 2) {
    riskFlags.push('New account (<48h)');
  }
  const sharedIpUsers =
    user.lastIp && user.lastIp !== 'unknown'
      ? db.users.filter((u) => u.id !== user.id && u.lastIp === user.lastIp).length
      : 0;
  if (sharedIpUsers > 0) {
    riskFlags.push(`Shared IP (${sharedIpUsers + 1} accounts)`);
  }
  const sharedFpUsers = user.deviceFingerprint
    ? db.users.filter((u) => u.id !== user.id && u.deviceFingerprint === user.deviceFingerprint).length
    : 0;
  if (sharedFpUsers > 0) {
    riskFlags.push(`Shared Device (${sharedFpUsers + 1} accounts)`);
  }
  if ((user.failedStkCount || 0) > 0) {
    riskFlags.push(`${user.failedStkCount} failed STK attempts`);
  }
  const riskScore: 'low' | 'medium' | 'high' =
    riskFlags.length >= 2 ? 'high' : riskFlags.length === 1 ? 'medium' : 'low';
  return { userTotalDeposited, userTotalWithdrawn, accountAgeDays, riskFlags, riskScore };
}

function isGamePlayable(
  db: DatabaseSchema,
  user: StoredUser,
  gameId: CooldownGameId
): { canPlay: boolean; cooldownMs: number; trialsLeft: number; maxFree: number } {
  const maxFree = getEffectiveFreeTrials(db, gameId, 1);
  if (user.unlockedByAdmin[gameId]) {
    return { canPlay: true, cooldownMs: 0, trialsLeft: 1, maxFree };
  }
  if (maxFree <= 0) {
    const cdMs =
      gameId === 'checkin'
        ? Math.max(1000, getNextNairobiMidnightMs() - Date.now())
        : 24 * 60 * 60 * 1000;
    return { canPlay: false, cooldownMs: cdMs, trialsLeft: 0, maxFree };
  }
  const today = getNairobiDateKey();
  const usage = user.gameDailyTrials?.[gameId];
  const remaining = (user.cooldownUntil[gameId] || 0) - Date.now();
  if (!usage && user.freePlayUsed?.[gameId] && remaining > 0 && maxFree <= 1) {
    return { canPlay: false, cooldownMs: remaining, trialsLeft: 0, maxFree };
  }
  const usedToday = usage && usage.dateKey === today ? usage.countUsed : 0;
  if (usedToday < maxFree) {
    return { canPlay: true, cooldownMs: 0, trialsLeft: maxFree - usedToday, maxFree };
  }
  if (gameId === 'checkin') {
    return {
      canPlay: false,
      cooldownMs: Math.max(1000, getNextNairobiMidnightMs() - Date.now()),
      trialsLeft: 0,
      maxFree,
    };
  }
  if ((user.cooldownUntil[gameId] || 0) > 0 && remaining <= 0) {
    user.gameDailyTrials[gameId] = { dateKey: today, countUsed: 0 };
    user.freePlayUsed[gameId] = false;
    return { canPlay: true, cooldownMs: 0, trialsLeft: maxFree, maxFree };
  }
  return {
    canPlay: false,
    cooldownMs: remaining > 0 ? remaining : (db.config.cooldownHours || 12) * 60 * 60 * 1000,
    trialsLeft: 0,
    maxFree,
  };
}

function getDailyTrialStatus(
  user: StoredUser,
  kind: 'game' | 'job',
  itemId: string,
  maxFreePerDay: number
): { hasFreeTrial: boolean; usedToday: number; unlocked: boolean } {
  const today = getNairobiDateKey();
  if (kind === 'game') {
    const usage = user.gameDailyTrials[itemId];
    const usedToday = usage && usage.dateKey === today ? usage.countUsed : 0;
    const unlocked = Boolean(user.unlockedByAdmin[itemId as CooldownGameId]);
    return { hasFreeTrial: maxFreePerDay > 0 && usedToday < maxFreePerDay, usedToday, unlocked };
  } else {
    const usage = user.jobDailyTrials[itemId];
    const usedToday = usage && usage.dateKey === today ? usage.countUsed : 0;
    const unlocked = Boolean(user.unlockedJobs[itemId]);
    return { hasFreeTrial: maxFreePerDay > 0 && usedToday < maxFreePerDay, usedToday, unlocked };
  }
}

function consumeDailyTrialOrUnlock(user: StoredUser, kind: 'game' | 'job', itemId: string, maxFreePerDay: number) {
  const today = getNairobiDateKey();
  const status = getDailyTrialStatus(user, kind, itemId, maxFreePerDay);
  if (status.unlocked) {
    if (kind === 'game') {
      user.unlockedByAdmin[itemId as CooldownGameId] = false;
    } else {
      user.unlockedJobs[itemId] = false;
    }
    return;
  }
  if (kind === 'game') {
    const nextUsed = status.usedToday + 1;
    user.gameDailyTrials[itemId] = { dateKey: today, countUsed: nextUsed };
    user.freePlayUsed[itemId as CooldownGameId] = nextUsed >= maxFreePerDay;
  } else {
    user.jobDailyTrials[itemId] = { dateKey: today, countUsed: status.usedToday + 1 };
  }
}

function applyDailyEarningCap(db: DatabaseSchema, user: StoredUser, reward: number): number {
  if (reward <= 0) return 0;
  const today = getNairobiDateKey();
  if (!user.dailyEarnings || user.dailyEarnings.dateKey !== today) {
    user.dailyEarnings = { dateKey: today, amount: 0 };
  }
  const lvlDef = db.levelsCatalog.find((l) => l.level === user.level);
  const cap = Math.max(db.config.dailyEarningCap || 500, lvlDef?.dailyEarningLimit || 500);
  const remaining = Math.max(0, cap - user.dailyEarnings.amount);
  const credited = Math.min(reward, remaining);
  user.dailyEarnings.amount += credited;
  return credited;
}

function incrementGamesPlayed(db: DatabaseSchema, user: StoredUser) {
  const today = getNairobiDateKey();
  if (!db.gamesPlayedToday || db.gamesPlayedToday.dateKey !== today) {
    db.gamesPlayedToday = { dateKey: today, count: 0 };
  }
  db.gamesPlayedToday.count += 1;
  user.gamesPlayedCount = (user.gamesPlayedCount || 0) + 1;
}

function maybeGenerateAutoLiveUpdate(db: DatabaseSchema) {
  const cfg = db.appSettings.autoLiveUpdates;
  if (!cfg.enabled) return;
  const intervalMs = Math.max(8, cfg.intervalSec || 25) * 1000;
  if (Date.now() - (db.lastAutoLiveAt || 0) < intervalMs) return;

  const names = cfg.names.length ? cfg.names : ['Kevin', 'Mary', 'Wanjiku', 'Otieno'];
  const name = names[Math.floor(Math.random() * names.length)];
  const minAmt = Math.max(10, cfg.minAmount || 100);
  const maxAmt = Math.max(minAmt + 50, cfg.maxAmount || 1500);
  const rawAmt = Math.floor((minAmt + Math.random() * (maxAmt - minAmt)) / 10) * 10;
  const actions = [
    `won KES ${rawAmt} on Spin Wheel`,
    `just won KES ${rawAmt}`,
    `cashed out KES ${rawAmt} in Aviator`,
    `won KES ${rawAmt} in Daily Trivia`,
    `won KES ${rawAmt} on Gold Scratch Card`,
  ];
  const action = actions[Math.floor(Math.random() * actions.length)];
  const color = AVATAR_COLORS[name.charCodeAt(0) % AVATAR_COLORS.length];

  db.liveUpdates.unshift({
    id: genId('upd'),
    name,
    amount: rawAmt,
    message: `${name} ${action}`,
    timeLabel: 'Just now',
    avatarColor: color,
    source: 'auto',
    createdAt: new Date().toISOString(),
  });
  db.liveUpdates = db.liveUpdates.slice(0, 18);
  db.lastAutoLiveAt = Date.now();
  writeDb(db);
}

function getVisibleLiveUpdates(db: DatabaseSchema): LiveUpdateItem[] {
  if (!db.appSettings.autoLiveUpdates?.enabled) {
    return db.liveUpdates.filter((u) => u.source === 'manual');
  }
  return db.liveUpdates;
}

function checkBlacklist(
  db: DatabaseSchema,
  phone: string | null | undefined,
  ip: string,
  deviceFingerprint: string
): BlacklistEntry | undefined {
  const normPhone = phone ? normalizeKenyanPhone(phone) : null;
  return (db.blacklist || []).find((entry) => {
    if (entry.kind === 'phone' && normPhone) {
      return (normalizeKenyanPhone(entry.value) || entry.value.trim()) === normPhone;
    }
    if (entry.kind === 'ip') {
      return entry.value.trim() === ip;
    }
    if (entry.kind === 'device') {
      return entry.value.trim() === deviceFingerprint;
    }
    return false;
  });
}

function isCircuitBreakerTripped(db: DatabaseSchema): boolean {
  const cb = db.appSettings.payoutCircuitBreaker;
  return Boolean(cb && cb.enabled && cb.tripped);
}

function checkAndTripCircuitBreaker(db: DatabaseSchema, newPayout: number, reqIp = 'system'): boolean {
  const cb = db.appSettings.payoutCircuitBreaker;
  if (!cb || !cb.enabled) return false;
  if (cb.tripped) return true;
  const now = Date.now();
  const hourAgo = now - 60 * 60 * 1000;
  const dayAgo = now - 24 * 60 * 60 * 1000;
  let hourlyPayout = newPayout;
  let dailyPayout = newPayout;
  for (const tx of db.transactions) {
    if (tx.amount > 0 && ['Game Payout', 'Leaderboard Prize', 'Promo Bonus'].includes(tx.category)) {
      const ms = new Date(tx.createdAt).getTime();
      if (ms >= dayAgo) {
        dailyPayout += tx.amount;
        if (ms >= hourAgo) hourlyPayout += tx.amount;
      }
    }
  }
  if ((cb.hourlyLimitKes > 0 && hourlyPayout >= cb.hourlyLimitKes) || (cb.dailyLimitKes > 0 && dailyPayout >= cb.dailyLimitKes)) {
    cb.tripped = true;
    cb.trippedAt = new Date().toISOString();
    cb.trippedReason =
      hourlyPayout >= cb.hourlyLimitKes
        ? `Hourly payout limit reached (KES ${Math.round(hourlyPayout)} / KES ${cb.hourlyLimitKes})`
        : `24h payout limit reached (KES ${Math.round(dailyPayout)} / KES ${cb.dailyLimitKes})`;
    logSecurityAlert(db, 'admin_failed', `Circuit Breaker Tripped: ${cb.trippedReason}`, reqIp, 'Payout Guard');
    logAudit(db, 'system', 'Payout Circuit Breaker Tripped', cb.trippedReason, reqIp);
    return true;
  }
  return false;
}

function recordGameStats(
  db: DatabaseSchema,
  gameId: string,
  staked: number,
  payout: number,
  user?: StoredUser,
  ip = 'unknown',
  device = 'Web'
) {
  if (!db.gameStats) db.gameStats = {};
  const prev = db.gameStats[gameId] || { plays: 0, staked: 0, payouts: 0 };
  prev.plays += 1;
  prev.staked = Number((prev.staked + Math.max(0, staked)).toFixed(2));
  prev.payouts = Number((prev.payouts + Math.max(0, payout)).toFixed(2));
  db.gameStats[gameId] = prev;

  if (user) {
    if (payout > 0) {
      user.consecutiveWins = (user.consecutiveWins || 0) + 1;
      if (user.consecutiveWins === 5 || user.consecutiveWins === 10) {
        logSecurityAlert(
          db,
          'fake_mpesa',
          `Win-Streak Alert: @${user.username} hit ${user.consecutiveWins} consecutive wins (latest: ${gameId} KES ${payout})`,
          ip,
          device
        );
      }
    } else if (staked > 0) {
      user.consecutiveWins = 0;
    }
  }
  if (payout > 0) {
    checkAndTripCircuitBreaker(db, payout, ip);
  }
}

function logBalanceLedger(
  db: DatabaseSchema,
  adminEmail: string,
  user: StoredUser,
  beforeBalance: number,
  afterBalance: number,
  reason: string
) {
  if (!db.balanceLedger) db.balanceLedger = [];
  const delta = Number((afterBalance - beforeBalance).toFixed(2));
  if (delta === 0) return;
  db.balanceLedger.unshift({
    id: genId('led'),
    adminEmail,
    userId: user.id,
    username: user.username,
    beforeBalance: Number(beforeBalance.toFixed(2)),
    delta,
    afterBalance: Number(afterBalance.toFixed(2)),
    reason,
    createdAt: new Date().toISOString(),
  });
  db.balanceLedger = db.balanceLedger.slice(0, 250);
}

function computeGameStatsList(db: DatabaseSchema): GameStatRecord[] {
  const statsMap = db.gameStats || {};
  return db.gamesCatalog.map((g) => {
    const rec = statsMap[g.id] || { plays: 0, staked: 0, payouts: 0 };
    const netProfit = Number((rec.staked - rec.payouts).toFixed(2));
    const rtpPct = rec.staked > 0 ? Number(((rec.payouts / rec.staked) * 100).toFixed(1)) : 0;
    return {
      gameId: g.id,
      title: g.title,
      plays: rec.plays,
      staked: rec.staked,
      payouts: rec.payouts,
      netProfit,
      rtpPct,
    };
  });
}

function computeCashflowSeries(db: DatabaseSchema): CashflowPoint[] {
  const points: CashflowPoint[] = [];
  const nowMs = Date.now();
  const rewardCats = new Set(['Game Payout', 'Jobs', 'Check-In', 'Bonus', 'Promo Bonus', 'Referral', 'Leaderboard Prize']);
  for (let i = 6; i >= 0; i--) {
    const dayMs = nowMs - i * 24 * 60 * 60 * 1000;
    const dateKey = getNairobiDateKey(dayMs);
    const label = dateKey.slice(5);
    const deposits = db.requests
      .filter((r) => r.type === 'deposit' && r.status === 'approved' && getNairobiDateKey(new Date(r.createdAt).getTime()) === dateKey)
      .reduce((s, r) => s + r.amount, 0);
    const withdrawals = db.requests
      .filter((r) => r.type === 'withdraw' && r.status === 'approved' && getNairobiDateKey(new Date(r.createdAt).getTime()) === dateKey)
      .reduce((s, r) => s + r.amount, 0);
    const rewards = db.transactions
      .filter((t) => t.amount > 0 && rewardCats.has(t.category) && getNairobiDateKey(new Date(t.createdAt).getTime()) === dateKey)
      .reduce((s, t) => s + t.amount, 0);
    points.push({
      dateKey,
      label,
      deposits: Math.round(deposits),
      withdrawals: Math.round(withdrawals),
      rewards: Math.round(rewards),
      net: Math.round(deposits - withdrawals - rewards),
    });
  }
  return points;
}

function computeHighWins(db: DatabaseSchema): HighWinEvent[] {
  const userMap = new Map(db.users.map((u) => [u.id, u]));
  return db.transactions
    .filter((t) => t.amount >= 200 && ['Game Payout', 'Jobs', 'Leaderboard Prize'].includes(t.category))
    .slice(0, 15)
    .map((t) => {
      const u = userMap.get(t.userId);
      return {
        id: t.id,
        userId: t.userId,
        username: u?.username || 'member',
        fullName: u?.fullName || 'BACHAT User',
        title: t.title,
        amount: t.amount,
        createdAt: t.createdAt,
      };
    });
}

function findMethod(db: DatabaseSchema, methodId?: string): PaymentMethodConfig | undefined {
  return (
    db.paymentMethods.find((m) => m.id === methodId && m.enabled) ||
    db.paymentMethods.find((m) => m.isDefault && m.enabled) ||
    db.paymentMethods.find((m) => m.enabled)
  );
}

function getRedirectUri(req: express.Request): string {
  if (process.env.APP_URL) {
    return `${process.env.APP_URL.replace(/\/$/, '')}/auth/callback`;
  }
  const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
  const host = req.get('host') || 'localhost:3000';
  return `${proto}://${host}/auth/callback`;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  const aviatorRounds = new Map<string, AviatorRound>();
  const interactiveRounds = new Map<string, InteractiveRound>();

  const createUserSession = (db: DatabaseSchema, userId: string): string => {
    const token = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    db.sessions[token] = userId;
    if (!db.userSessions) db.userSessions = {};
    db.userSessions[token] = {
      token,
      userId,
      createdAt: now,
      lastActivityAt: now,
    };
    return token;
  };

  const revokeUserSessionsForUser = (db: DatabaseSchema, userId: string) => {
    for (const [tok, uid] of Object.entries(db.sessions)) {
      if (uid === userId) delete db.sessions[tok];
    }
    if (db.userSessions) {
      for (const [tok, rec] of Object.entries(db.userSessions)) {
        if (rec.userId === userId) delete db.userSessions[tok];
      }
    }
  };

  const parseCookies = (req: express.Request): Record<string, string> => {
    const header = req.headers.cookie || '';
    const out: Record<string, string> = {};
    for (const pair of header.split(';')) {
      const idx = pair.indexOf('=');
      if (idx > 0) {
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        try {
          out[k] = decodeURIComponent(v);
        } catch {
          out[k] = v;
        }
      }
    }
    return out;
  };

  const setUserSessionCookie = (req: express.Request, res: express.Response, token: string) => {
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
    const isSecure = proto.includes('https');
    const cookieAttrs = isSecure
      ? 'Path=/; HttpOnly; Max-Age=2592000; SameSite=None; Secure'
      : 'Path=/; HttpOnly; Max-Age=2592000; SameSite=Lax';
    res.setHeader('Set-Cookie', `bachat_session=${encodeURIComponent(token)}; ${cookieAttrs}`);
  };

  const clearUserSessionCookie = (req: express.Request, res: express.Response) => {
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
    const isSecure = proto.includes('https');
    const cookieAttrs = isSecure
      ? 'Path=/; HttpOnly; Max-Age=0; SameSite=None; Secure'
      : 'Path=/; HttpOnly; Max-Age=0; SameSite=Lax';
    res.setHeader('Set-Cookie', `bachat_session=; ${cookieAttrs}`);
  };

  const getUserFromReq = (
    req: express.Request,
    db: DatabaseSchema,
    opts?: { onExpired?: () => void }
  ): StoredUser | null => {
    const auth = req.headers.authorization || '';
    const bearerToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const cookieToken = parseCookies(req).bachat_session || '';
    const token = bearerToken || cookieToken;
    if (!token) return null;
    const userId = db.sessions[token];
    if (!userId) return null;

    if (!db.userSessions) db.userSessions = {};
    let rec = db.userSessions[token];
    if (!rec) {
      const now = Date.now();
      rec = { token, userId, createdAt: now, lastActivityAt: now };
      db.userSessions[token] = rec;
    }

    const durationMins =
      typeof db.appSettings?.userSessionDurationMins === 'number'
        ? db.appSettings.userSessionDurationMins
        : DEFAULT_USER_SESSION_MINS;

    // 0 = Never expire; otherwise enforce Admin-configured session lifetime (24h default)
    if (durationMins > 0) {
      const maxMs = durationMins * 60 * 1000;
      if (Date.now() - rec.createdAt > maxMs) {
        delete db.sessions[token];
        delete db.userSessions[token];
        writeDb(db);
        opts?.onExpired?.();
        return null;
      }
    }

    rec.lastActivityAt = Date.now();

    const user = db.users.find((u) => u.id === userId) || null;
    if (user && user.status === 'suspended' && user.suspendedUntil && user.suspendedUntil <= Date.now()) {
      user.status = 'active';
      user.statusReason = undefined;
      user.suspendedUntil = null;
      writeDb(db);
    }
    return user;
  };

  const rejectIfUserAppPaused = (db: DatabaseSchema, res: express.Response): boolean => {
    if (db.appSettings?.userAppPaused) {
      res.status(503).json({
        error: db.appSettings.userAppPauseMessage || 'App Paused - Try Again Later',
        appPaused: true,
      });
      return true;
    }
    return false;
  };

  const requireCompletedProfile = (user: StoredUser, res: express.Response): boolean => {
    if (!isValidKenyanPhone(user.phone)) {
      res.status(403).json({
        error: 'Please complete your profile with your Kenyan phone number (+254...) before accessing dashboard actions, games, or deposits.',
        needsProfileCompletion: true,
      });
      return true;
    }
    return false;
  };

  const requireAdmin = (
    req: express.Request,
    res: express.Response,
    db: DatabaseSchema,
    opts?: { allowReadonly?: boolean }
  ): AdminSession | null => {
    const adminToken = (req.headers['x-admin-token'] as string) || '';
    const bearer = (req.headers.authorization || '').trim();
    const { ip, device } = getClientMeta(req);

    if (!adminToken) {
      if (bearer) {
        logSecurityAlert(db, 'unauthorized_admin', 'Normal user token attempted to access Admin route.', ip, device);
        writeDb(db);
      }
      res.status(403).json({ error: 'Access Denied' });
      return null;
    }

    const session = db.adminSessions[adminToken];
    if (!session) {
      res.status(403).json({ error: 'Access Denied' });
      return null;
    }

    if (!opts?.allowReadonly && session.role === 'readonly' && req.method !== 'GET') {
      res.status(403).json({ error: 'Read-only staff account cannot perform write actions.' });
      return null;
    }

    // Admin session never expires — stays logged in across restarts until manual Sign Out
    session.lastActivityAt = Date.now();
    return session;
  };

  const activeQuizRounds = new Map<string, { roundId: string; remaining: number; maxFree: number }>();

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // --- AUTH: SIGN UP, SIGN IN, GOOGLE, SECURE FORGOT PASSWORD ---

  app.post('/api/auth/signup', (req, res) => {
    const { fullName, username, email, phone, password, referralUsername } = req.body || {};
    const cleanName = String(fullName || '').trim();
    const cleanUsername = String(username || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhoneRaw = String(phone || '').trim().replace(/\s+/g, '');
    const normalizedPhone = normalizeKenyanPhone(cleanPhoneRaw);
    const rawPassword = String(password || '');
    const cleanRef = String(referralUsername || '').trim().toLowerCase();

    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({ error: 'Please enter your full name.' });
    }
    if (!cleanUsername || cleanUsername.length < 3) {
      return res.status(400).json({ error: 'Username must be at least 3 characters (letters, numbers, underscore).' });
    }
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!normalizedPhone) {
      return res.status(400).json({ error: 'Please enter a valid Kenyan phone number (e.g. +254712345678 or 0712345678).' });
    }
    if (!isStrongPassword(rawPassword)) {
      return res.status(400).json({
        error: 'Password must be 8+ characters and include letters, numbers, and a special character.',
      });
    }

    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;

    if (db.users.some((u) => u.email.toLowerCase() === cleanEmail)) {
      return res.status(409).json({ error: 'An account with this email already exists. Only one email per account is allowed.' });
    }
    if (db.users.some((u) => u.username.toLowerCase() === cleanUsername)) {
      return res.status(409).json({ error: 'That username is already taken. Please choose another.' });
    }
    if (db.users.some((u) => normalizeKenyanPhone(u.phone) === normalizedPhone || u.phone === cleanPhoneRaw)) {
      return res.status(409).json({ error: 'An account with this phone number already exists.' });
    }

    const { ip, device } = getClientMeta(req);
    const devFp = crypto.createHash('md5').update(`${ip}:${device}`).digest('hex').slice(0, 10);
    const blMatch = checkBlacklist(db, normalizedPhone, ip, devFp);
    if (blMatch) {
      return res.status(403).json({ error: `Registration blocked: ${blMatch.reason || 'Restricted by BACHAT Security.'}` });
    }
    let referrer: StoredUser | undefined;
    if (cleanRef) {
      referrer = db.users.find((u) => u.username.toLowerCase() === cleanRef);
    }

    const newUser = normalizeUser({
      id: genId('usr'),
      fullName: cleanName,
      username: cleanUsername,
      email: cleanEmail,
      phone: normalizedPhone,
      authProvider: 'local',
      referredBy: referrer ? referrer.username : cleanRef || undefined,
      balance: db.config.signupBonus,
      bonusRevealed: false,
      level: 1,
      themeColor: 'green',
      soundEnabled: true,
      status: 'active',
      lastSeenAt: Date.now(),
      lastLoginAt: Date.now(),
      lastIp: ip,
      deviceInfo: device,
      deviceFingerprint: crypto.createHash('md5').update(`${ip}:${device}`).digest('hex').slice(0, 10),
      checkInDays: {
        MON: false,
        TUE: false,
        WED: false,
        THU: false,
        FRI: false,
        SAT: false,
        SUN: false,
      },
      watchedVideos: [],
      completedJobs: {},
      createdAt: new Date().toISOString(),
      passwordHash: hashPassword(rawPassword),
    });

    db.users.push(newUser);
    const token = createUserSession(db, newUser.id);

    db.transactions.unshift({
      id: genId('tx'),
      userId: newUser.id,
      title: 'Welcome Sign-Up Bonus',
      category: 'Bonus',
      amount: db.config.signupBonus,
      status: 'completed',
      reference: makeRef('BON'),
      createdAt: new Date().toISOString(),
    });

    if (referrer) {
      db.requests.unshift({
        id: genId('req'),
        type: 'referral',
        userId: referrer.id,
        username: referrer.username,
        fullName: referrer.fullName,
        amount: db.config.referralBonus,
        status: 'pending',
        meta: {
          referredUsername: newUser.username,
          referredFullName: newUser.fullName,
          note: `Invited ${newUser.fullName} (@${newUser.username})`,
        },
        createdAt: new Date().toISOString(),
      });
    }

    writeDb(db);
    setUserSessionCookie(req, res, token);
    res.json({ token, user: sanitizeUser(newUser) });
  });

  app.post('/api/auth/signin', (req, res) => {
    const { identifier, password } = req.body || {};
    const cleanId = String(identifier || '').trim().toLowerCase();
    const rawPassword = String(password || '');

    if (!cleanId || !rawPassword) {
      return res.status(400).json({ error: 'Enter your email or phone and password.' });
    }

    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const normalizedInputPhone = normalizeKenyanPhone(cleanId);
    const user = db.users.find(
      (u) =>
        u.email.toLowerCase() === cleanId ||
        u.phone.toLowerCase() === cleanId ||
        (normalizedInputPhone && normalizeKenyanPhone(u.phone) === normalizedInputPhone)
    );
    if (!user || user.passwordHash !== hashPassword(rawPassword)) {
      return res.status(401).json({ error: 'Invalid email/phone or password.' });
    }
    if (user.status === 'banned') {
      return res.status(403).json({
        error: `Account Banned: ${user.statusReason || 'Violation of BACHAT rules.'}`,
      });
    }
    if (user.status === 'suspended') {
      if (user.suspendedUntil && user.suspendedUntil <= Date.now()) {
        user.status = 'active';
        user.statusReason = undefined;
        user.suspendedUntil = null;
      } else {
        return res.status(403).json({
          error: `Account Suspended: ${user.statusReason || 'Suspended by Admin.'}`,
        });
      }
    }

    const { ip, device } = getClientMeta(req);
    user.lastSeenAt = Date.now();
    user.lastLoginAt = Date.now();
    user.lastIp = ip;
    user.deviceInfo = device;

    const token = createUserSession(db, user.id);
    writeDb(db);
    setUserSessionCookie(req, res, token);
    res.json({ token, user: sanitizeUser(user, db) });
  });

  app.post('/api/auth/firestore-session', (req, res) => {
    const body = req.body || {};
    const rawPhone = String(body.phone || '').trim();
    const normalizedPhone = normalizeKenyanPhone(rawPhone);
    const cleanEmail = String(body.email || '').trim().toLowerCase();
    const cleanName = String(body.fullName || body.name || 'BACHAT Member').trim();
    const cleanUsername = String(body.username || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'member';
    const cleanPasswordHash = String(body.passwordHash || body.password || '').trim();
    const rawPassword = String(body.rawPassword || '').trim();
    const firebaseUid = body.uid ? String(body.uid).trim() : undefined;
    const provider: 'google' | 'local' = body.provider === 'google' ? 'google' : 'local';
    const photoURL = body.photoURL ? String(body.photoURL).trim() : undefined;
    const fsBalance = Number(body.balance);
    const fsLevel = Number(body.level);
    const isNewSignup = Boolean(body.isNewSignup);

    if (!normalizedPhone && !cleanEmail) {
      return res.status(400).json({ error: 'Phone or email is required.' });
    }

    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;

    let user = db.users.find(
      (u) =>
        (normalizedPhone && normalizeKenyanPhone(u.phone) === normalizedPhone) ||
        (cleanEmail && u.email.toLowerCase() === cleanEmail) ||
        (firebaseUid && u.firebaseUid === firebaseUid)
    );

    const { ip, device } = getClientMeta(req);
    const devFp = crypto.createHash('md5').update(`${ip}:${device}`).digest('hex').slice(0, 10);

    if (!user) {
      const blMatch = checkBlacklist(db, normalizedPhone || rawPhone, ip, devFp);
      if (blMatch) {
        return res.status(403).json({ error: `Account blocked: ${blMatch.reason || 'Restricted by BACHAT Security.'}` });
      }
      const startBalance = Number.isFinite(fsBalance) && fsBalance >= 0 ? fsBalance : db.config.signupBonus;
      const computedHash = rawPassword
        ? hashPassword(rawPassword)
        : cleanPasswordHash || hashPassword(crypto.randomBytes(16).toString('hex'));

      const cleanRef = String(body.referralUsername || '').trim().toLowerCase();
      const referrer = cleanRef ? db.users.find((u) => u.username.toLowerCase() === cleanRef) : undefined;

      user = normalizeUser({
        id: normalizedPhone || genId('usr'),
        fullName: cleanName,
        username: cleanUsername,
        email: cleanEmail || `${cleanUsername}@bachat.ke`,
        phone: normalizedPhone || rawPhone,
        photoURL,
        avatarUrl: photoURL,
        firebaseUid,
        authProvider: provider,
        referredBy: referrer ? referrer.username : cleanRef || undefined,
        balance: startBalance,
        bonusRevealed: !isNewSignup,
        level: Number.isFinite(fsLevel) && fsLevel >= 1 && fsLevel <= 4 ? fsLevel : 1,
        themeColor: body.themeColor === 'purple' || body.themeColor === 'blue' || body.themeColor === 'pink' ? body.themeColor : 'green',
        soundEnabled: true,
        language: body.language === 'sw' ? 'sw' : 'en',
        status: body.status === 'banned' || body.status === 'suspended' ? body.status : 'active',
        gameBalances: body.gameBalances && typeof body.gameBalances === 'object' ? body.gameBalances : undefined,
        lastSeenAt: Date.now(),
        lastLoginAt: Date.now(),
        lastIp: ip,
        deviceInfo: device,
        deviceFingerprint: crypto.createHash('md5').update(`${ip}:${device}`).digest('hex').slice(0, 10),
        checkInDays: {
          MON: false,
          TUE: false,
          WED: false,
          THU: false,
          FRI: false,
          SAT: false,
          SUN: false,
        },
        watchedVideos: [],
        completedJobs: {},
        createdAt: typeof body.createdAt === 'string' && body.createdAt ? body.createdAt : new Date().toISOString(),
        passwordHash: computedHash,
      });
      db.users.push(user);

      if (isNewSignup) {
        db.transactions.unshift({
          id: genId('tx'),
          userId: user.id,
          title: 'Welcome Sign-Up Bonus',
          category: 'Bonus',
          amount: startBalance,
          status: 'completed',
          reference: makeRef('BON'),
          createdAt: new Date().toISOString(),
        });
        if (referrer) {
          db.requests.unshift({
            id: genId('req'),
            type: 'referral',
            userId: referrer.id,
            username: referrer.username,
            fullName: referrer.fullName,
            amount: db.config.referralBonus,
            status: 'pending',
            meta: {
              referredUsername: user.username,
              referredFullName: user.fullName,
              note: `Invited ${user.fullName} (@${user.username})`,
            },
            createdAt: new Date().toISOString(),
          });
        }
      }
    } else {
      if (user.status === 'banned') {
        return res.status(403).json({
          error: `Account Banned: ${user.statusReason || 'Violation of BACHAT rules.'}`,
        });
      }
      if (user.status === 'suspended') {
        if (user.suspendedUntil && user.suspendedUntil <= Date.now()) {
          user.status = 'active';
          user.statusReason = undefined;
          user.suspendedUntil = null;
        } else {
          return res.status(403).json({
            error: `Account Suspended: ${user.statusReason || 'Suspended by Admin.'}`,
          });
        }
      }
      if (cleanName && !user.fullName) user.fullName = cleanName;
      if (normalizedPhone && !isValidKenyanPhone(user.phone)) user.phone = normalizedPhone;
      if (cleanPasswordHash && !user.passwordHash) user.passwordHash = cleanPasswordHash;
      if (Number.isFinite(fsBalance) && fsBalance >= 0 && body.preferFirestoreBalance) {
        user.balance = fsBalance;
      }
      user.lastSeenAt = Date.now();
      user.lastLoginAt = Date.now();
      user.lastIp = ip;
      user.deviceInfo = device;
    }

    const token = createUserSession(db, user.id);
    writeDb(db);
    setUserSessionCookie(req, res, token);
    res.json({ token, user: sanitizeUser(user, db) });
  });

  // CHANGE 17: Google Sign-In OAuth URL + Callback + Direct Profile Endpoint
  app.get('/api/auth/google/url', (req, res) => {
    const clientId = process.env.GOOGLE_CLIENT_ID || process.env.OAUTH_CLIENT_ID;
    if (!clientId) {
      return res.json({ configured: false });
    }
    const redirectUri = getRedirectUri(req);
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      access_type: 'offline',
      prompt: 'select_account',
    });
    res.json({
      configured: true,
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    });
  });

  const handleGoogleUserLogin = (
    db: DatabaseSchema,
    req: express.Request,
    profile: {
      email: string;
      fullName: string;
      photoURL?: string;
      avatarUrl?: string;
      firebaseUid?: string;
      phone?: string;
      referralUsername?: string;
    }
  ): { token: string; user: StoredUser; isNewSignup: boolean } | { error: string; status: number } => {
    const cleanEmail = profile.email.trim().toLowerCase();
    const cleanName = (profile.fullName || cleanEmail.split('@')[0] || 'BACHAT Member').trim();
    const cleanPhoto = (profile.photoURL || profile.avatarUrl || '').trim() || undefined;
    const cleanFirebaseUid = profile.firebaseUid ? String(profile.firebaseUid).trim() : undefined;
    const validProvidedPhone = normalizeKenyanPhone(profile.phone);
    const { ip, device } = getClientMeta(req);

    // Prevent duplicates: match existing user by email (case-insensitive) or firebaseUid
    let user = db.users.find(
      (u) =>
        u.email.toLowerCase() === cleanEmail ||
        (cleanFirebaseUid && u.firebaseUid === cleanFirebaseUid)
    );
    let isNewSignup = false;

    if (user) {
      if (user.status === 'banned') {
        return { error: `Account Banned: ${user.statusReason || 'Policy violation.'}`, status: 403 };
      }
      if (user.status === 'suspended') {
        if (user.suspendedUntil && user.suspendedUntil <= Date.now()) {
          user.status = 'active';
          user.statusReason = undefined;
          user.suspendedUntil = null;
        } else {
          return { error: `Account Suspended: ${user.statusReason || 'Suspended by Admin.'}`, status: 403 };
        }
      }
      // Existing user: NEVER overwrite balance, NEVER duplicate user; only fill missing info
      user.lastSeenAt = Date.now();
      user.lastLoginAt = Date.now();
      user.lastIp = ip;
      user.deviceInfo = device;
      user.authProvider = 'google';
      if (cleanFirebaseUid && !user.firebaseUid) user.firebaseUid = cleanFirebaseUid;
      if (cleanPhoto) {
        user.photoURL = cleanPhoto;
        user.avatarUrl = cleanPhoto;
      }
      if (!user.fullName && cleanName) user.fullName = cleanName;
      // Only update phone if user currently has no valid Kenyan phone AND a valid one was supplied
      if (!isValidKenyanPhone(user.phone)) {
        user.phone = validProvidedPhone || '';
      }
    } else {
      isNewSignup = true;
      const baseHandle = cleanEmail.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '') || 'user';
      let candidateUsername = baseHandle.slice(0, 14);
      while (db.users.some((u) => u.username === candidateUsername)) {
        candidateUsername = `${baseHandle.slice(0, 10)}${crypto.randomInt(100, 999)}`;
      }
      const cleanRef = (profile.referralUsername || '').trim().toLowerCase();
      const referrer = cleanRef ? db.users.find((u) => u.username === cleanRef) : undefined;

      user = normalizeUser({
        id: genId('usr'),
        fullName: cleanName,
        username: candidateUsername,
        email: cleanEmail,
        // Google does NOT give phone number -> leave empty unless already saved in Firestore; NEVER save a fake phone!
        phone: validProvidedPhone || '',
        photoURL: cleanPhoto,
        avatarUrl: cleanPhoto,
        firebaseUid: cleanFirebaseUid,
        authProvider: 'google',
        referredBy: referrer ? referrer.username : undefined,
        balance: db.config.signupBonus,
        bonusRevealed: false,
        level: 1,
        themeColor: 'green',
        soundEnabled: true,
        status: 'active',
        lastSeenAt: Date.now(),
        lastLoginAt: Date.now(),
        lastIp: ip,
        deviceInfo: device,
        deviceFingerprint: crypto.createHash('md5').update(`${ip}:${device}`).digest('hex').slice(0, 10),
        checkInDays: {
          MON: false,
          TUE: false,
          WED: false,
          THU: false,
          FRI: false,
          SAT: false,
          SUN: false,
        },
        watchedVideos: [],
        completedJobs: {},
        createdAt: new Date().toISOString(),
        passwordHash: hashPassword(crypto.randomBytes(24).toString('hex')),
      });

      db.users.push(user);
      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: 'Welcome Sign-Up Bonus (Google)',
        category: 'Bonus',
        amount: db.config.signupBonus,
        status: 'completed',
        reference: makeRef('BON'),
        createdAt: new Date().toISOString(),
      });

      if (referrer) {
        db.requests.unshift({
          id: genId('req'),
          type: 'referral',
          userId: referrer.id,
          username: referrer.username,
          fullName: referrer.fullName,
          amount: db.config.referralBonus,
          status: 'pending',
          meta: {
            referredUsername: user.username,
            referredFullName: user.fullName,
            note: `Invited ${user.fullName} (@${user.username})`,
          },
          createdAt: new Date().toISOString(),
        });
      }
    }

    const token = createUserSession(db, user.id);
    writeDb(db);
    return { token, user, isNewSignup };
  };

  const oauthCallbackHandler = async (req: express.Request, res: express.Response) => {
    const code = String(req.query.code || '');
    const clientId = process.env.GOOGLE_CLIENT_ID || process.env.OAUTH_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.OAUTH_CLIENT_SECRET;
    if (!code || !clientId || !clientSecret) {
      return res.status(400).send('<p>Google OAuth configuration missing or authorization cancelled.</p>');
    }
    try {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: getRedirectUri(req),
          grant_type: 'authorization_code',
        }),
      });
      const tokenData = (await tokenRes.json()) as { access_token?: string };
      if (!tokenData.access_token) {
        return res.status(400).send('<p>Could not complete Google authentication.</p>');
      }
      const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const profile = (await userRes.json()) as { email?: string; name?: string; picture?: string; sub?: string };
      if (!profile.email) {
        return res.status(400).send('<p>Google account email is required.</p>');
      }
      const db = readDb();
      const result = handleGoogleUserLogin(db, req, {
        email: profile.email,
        fullName: profile.name || profile.email.split('@')[0],
        photoURL: profile.picture,
        avatarUrl: profile.picture,
        firebaseUid: profile.sub,
      });
      if ('error' in result) {
        return res.status(result.status).send(`<p>${result.error}</p>`);
      }

      setUserSessionCookie(req, res, result.token);
      res.send(`<!doctype html><html><body style="background:#070B09;color:#fff;font-family:sans-serif;text-align:center;padding:40px">
        <script>
          if (window.opener) {
            window.opener.postMessage({
              type: 'BACHAT_GOOGLE_AUTH_SUCCESS',
              token: ${JSON.stringify(result.token)},
              user: ${JSON.stringify(sanitizeUser(result.user, db))},
              isNewSignup: ${JSON.stringify(result.isNewSignup)}
            }, '*');
            window.close();
          } else {
            sessionStorage.setItem('bachat_session_token', ${JSON.stringify(result.token)});
            window.location.href = '/';
          }
        </script>
        <p>Signed in with Google. Returning to BACHAT...</p>
      </body></html>`);
    } catch {
      res.status(500).send('<p>Google Sign-In error occurred.</p>');
    }
  };

  app.get(['/auth/callback', '/auth/callback/'], oauthCallbackHandler);

  app.post('/api/auth/google', (req, res) => {
    const { email, fullName, name, photoURL, avatarUrl, firebaseUid, phone, referralUsername } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Enter a valid Google email address.' });
    }
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const resolvedName = String(fullName || name || cleanEmail.split('@')[0]).trim();
    const resolvedPhoto = photoURL ? String(photoURL) : avatarUrl ? String(avatarUrl) : undefined;
    const result = handleGoogleUserLogin(db, req, {
      email: cleanEmail,
      fullName: resolvedName,
      photoURL: resolvedPhoto,
      avatarUrl: resolvedPhoto,
      firebaseUid: firebaseUid ? String(firebaseUid) : undefined,
      phone: phone ? String(phone) : undefined,
      referralUsername: referralUsername ? String(referralUsername) : undefined,
    });
    if ('error' in result) {
      return res.status(result.status).json({ error: result.error });
    }
    setUserSessionCookie(req, res, result.token);
    res.json({
      token: result.token,
      user: sanitizeUser(result.user, db),
      isNewSignup: result.isNewSignup,
    });
  });

  app.post('/api/auth/complete-profile', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const cleanName = String(req.body?.fullName || '').trim();
    const rawPhone = String(req.body?.phone || '').trim();
    const normalizedPhone = normalizeKenyanPhone(rawPhone);
    const photoURL = req.body?.photoURL ? String(req.body.photoURL).trim() : '';

    if (cleanName.length < 2) {
      return res.status(400).json({ error: 'Please enter your full name (at least 2 characters).' });
    }
    if (!normalizedPhone) {
      return res.status(400).json({ error: 'Please enter a valid Kenyan phone number (e.g. +254712345678).' });
    }
    const duplicatePhoneOwner = db.users.find(
      (u) => u.id !== user.id && normalizeKenyanPhone(u.phone) === normalizedPhone
    );
    if (duplicatePhoneOwner) {
      return res.status(409).json({ error: 'That Kenyan phone number is already linked to another BACHAT account.' });
    }

    user.fullName = cleanName.slice(0, 120);
    user.phone = normalizedPhone;
    if (photoURL && !user.photoURL) {
      user.photoURL = photoURL;
      user.avatarUrl = photoURL;
    }

    logAudit(
      db,
      user.email,
      'Completed Profile (Google Auth)',
      `@${user.username} saved phone ${normalizedPhone}`,
      getClientMeta(req).ip
    );
    writeDb(db);
    res.json({ ok: true, user: sanitizeUser(user, db) });
  });

  // CHANGE 17: Real Forgot Password — Unique 6-digit code sent to email, 10-minute expiry
  app.post('/api/auth/forgot-password/request', async (req, res) => {
    const identifier = String(req.body?.email || req.body?.identifier || '').trim().toLowerCase();
    if (!identifier) {
      return res.status(400).json({ error: 'Enter your registered email address.' });
    }
    const db = readDb();
    const user = db.users.find(
      (u) => u.email.toLowerCase() === identifier || u.phone.toLowerCase() === identifier
    );
    if (!user) {
      return res.status(404).json({ error: 'No account found with that email or phone.' });
    }

    const code = gen6DigitCode();
    db.otpChallenges = db.otpChallenges.filter(
      (c) => !(c.purpose === 'user_forgot' && c.userId === user.id)
    );
    db.otpChallenges.push({
      id: genId('otp'),
      email: user.email,
      code,
      purpose: 'user_forgot',
      userId: user.id,
      expiresAt: Date.now() + USER_FORGOT_EXPIRY_MS,
      tries: 0,
    });

    await sendEmail(
      db,
      user.email,
      'BACHAT Password Reset Verification Code',
      `Hello ${user.fullName},\n\nYour BACHAT password reset code is: ${code}\nThis code expires in 10 minutes.\n\nIf you did not request this, ignore this message.`
    );
    writeDb(db);

    res.json({
      ok: true,
      email: user.email,
      message: `A 6-digit verification code has been sent to ${user.email}. It expires in 10 minutes.`,
    });
  });

  app.post('/api/auth/forgot-password/verify', (req, res) => {
    const identifier = String(req.body?.email || req.body?.identifier || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const newPassword = String(req.body?.newPassword || '');

    if (!code || code.length !== 6) {
      return res.status(400).json({ error: 'Enter the 6-digit verification code sent to your email.' });
    }
    if (!isStrongPassword(newPassword)) {
      return res.status(400).json({
        error: 'New password must be 8+ characters with letters, numbers, and a special character.',
      });
    }

    const db = readDb();
    const user = db.users.find(
      (u) => u.email.toLowerCase() === identifier || u.phone.toLowerCase() === identifier
    );
    if (!user) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const challenge = db.otpChallenges.find(
      (c) => c.purpose === 'user_forgot' && c.userId === user.id
    );
    if (!challenge) {
      return res.status(400).json({ error: 'No active reset request found. Request a new verification code.' });
    }
    if (challenge.expiresAt < Date.now()) {
      db.otpChallenges = db.otpChallenges.filter((c) => c.id !== challenge.id);
      writeDb(db);
      return res.status(400).json({ error: 'Verification code expired (10 minute limit). Please request a new code.' });
    }
    if (challenge.code !== code) {
      challenge.tries += 1;
      if (challenge.tries >= 5) {
        db.otpChallenges = db.otpChallenges.filter((c) => c.id !== challenge.id);
      }
      writeDb(db);
      return res.status(400).json({ error: 'Invalid verification code.' });
    }

    user.passwordHash = hashPassword(newPassword);
    db.otpChallenges = db.otpChallenges.filter((c) => c.id !== challenge.id);
    // Invalidate previous sessions on password reset
    revokeUserSessionsForUser(db, user.id);
    writeDb(db);

    res.json({ ok: true, message: 'Password updated successfully! You can now sign in.' });
  });

  app.post('/api/auth/logout', (req, res) => {
    const auth = req.headers.authorization || '';
    const bearerToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const cookieToken = parseCookies(req).bachat_session || '';
    const token = bearerToken || cookieToken;
    if (token) {
      const db = readDb();
      delete db.sessions[token];
      if (db.userSessions) delete db.userSessions[token];
      writeDb(db);
    }
    clearUserSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/auth/reveal-bonus', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    user.bonusRevealed = true;
    writeDb(db);
    res.json({ user: sanitizeUser(user, db) });
  });

  // --- STATE & PROFILE ---

  app.get('/api/state', (req, res) => {
    const db = readDb();
    maybeGenerateAutoLiveUpdate(db);

    let sessionExpired = false;
    const user = getUserFromReq(req, db, {
      onExpired: () => {
        sessionExpired = true;
      },
    });
    if (!user) {
      return res.json({
        user: null,
        sessionExpired,
        config: db.config,
        appSettings: db.appSettings,
        paymentMethods: db.paymentMethods.filter((m) => m.enabled).sort((a, b) => a.order - b.order),
        gamesCatalog: db.gamesCatalog.filter((g) => g.enabled),
        jobsCatalog: db.jobsCatalog.filter((j) => j.enabled),
        levelsCatalog: db.levelsCatalog,
        quizQuestions: db.quizQuestions,
        dailyTriviaQuestions: db.dailyTriviaQuestions,
        wordPuzzleWords: db.wordPuzzleWords,
        liveUpdates: getVisibleLiveUpdates(db),
        videos: db.videos,
        transactions: [],
        userRequests: [],
        referrals: [],
        notifications: [],
        aviatorHistory: db.aviatorHistory,
        chatMessages: [],
        vaults: [],
        chamas: [],
        serverTimeMs: Date.now(),
      });
    }

    const { ip, device } = getClientMeta(req);
    user.lastSeenAt = Date.now();
    user.lastIp = ip;
    user.deviceInfo = device;
    evaluateBalanceMilestones(db, user);
    writeDb(db);

    const transactions = db.transactions.filter((t) => t.userId === user.id);
    const userRequests = db.requests.filter((r) => r.userId === user.id);
    const referrals = db.requests.filter((r) => r.type === 'referral' && r.userId === user.id);
    const chatMessages = db.chatMessages.filter((m) => m.userId === user.id);
    const notifications = db.notifications.filter(
      (n) =>
        n.target === 'all' ||
        (n.target === 'user' && n.targetValue === user.id) ||
        (n.target === 'level' && Number(n.targetValue) === user.level)
    );
    const vaults = db.vaults.filter((v) => v.userId === user.id);
    const chamas = db.chamas;

    const authHeader = req.headers.authorization || '';
    const bearerTok = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookieTok = parseCookies(req).bachat_session || '';
    const activeToken = bearerTok || cookieTok || undefined;

    res.json({
      sessionToken: activeToken,
      user: sanitizeUser(user, db),
      config: db.config,
      appSettings: db.appSettings,
      paymentMethods: db.paymentMethods.filter((m) => m.enabled).sort((a, b) => a.order - b.order),
      gamesCatalog: db.gamesCatalog.filter((g) => g.enabled),
      jobsCatalog: db.jobsCatalog.filter((j) => j.enabled),
      levelsCatalog: db.levelsCatalog,
      quizQuestions: db.quizQuestions,
      dailyTriviaQuestions: db.dailyTriviaQuestions,
      wordPuzzleWords: db.wordPuzzleWords,
      liveUpdates: getVisibleLiveUpdates(db),
      videos: db.videos,
      transactions,
      userRequests,
      referrals,
      notifications,
      aviatorHistory: db.aviatorHistory,
      chatMessages,
      vaults,
      chamas,
      leaderboard: computeLeaderboard(db, user),
      serverTimeMs: Date.now(),
    });
  });

  app.post('/api/user/profile', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { fullName, themeColor, soundEnabled, language, hideBalance } = req.body || {};
    if (typeof fullName === 'string' && fullName.trim().length >= 2) {
      user.fullName = fullName.trim();
    }
    if (themeColor && ['green', 'purple', 'blue', 'pink'].includes(themeColor)) {
      user.themeColor = themeColor as ThemeColor;
    }
    if (typeof soundEnabled === 'boolean') {
      user.soundEnabled = soundEnabled;
    }
    if (language === 'en' || language === 'sw') {
      user.language = language;
    }
    if (typeof hideBalance === 'boolean') {
      user.hideBalance = hideBalance;
    }

    writeDb(db);
    res.json({ user: sanitizeUser(user, db) });
  });

  app.post('/api/user/withdraw-pin', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const pin = String(req.body?.pin || '').trim();
    const currentPin = String(req.body?.currentPin || '').trim();
    if (!/^\d{4}$/.test(pin)) {
      return res.status(400).json({ error: 'Withdrawal PIN must be exactly 4 digits (0-9).' });
    }
    if (user.withdrawPinHash && hashPin(currentPin) !== user.withdrawPinHash) {
      return res.status(403).json({ error: 'Current 4-digit PIN is incorrect.' });
    }
    user.withdrawPinHash = hashPin(pin);
    writeDb(db);
    res.json({ ok: true, message: '4-Digit Withdrawal PIN saved!', user: sanitizeUser(user, db) });
  });

  // --- PROMO CODE REDEMPTION ---

  app.post('/api/promo/redeem', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (!db.appSettings.features.promoCodesEnabled) {
      return res.status(403).json({ error: 'Promo codes are currently disabled.' });
    }

    const code = String(req.body?.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ error: 'Enter a promo code.' });

    const promo = db.promoCodes.find((p) => p.code.toUpperCase() === code && p.enabled);
    if (!promo) return res.status(404).json({ error: 'Invalid or inactive promo code.' });
    if (new Date(promo.expiresAt).getTime() < Date.now()) {
      return res.status(400).json({ error: 'This promo code has expired.' });
    }
    if (promo.usedBy.includes(user.id)) {
      return res.status(409).json({ error: 'You have already redeemed this promo code.' });
    }
    if (promo.usedBy.length >= promo.maxUses) {
      return res.status(400).json({ error: 'Promo code redemption limit reached.' });
    }
    if (promo.eligibility === 'level_2_plus' && user.level < 2) {
      return res.status(403).json({ error: 'This promo code is reserved for Level 2+ Builder/Pro/Executive accounts.' });
    }
    if (promo.eligibility === 'new_users') {
      const ageDays = (Date.now() - new Date(user.createdAt).getTime()) / (24 * 60 * 60 * 1000);
      if (ageDays > 7) {
        return res.status(403).json({ error: 'This promo code is only available for new members (within 7 days).' });
      }
    }

    promo.usedBy.push(user.id);
    if (!Array.isArray(promo.redemptionLogs)) promo.redemptionLogs = [];
    promo.redemptionLogs.unshift({
      userId: user.id,
      username: user.username,
      amount: promo.bonusAmount,
      redeemedAt: new Date().toISOString(),
    });
    promo.redemptionLogs = promo.redemptionLogs.slice(0, 100);
    user.balance += promo.bonusAmount;
    evaluateBalanceMilestones(db, user);
    db.transactions.unshift({
      id: genId('tx'),
      userId: user.id,
      title: `Promo Code Redeemed (${promo.code})`,
      category: 'Promo Bonus',
      amount: promo.bonusAmount,
      status: 'completed',
      reference: promo.code,
      createdAt: new Date().toISOString(),
    });
    writeDb(db);
    res.json({ ok: true, bonusAmount: promo.bonusAmount, user: sanitizeUser(user, db) });
  });

  // --- UNIFIED STK PUSH INITIATION & 5-SEC POLLING STATUS (CHANGES 14, 15, 23, 24, 26) ---

  app.post('/api/payments/stk/initiate', async (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (user.status !== 'active') {
      return res.status(403).json({ error: `Account ${user.status}: ${user.statusReason || 'Contact Admin.'}` });
    }

    const purpose = String(req.body?.purpose || 'deposit') as PaymentRecord['purpose'];
    const targetId = req.body?.targetId ? String(req.body.targetId) : undefined;
    const phone = String(req.body?.phone || user.phone).trim();
    const amount = Number(req.body?.amount);

    const stkMethod = findMethod(db, 'mpesa_stk');
    if (!stkMethod || !stkMethod.enabled) {
      return res.status(400).json({ error: 'M-Pesa STK Push is currently disabled by Admin.' });
    }

    if (purpose === 'deposit') {
      const minDep = Math.max(db.config.minDeposit || 10, stkMethod.minDeposit || 10);
      const maxDep = Math.min(db.config.maxDeposit || 100000, stkMethod.maxDeposit || 100000);
      if (!Number.isFinite(amount) || amount < minDep) {
        return res.status(400).json({ error: `Minimum deposit is KES ${minDep}` });
      }
      if (amount > maxDep) {
        return res.status(400).json({ error: `Maximum deposit is KES ${maxDep}` });
      }
    } else if (!Number.isFinite(amount) || amount < 1) {
      return res.status(400).json({ error: 'Invalid payment amount.' });
    }

    if (!phone || phone.replace(/\D/g, '').length < 9) {
      return res.status(400).json({ error: 'Enter a valid M-Pesa phone number.' });
    }

    const { ip, device } = getClientMeta(req);

    // Call Render Daraja STK Push backend
    let checkoutRequestId = makeRef('CHK');
    let renderStatusMsg = 'Check your phone - Enter your M-Pesa PIN to complete payment';
    try {
      const stkResp = await fetch('https://bachat-backend-phvx.onrender.com/stkpush', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, amount }),
      });

      const rawText = await stkResp.text();
      let data: Record<string, unknown> = {};
      try {
        data = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
      } catch {
        data = {};
      }

      const respCode = data.ResponseCode !== undefined ? String(data.ResponseCode) : undefined;
      const errText =
        (typeof data.error === 'string' && data.error) ||
        (typeof data.errorMessage === 'string' && data.errorMessage) ||
        (typeof data.detail === 'string' && data.detail) ||
        (respCode && respCode !== '0' && typeof data.ResponseDescription === 'string' && data.ResponseDescription) ||
        (!stkResp.ok && typeof data.message === 'string' && data.message) ||
        (!stkResp.ok && rawText) ||
        '';

      if (!stkResp.ok || data.success === false || errText) {
        const lower = errText.toLowerCase();
        const isInsufficient = lower.includes('insufficient') || lower.includes('balance');
        user.failedStkCount = (user.failedStkCount || 0) + 1;
        if (user.failedStkCount >= 3) {
          user.status = 'suspended';
          user.statusReason = 'Auto-blocked after 3 consecutive failed STK / payment attempts.';
          logSecurityAlert(db, 'fraud_stk', `User @${user.username} auto-suspended after 3 failed STK attempts`, ip, device);
        }
        writeDb(db);
        return res.status(400).json({
          error: isInsufficient
            ? 'Insufficient M-Pesa Balance'
            : errText || 'Payment Cancelled / Failed - Try Again',
          code: isInsufficient ? 'INSUFFICIENT_FUNDS' : 'STK_ERROR',
        });
      }

      checkoutRequestId =
        (typeof data.CheckoutRequestID === 'string' && data.CheckoutRequestID) ||
        (typeof data.checkoutRequestId === 'string' && data.checkoutRequestId) ||
        (typeof data.MerchantRequestID === 'string' && data.MerchantRequestID) ||
        checkoutRequestId;
      if (typeof data.CustomerMessage === 'string' && data.CustomerMessage) {
        renderStatusMsg = data.CustomerMessage;
      }
    } catch {
      // Handle upstream Render cold-start or network drop gracefully with clear user message
      return res.status(502).json({
        error: 'M-Pesa STK gateway temporarily unreachable. Please try again or use M-Pesa Till 1918092.',
      });
    }

    const record: PaymentRecord = {
      id: genId('pay'),
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      purpose,
      targetId,
      methodId: 'mpesa_stk',
      phone,
      amount,
      fee: 0,
      checkoutRequestId,
      status: 'pending_pin',
      statusMessage: renderStatusMsg,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    db.paymentRecords.unshift(record);
    writeDb(db);
    res.json({ payment: record });
  });

  // Helper to settle an STK PaymentRecord into Pending Admin or Auto-Complete
  const settleStkRecord = async (
    db: DatabaseSchema,
    record: PaymentRecord,
    receiptOverride?: string
  ): Promise<{ request?: ApprovalRequest; transaction?: TransactionItem }> => {
    if (record.status === 'pending_admin' || record.status === 'completed') return {};
    const user = db.users.find((u) => u.id === record.userId);
    if (!user) return {};

    const method = findMethod(db, 'mpesa_stk');
    const receipt = receiptOverride || `MP${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    record.mpesaReceipt = receipt;
    record.updatedAt = new Date().toISOString();

    let createdRequest: ApprovalRequest | undefined;
    let createdTx: TransactionItem | undefined;

    // Per Change 14 & Change 24: Deposits & Game/Job unlocks wait for Admin Approval by default unless Admin flips approvalRule to 'auto'
    const requiresAdminApproval =
      record.purpose === 'deposit'
        ? method?.approvalRule !== 'auto'
        : record.purpose === 'game_unlock' || record.purpose === 'job_unlock'
          ? method?.approvalRule !== 'auto'
          : method?.approvalRule !== 'auto';

    if (requiresAdminApproval) {
      record.status = 'pending_admin';
      record.statusMessage = 'STK Payment Received — Pending Admin Approval';

      const reqType: ApprovalRequest['type'] =
        record.purpose === 'deposit'
          ? 'deposit'
          : record.purpose === 'level_upgrade'
            ? 'level'
            : record.purpose === 'job_unlock'
              ? 'job_unlock'
              : 'unlock';

      const reqId = genId('req');
      record.approvalRequestId = reqId;

      createdRequest = {
        id: reqId,
        type: reqType,
        userId: user.id,
        username: user.username,
        fullName: user.fullName,
        amount: record.amount,
        status: 'pending',
        meta: {
          mpesaPhone: record.phone,
          mpesaCode: receipt,
          mpesaReceipt: receipt,
          checkoutRequestId: record.checkoutRequestId,
          paymentMethodId: 'mpesa_stk',
          paymentMethodName: method?.name || 'M-Pesa STK Push',
          gameId: record.purpose === 'game_unlock' ? (record.targetId as CooldownGameId) : undefined,
          jobId: record.purpose === 'job_unlock' ? record.targetId : undefined,
          targetLevel: record.purpose === 'level_upgrade' ? Number(record.targetId) : undefined,
        },
        createdAt: new Date().toISOString(),
      };
      db.requests.unshift(createdRequest);

      createdTx = {
        id: genId('tx'),
        userId: user.id,
        title: `M-Pesa STK (${record.purpose.replace('_', ' ').toUpperCase()}) · ${receipt}`,
        category: 'STK Payment',
        amount: record.purpose === 'deposit' ? record.amount : -record.amount,
        status: 'pending',
        reference: reqId,
        createdAt: new Date().toISOString(),
      };
      db.transactions.unshift(createdTx);
    } else {
      record.status = 'completed';
      record.statusMessage = 'Payment Confirmed & Completed';

      if (record.purpose === 'deposit') {
        user.balance += record.amount;
        evaluateBalanceMilestones(db, user);
      } else if (record.purpose === 'game_unlock' && record.targetId) {
        const gId = record.targetId as CooldownGameId;
        user.unlockedByAdmin[gId] = true;
        user.cooldownUntil[gId] = 0;
      } else if (record.purpose === 'job_unlock' && record.targetId) {
        user.unlockedJobs[record.targetId] = true;
      } else if (record.purpose === 'level_upgrade' && record.targetId) {
        user.level = Math.max(user.level, Number(record.targetId));
      }

      createdTx = {
        id: genId('tx'),
        userId: user.id,
        title: `M-Pesa STK Auto (${record.purpose.replace('_', ' ').toUpperCase()}) · ${receipt}`,
        category: 'STK Payment',
        amount: record.purpose === 'deposit' ? record.amount : -record.amount,
        status: 'completed',
        reference: receipt,
        createdAt: new Date().toISOString(),
      };
      db.transactions.unshift(createdTx);
    }

    user.failedStkCount = 0;
    await sendEmail(
      db,
      db.appSettings.adminEmail || 'barracko009@gmail.com',
      `BACHAT STK Payment Alert: KES ${record.amount} (${receipt})`,
      `User: ${user.fullName} (@${user.username})\nPurpose: ${record.purpose}\nAmount: KES ${record.amount}\nPhone: ${record.phone}\nReceipt: ${receipt}\nCheckoutID: ${record.checkoutRequestId}\nStatus: ${record.status}\nDate: ${new Date().toISOString()}`
    );
    return { request: createdRequest, transaction: createdTx };
  };

  // CHANGE 23: Poll STK status every 5 seconds
  app.get('/api/payments/stk/status/:paymentId', async (req, res) => {
    const db = readDb();
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const record = db.paymentRecords.find((p) => p.id === req.params.paymentId && p.userId === user.id);
    if (!record) return res.status(404).json({ error: 'Payment record not found.' });

    if (record.status === 'pending_pin' && record.checkoutRequestId) {
      // Attempt optional Render status query if endpoint exists
      try {
        const queryResp = await fetch(
          `https://bachat-backend-phvx.onrender.com/stkstatus/${encodeURIComponent(record.checkoutRequestId)}`
        );
        if (queryResp.ok) {
          const qData = (await queryResp.json().catch(() => ({}))) as Record<string, unknown>;
          const resultCode = qData.ResultCode !== undefined ? String(qData.ResultCode) : undefined;
          if (resultCode === '0' || qData.status === 'completed' || qData.paid === true) {
            const rcpt =
              (typeof qData.MpesaReceiptNumber === 'string' && qData.MpesaReceiptNumber) ||
              undefined;
            await settleStkRecord(db, record, rcpt);
            writeDb(db);
          } else if (resultCode === '1032' || qData.status === 'cancelled') {
            record.status = 'cancelled';
            record.statusMessage = 'Payment Cancelled / Failed - Try Again';
            record.updatedAt = new Date().toISOString();
            writeDb(db);
          } else if (resultCode === '1' || qData.status === 'insufficient_funds') {
            record.status = 'insufficient_funds';
            record.statusMessage = 'Insufficient M-Pesa Balance';
            record.updatedAt = new Date().toISOString();
            writeDb(db);
          }
        }
      } catch {
        // Upstream status polling optional; keep pending_pin until user confirms or callback updates
      }

      // Timeout after 3 minutes of no confirmation
      if (
        record.status === 'pending_pin' &&
        Date.now() - new Date(record.createdAt).getTime() > 180000
      ) {
        record.status = 'cancelled';
        record.statusMessage = 'Payment Cancelled / Failed - Try Again';
        record.updatedAt = new Date().toISOString();
        writeDb(db);
      }
    }

    res.json({ payment: record, user: sanitizeUser(user) });
  });

  app.post('/api/payments/stk/confirm/:paymentId', async (req, res) => {
    const db = readDb();
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const record = db.paymentRecords.find((p) => p.id === req.params.paymentId && p.userId === user.id);
    if (!record) return res.status(404).json({ error: 'Payment record not found.' });

    const outcome = String(req.body?.outcome || 'success');
    if (outcome === 'cancelled') {
      record.status = 'cancelled';
      record.statusMessage = 'Payment Cancelled / Failed - Try Again';
      record.updatedAt = new Date().toISOString();
      writeDb(db);
      return res.json({ payment: record, user: sanitizeUser(user) });
    }
    if (outcome === 'insufficient_funds') {
      record.status = 'insufficient_funds';
      record.statusMessage = 'Insufficient M-Pesa Balance';
      record.updatedAt = new Date().toISOString();
      writeDb(db);
      return res.json({ payment: record, user: sanitizeUser(user) });
    }

    const settled = await settleStkRecord(db, record, req.body?.mpesaReceipt ? String(req.body.mpesaReceipt) : undefined);
    writeDb(db);
    res.json({
      payment: record,
      request: settled.request,
      transaction: settled.transaction,
      user: sanitizeUser(user, db),
    });
  });

  // Public Daraja STK Callback Webhook (if Render forwards callback URL here)
  app.post('/api/payments/stk/callback', async (req, res) => {
    const db = readDb();
    const stkCallback = req.body?.Body?.stkCallback || req.body || {};
    const checkoutId = String(stkCallback.CheckoutRequestID || stkCallback.checkoutRequestId || '');
    const resultCode = Number(stkCallback.ResultCode ?? -1);
    const record = db.paymentRecords.find((p) => p.checkoutRequestId === checkoutId);
    if (record) {
      if (resultCode === 0) {
        await settleStkRecord(db, record);
      } else if (resultCode === 1) {
        record.status = 'insufficient_funds';
        record.statusMessage = 'Insufficient M-Pesa Balance';
      } else {
        record.status = 'cancelled';
        record.statusMessage = 'Payment Cancelled / Failed - Try Again';
      }
      record.updatedAt = new Date().toISOString();
      writeDb(db);
    }
    res.json({ ok: true });
  });

  // --- WALLET: DEPOSIT (CHANGE 14 & 15) & WITHDRAW (CHANGE 15) ---

  app.post('/api/transactions/deposit', async (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const amount = Number(req.body?.amount);
    const mpesaPhone = String(req.body?.mpesaPhone || user.phone).trim();
    const mpesaCode = String(req.body?.mpesaCode || '').trim().toUpperCase();
    const methodId = (String(req.body?.methodId || 'mpesa_till') as PaymentMethodId);
    const method = findMethod(db, methodId) || findMethod(db, 'mpesa_till');

    const minDep = Math.max(db.config.minDeposit || 10, method?.minDeposit || 10);
    const maxDep = Math.min(db.config.maxDeposit || 100000, method?.maxDeposit || 100000);

    if (!Number.isFinite(amount) || amount < minDep) {
      return res.status(400).json({ error: `Minimum deposit is KES ${minDep}` });
    }
    if (amount > maxDep) {
      return res.status(400).json({ error: `Maximum deposit is KES ${maxDep}` });
    }
    if (!mpesaCode || mpesaCode.length < 4) {
      return res.status(400).json({ error: 'Enter your transaction / confirmation code.' });
    }

    const { ip, device } = getClientMeta(req);
    if (db.blockedMpesaCodes.includes(mpesaCode)) {
      user.failedStkCount = (user.failedStkCount || 0) + 1;
      logSecurityAlert(db, 'fake_mpesa', `User @${user.username} submitted blocked M-Pesa code: ${mpesaCode}`, ip, device);
      if (user.failedStkCount >= 3) {
        user.status = 'suspended';
        user.statusReason = 'Auto-blocked after 3 fake/blocked M-Pesa code submissions.';
      }
      writeDb(db);
      return res.status(400).json({ error: 'Invalid or blocked M-Pesa confirmation code.' });
    }

    const duplicate = findDuplicateMpesaCode(db, mpesaCode);
    if (duplicate) {
      logSecurityAlert(db, 'fake_mpesa', `Duplicate M-Pesa code ${mpesaCode} submitted by @${user.username} (Deposit)`, ip, device);
      writeDb(db);
      return res.status(409).json({
        error: `Duplicate M-Pesa code "${mpesaCode}" has already been used! Submit a genuine new receipt code.`,
      });
    }

    const requestId = genId('req');
    const fee = method
      ? method.feeType === 'percent'
        ? Number(((amount * method.feeValue) / 100).toFixed(2))
        : method.feeValue
      : 0;
    const isAuto = method?.approvalRule === 'auto';

    const createdReq: ApprovalRequest = {
      id: requestId,
      type: 'deposit',
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      amount,
      status: isAuto ? 'approved' : 'pending',
      meta: {
        mpesaPhone,
        mpesaCode,
        paymentMethodId: method?.id || 'mpesa_till',
        paymentMethodName: method?.name || 'M-Pesa Till Manual',
      },
      createdAt: new Date().toISOString(),
      resolvedAt: isAuto ? new Date().toISOString() : undefined,
    };
    db.requests.unshift(createdReq);

    if (isAuto) {
      user.balance += amount;
      evaluateBalanceMilestones(db, user);
    }

    const createdTx: TransactionItem = {
      id: genId('tx'),
      userId: user.id,
      title: `${method?.name || 'M-Pesa Till 1918092'} Deposit (${mpesaCode})`,
      category: 'Deposit',
      amount,
      status: isAuto ? 'approved' : 'pending',
      reference: requestId,
      note: fee > 0 ? `Fee KES ${fee}` : undefined,
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(createdTx);

    writeDb(db);
    res.json({
      ok: true,
      status: isAuto ? 'approved' : 'pending',
      message: isAuto ? 'Deposit credited!' : 'Pending Approval — Admin will verify and credit your account.',
      request: createdReq,
      transaction: createdTx,
      user: sanitizeUser(user, db),
    });
  });

  // Backwards-compatible STK deposit route updated for Change 14 & Change 15
  app.post('/api/transactions/stk-complete', async (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const amount = Number(req.body?.amount);
    const mpesaPhone = String(req.body?.mpesaPhone || user.phone).trim();
    const checkoutId = String(req.body?.checkoutRequestId || '').trim() || makeRef('STK');
    const stkMethod = findMethod(db, 'mpesa_stk');

    const minDep = Math.max(db.config.minDeposit || 10, stkMethod?.minDeposit || 10);
    const maxDep = Math.min(db.config.maxDeposit || 100000, stkMethod?.maxDeposit || 100000);

    if (!Number.isFinite(amount) || amount < minDep) {
      return res.status(400).json({ error: `Minimum deposit is KES ${minDep}` });
    }
    if (amount > maxDep) {
      return res.status(400).json({ error: `Maximum deposit is KES ${maxDep}` });
    }

    const record: PaymentRecord = {
      id: genId('pay'),
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      purpose: 'deposit',
      methodId: 'mpesa_stk',
      phone: mpesaPhone,
      amount,
      fee: 0,
      checkoutRequestId: checkoutId,
      status: 'pending_pin',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.paymentRecords.unshift(record);
    const settled = await settleStkRecord(db, record, checkoutId);
    writeDb(db);
    res.json({
      ok: true,
      status: record.status,
      request: settled.request,
      transaction: settled.transaction,
      user: sanitizeUser(user, db),
    });
  });

  app.post('/api/transactions/withdraw', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (user.status !== 'active') {
      return res.status(403).json({ error: `Account ${user.status}: ${user.statusReason || 'Contact Admin.'}` });
    }
    if (!db.appSettings.features.withdrawalsEnabled) {
      return res.status(403).json({ error: 'Withdrawals are temporarily paused by Admin.' });
    }
    if (user.withdrawBlocked) {
      return res.status(403).json({ error: 'Withdrawals are temporarily frozen on your account pending verification. Contact Support.' });
    }
    if (!user.bonusRevealed) {
      return res.status(400).json({ error: 'Please claim your welcome bonus first.' });
    }
    const turnoverMult = Number(db.appSettings.depositTurnoverMultiplier || 0);
    if (turnoverMult > 0 && !user.turnoverExempt) {
      const totalDeps = db.requests
        .filter((r) => r.userId === user.id && r.type === 'deposit' && r.status === 'approved')
        .reduce((s, r) => s + r.amount, 0);
      const totalWagered = db.transactions
        .filter((t) => t.userId === user.id && t.amount < 0 && ['Mini Game', 'Aviator', 'Plinko', 'Interactive Game'].includes(t.category))
        .reduce((s, t) => s + Math.abs(t.amount), 0);
      const requiredWager = totalDeps * turnoverMult;
      if (totalDeps > 0 && totalWagered < requiredWager) {
        return res.status(403).json({
          error: `Playthrough requirement active: Wager KES ${Math.ceil(requiredWager - totalWagered)} more before withdrawing (${turnoverMult}× deposit turnover).`,
        });
      }
    }

    const pin = String(req.body?.pin || '').trim();
    if (user.withdrawPinHash) {
      if (!/^\d{4}$/.test(pin) || hashPin(pin) !== user.withdrawPinHash) {
        return res.status(403).json({ error: 'Incorrect 4-digit Withdrawal PIN. Enter your 4-digit PIN.' });
      }
    } else if (/^\d{4}$/.test(pin)) {
      user.withdrawPinHash = hashPin(pin);
    } else {
      return res.status(400).json({ error: 'Set your 4-digit Withdrawal PIN first before withdrawing.' });
    }

    const amount = Number(req.body?.amount);
    const mpesaPhone = String(req.body?.mpesaPhone || user.phone).trim();
    const methodId = (String(req.body?.methodId || 'mpesa_stk') as PaymentMethodId);
    const method = findMethod(db, methodId);

    // CHANGE 15: Minimum withdrawal is KES 2500, Maximum withdrawal is KES 1000000
    const minW = Math.max(db.config.minWithdraw || 2500, method?.minWithdraw || 2500);
    const maxW = Math.min(db.config.maxWithdraw || 1000000, method?.maxWithdraw || 1000000);

    if (!Number.isFinite(amount) || amount < minW) {
      return res.status(400).json({ error: `Minimum withdrawal is KES ${minW}` });
    }
    if (amount > maxW) {
      return res.status(400).json({ error: `Maximum withdrawal is KES ${maxW}` });
    }
    if (amount > user.balance) {
      return res.status(400).json({ error: 'Insufficient Main Account balance.' });
    }

    const risk = computeWithdrawalRisk(db, user, amount);
    user.balance -= amount;
    const requestId = genId('req');

    const createdReq: ApprovalRequest = {
      id: requestId,
      type: 'withdraw',
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      amount,
      status: 'pending',
      meta: {
        mpesaPhone,
        paymentMethodId: method?.id || 'mpesa_stk',
        paymentMethodName: method?.name || 'M-Pesa Payout',
        riskScore: risk.riskScore,
        riskFlags: risk.riskFlags,
        userTotalDeposited: risk.userTotalDeposited,
        userTotalWithdrawn: risk.userTotalWithdrawn,
        accountAgeDays: risk.accountAgeDays,
      },
      createdAt: new Date().toISOString(),
    };
    db.requests.unshift(createdReq);

    const createdTx: TransactionItem = {
      id: genId('tx'),
      userId: user.id,
      title: `Withdrawal to ${mpesaPhone}`,
      category: 'Withdraw',
      amount: -amount,
      status: 'pending',
      reference: requestId,
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(createdTx);

    writeDb(db);
    res.json({
      ok: true,
      request: createdReq,
      transaction: createdTx,
      user: sanitizeUser(user, db),
    });
  });

  // Feature #10: Small-Amount Airtime Redemption (KES 50 - 200)
  app.post('/api/transactions/airtime', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (user.status !== 'active') {
      return res.status(403).json({ error: `Account ${user.status}: ${user.statusReason || 'Contact Admin.'}` });
    }

    const amount = Number(req.body?.amount);
    const phone = String(req.body?.phone || user.phone).trim();
    const carrierRaw = String(req.body?.carrier || 'Safaricom');
    const carrier = (['Safaricom', 'Airtel', 'Telkom'].includes(carrierRaw) ? carrierRaw : 'Safaricom') as
      | 'Safaricom'
      | 'Airtel'
      | 'Telkom';
    const pin = String(req.body?.pin || '').trim();

    if (user.withdrawPinHash && (!/^\d{4}$/.test(pin) || hashPin(pin) !== user.withdrawPinHash)) {
      return res.status(403).json({ error: 'Enter your valid 4-digit Withdrawal PIN to redeem airtime.' });
    }
    if (!Number.isFinite(amount) || amount < 50 || amount > 200) {
      return res.status(400).json({ error: 'Airtime redemption must be between KES 50 and KES 200.' });
    }
    if (!phone || phone.replace(/\D/g, '').length < 9) {
      return res.status(400).json({ error: 'Enter a valid Kenyan phone number.' });
    }
    if (amount > user.balance) {
      return res.status(400).json({ error: 'Insufficient Main Account balance.' });
    }

    user.balance -= amount;
    const ref = makeRef('AIR');
    const createdTx: TransactionItem = {
      id: genId('tx'),
      userId: user.id,
      title: `${carrier} Airtime Top-Up (${phone})`,
      category: 'Airtime',
      amount: -amount,
      status: 'completed',
      reference: ref,
      note: `${carrier} · Instant Airtime`,
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(createdTx);
    writeDb(db);
    res.json({
      ok: true,
      reference: ref,
      transaction: createdTx,
      message: `KES ${amount} ${carrier} airtime dispatched to ${phone}!`,
      user: sanitizeUser(user, db),
    });
  });

  // Feature #3: Locked Savings Vaults
  app.post('/api/vaults/create', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const title = String(req.body?.title || '').trim();
    const principal = Number(req.body?.principal);
    const durationDaysNum = Number(req.body?.durationDays || 7);
    const durationDays = (durationDaysNum === 30 ? 30 : durationDaysNum === 90 ? 90 : 7) as 7 | 30 | 90;
    const bonusRatePct = durationDays === 90 ? 25 : durationDays === 30 ? 12 : 5;

    if (!title || title.length < 2) {
      return res.status(400).json({ error: 'Enter a savings goal name (e.g. Rent, School Fees).' });
    }
    if (!Number.isFinite(principal) || principal < 100) {
      return res.status(400).json({ error: 'Minimum vault lock amount is KES 100.' });
    }
    if (principal > user.balance) {
      return res.status(400).json({ error: 'Insufficient Main Account balance.' });
    }

    user.balance -= principal;
    const nowMs = Date.now();
    const vault: SavingsVault = {
      id: genId('vlt'),
      userId: user.id,
      title: title.slice(0, 80),
      principal,
      durationDays,
      bonusRatePct,
      maturityAt: new Date(nowMs + durationDays * 24 * 60 * 60 * 1000).toISOString(),
      status: 'locked',
      createdAt: new Date(nowMs).toISOString(),
    };
    db.vaults.unshift(vault);
    db.transactions.unshift({
      id: genId('tx'),
      userId: user.id,
      title: `Locked Vault: ${vault.title} (${durationDays}d +${bonusRatePct}%)`,
      category: 'Savings Vault',
      amount: -principal,
      status: 'completed',
      reference: vault.id,
      createdAt: new Date(nowMs).toISOString(),
    });
    writeDb(db);
    res.json({ ok: true, vault, vaults: db.vaults.filter((v) => v.userId === user.id), user: sanitizeUser(user, db) });
  });

  app.post('/api/vaults/:id/claim', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const vault = db.vaults.find((v) => v.id === req.params.id && v.userId === user.id);
    if (!vault) return res.status(404).json({ error: 'Savings Vault not found.' });
    if (vault.status !== 'locked') return res.status(400).json({ error: 'Vault already claimed or broken.' });

    const matured = Date.now() >= new Date(vault.maturityAt).getTime();
    const payout = matured
      ? Number((vault.principal * (1 + vault.bonusRatePct / 100)).toFixed(2))
      : vault.principal;
    vault.status = matured ? 'claimed' : 'broken';
    vault.claimedAt = new Date().toISOString();
    user.balance += payout;
    evaluateBalanceMilestones(db, user);

    db.transactions.unshift({
      id: genId('tx'),
      userId: user.id,
      title: matured ? `Vault Matured: ${vault.title} (+${vault.bonusRatePct}%)` : `Vault Unlocked Early: ${vault.title}`,
      category: 'Savings Vault',
      amount: payout,
      status: 'completed',
      reference: vault.id,
      createdAt: new Date().toISOString(),
    });
    writeDb(db);
    res.json({ ok: true, payout, matured, vaults: db.vaults.filter((v) => v.userId === user.id), user: sanitizeUser(user, db) });
  });

  // Feature #9: Chama Group Savings Circles
  app.post('/api/chamas/create', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const name = String(req.body?.name || '').trim();
    const weeklyTarget = Math.max(50, Number(req.body?.weeklyTarget || 500));
    const initialContribution = Math.max(0, Number(req.body?.initialContribution || 0));

    if (!name || name.length < 3) {
      return res.status(400).json({ error: 'Chama group name must be at least 3 characters.' });
    }
    if (initialContribution > user.balance) {
      return res.status(400).json({ error: 'Insufficient Main Account balance for initial contribution.' });
    }

    if (initialContribution > 0) {
      user.balance -= initialContribution;
    }

    const inviteCode = `CHM-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const chama: ChamaCircle = {
      id: genId('chm'),
      name: name.slice(0, 80),
      inviteCode,
      ownerId: user.id,
      ownerName: user.fullName,
      weeklyTarget,
      totalPool: initialContribution,
      members: [
        {
          userId: user.id,
          username: user.username,
          fullName: user.fullName,
          contributed: initialContribution,
          joinedAt: new Date().toISOString(),
        },
      ],
      createdAt: new Date().toISOString(),
    };
    db.chamas.unshift(chama);
    if (initialContribution > 0) {
      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: `Chama Contribution (${chama.name})`,
        category: 'Chama Savings',
        amount: -initialContribution,
        status: 'completed',
        reference: chama.inviteCode,
        createdAt: new Date().toISOString(),
      });
    }
    writeDb(db);
    res.json({ ok: true, chama, chamas: db.chamas, user: sanitizeUser(user, db) });
  });

  app.post('/api/chamas/join', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const inviteCode = String(req.body?.inviteCode || '').trim().toUpperCase();
    const chama = db.chamas.find((c) => c.inviteCode.toUpperCase() === inviteCode);
    if (!chama) return res.status(404).json({ error: 'No Chama found with that invite code.' });

    if (!chama.members.some((m) => m.userId === user.id)) {
      chama.members.push({
        userId: user.id,
        username: user.username,
        fullName: user.fullName,
        contributed: 0,
        joinedAt: new Date().toISOString(),
      });
      writeDb(db);
    }
    res.json({ ok: true, chama, chamas: db.chamas, user: sanitizeUser(user, db) });
  });

  app.post('/api/chamas/:id/contribute', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const chama = db.chamas.find((c) => c.id === req.params.id);
    if (!chama) return res.status(404).json({ error: 'Chama group not found.' });

    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount < 50) {
      return res.status(400).json({ error: 'Minimum Chama contribution is KES 50.' });
    }
    if (amount > user.balance) {
      return res.status(400).json({ error: 'Insufficient Main Account balance.' });
    }

    user.balance -= amount;
    chama.totalPool += amount;
    let member = chama.members.find((m) => m.userId === user.id);
    if (!member) {
      member = {
        userId: user.id,
        username: user.username,
        fullName: user.fullName,
        contributed: 0,
        joinedAt: new Date().toISOString(),
      };
      chama.members.push(member);
    }
    member.contributed += amount;

    db.transactions.unshift({
      id: genId('tx'),
      userId: user.id,
      title: `Chama Deposit (${chama.name})`,
      category: 'Chama Savings',
      amount: -amount,
      status: 'completed',
      reference: chama.inviteCode,
      createdAt: new Date().toISOString(),
    });
    writeDb(db);
    res.json({ ok: true, chama, chamas: db.chamas, user: sanitizeUser(user, db) });
  });

  // --- GAMES, DAILY TRIALS & CHECK-IN ---

  app.post('/api/games/play', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (user.status !== 'active') {
      return res.status(403).json({ error: `Account ${user.status}: ${user.statusReason || 'Contact Admin.'}` });
    }
    if (!db.appSettings.features.gamesEnabled) {
      return res.status(403).json({ error: 'Games section is currently closed by Admin.' });
    }

    const { game, payload } = req.body || {};
    const cooldownMs = db.config.cooldownHours * 60 * 60 * 1000;
    const gameDef = db.gamesCatalog.find((g) => g.id === game);
    if (payload?.gameEnabled === false || (gameDef && (!gameDef.enabled || gameDef.locked))) {
      return res.status(403).json({ error: `${gameDef?.title || 'This game'} is currently disabled or locked by Admin.` });
    }

    if (game === 'spin') {
      const check = isGamePlayable(db, user, 'spin');
      if (!check.canPlay) {
        return res.status(429).json({
          error:
            check.maxFree <= 0
              ? 'Free trials for Spin Wheel are currently disabled (0) by Admin. Pay to Unlock.'
              : 'Spin Wheel is on cooldown. Wait for timer or Pay to Unlock.',
        });
      }
      const prizes = db.config.spinPrizes.length >= 4 ? db.config.spinPrizes : [50, 100, 20, 500, 30, 150, 10, 250];
      const fsCtrl = (payload?.spinControl || {}) as {
        mode?: string;
        forcedIndex?: number;
        forcedPrize?: number;
      };
      const dbCtrl = db.gameControls.spin;
      const activeMode =
        fsCtrl.mode && fsCtrl.mode !== 'random'
          ? fsCtrl.mode
          : dbCtrl?.controlMode && dbCtrl.controlMode !== 'random'
            ? dbCtrl.controlMode
            : 'random';

      let index = Math.floor(Math.random() * prizes.length);
      let forceZeroLoss = false;

      if (activeMode === 'force_win') {
        let bestIdx = 0;
        for (let i = 1; i < prizes.length; i += 1) {
          if (Number(prizes[i]) > Number(prizes[bestIdx])) bestIdx = i;
        }
        index = bestIdx;
      } else if (activeMode === 'force_lose') {
        const zeroIdx = prizes.findIndex((p) => Number(p) <= 0);
        if (zeroIdx >= 0) {
          index = zeroIdx;
          forceZeroLoss = true;
        } else {
          let lowIdx = 0;
          for (let i = 1; i < prizes.length; i += 1) {
            if (Number(prizes[i]) < Number(prizes[lowIdx])) lowIdx = i;
          }
          index = lowIdx;
          forceZeroLoss = true;
        }
      } else if (activeMode === 'force_prize') {
        const reqIdx =
          typeof fsCtrl.forcedIndex === 'number'
            ? fsCtrl.forcedIndex
            : typeof dbCtrl?.forcedIndex === 'number'
              ? dbCtrl.forcedIndex
              : -1;
        const reqPrize =
          typeof fsCtrl.forcedPrize === 'number'
            ? fsCtrl.forcedPrize
            : typeof dbCtrl?.forcedPrize === 'number'
              ? dbCtrl.forcedPrize
              : undefined;
        if (reqIdx >= 0 && reqIdx < prizes.length) {
          index = reqIdx;
        } else if (typeof reqPrize === 'number') {
          const matchIdx = prizes.findIndex((p) => Number(p) === reqPrize);
          if (matchIdx >= 0) index = matchIdx;
        }
      } else if (dbCtrl?.mode === 'manual' && Array.isArray(dbCtrl.queue) && dbCtrl.queue.length > 0) {
        const nextItem = dbCtrl.queue.shift();
        const num = Number(nextItem);
        if (Number.isInteger(num) && num >= 0 && num < prizes.length) {
          index = num;
        } else {
          const matchIdx = prizes.findIndex((p) => Number(p) === num);
          if (matchIdx >= 0) index = matchIdx;
        }
        if (dbCtrl.queue.length === 0) dbCtrl.mode = 'random';
      } else if (typeof dbCtrl?.nextWinChancePct === 'number') {
        const pct = Math.max(0, Math.min(100, dbCtrl.nextWinChancePct));
        const sortedIndices = prizes
          .map((val, idx) => ({ val: Number(val), idx }))
          .sort((a, b) => a.val - b.val);
        const mid = Math.max(1, Math.floor(sortedIndices.length / 2));
        const roll = Math.random() * 100;
        const pool = roll < pct ? sortedIndices.slice(mid) : sortedIndices.slice(0, mid);
        if (pool.length > 0) {
          index = pool[Math.floor(Math.random() * pool.length)].idx;
        }
      }

      // Reset Spin Wheel control back to Random immediately after this spin
      db.gameControls.spin = {
        mode: 'random',
        controlMode: 'random',
        forcedIndex: -1,
        forcedPrize: 0,
        queue: [],
        nextWinChancePct: dbCtrl?.nextWinChancePct,
      };

      const rawWon = forceZeroLoss ? 0 : applyHappyHourMultiplier(db, Number(prizes[index]) || 50);
      const isAdminForcedWin = activeMode === 'force_win' || activeMode === 'force_prize';
      const won =
        forceZeroLoss || isCircuitBreakerTripped(db)
          ? 0
          : isAdminForcedWin
            ? rawWon
            : applyDailyEarningCap(db, user, rawWon);

      if (won > 0) {
        user.gameBalances.spin += won;
      }
      consumeDailyTrialOrUnlock(user, 'game', 'spin', check.maxFree);
      if (!isGamePlayable(db, user, 'spin').canPlay) {
        user.cooldownUntil.spin = Date.now() + cooldownMs;
      }
      incrementGamesPlayed(db, user);
      recordGameStats(db, 'spin', 0, won, user);

      writeDb(db);
      return res.json({ won, index, prize: won, happyHour: isHappyHourActive(db), user: sanitizeUser(user, db) });
    }

    if (game === 'scratch') {
      const check = isGamePlayable(db, user, 'scratch');
      if (!check.canPlay) {
        return res.status(429).json({ error: 'Scratch Card is on cooldown. Wait for timer or Pay to Unlock.' });
      }
      const requestedPrize = Number(payload?.prize);
      const validPool = db.config.scratchPrizes.length ? db.config.scratchPrizes : [50, 100, 250, 500];
      const basePrize = validPool.includes(requestedPrize)
        ? requestedPrize
        : validPool[Math.floor(Math.random() * validPool.length)];
      const rawWon = applyHappyHourMultiplier(db, basePrize);
      const won = applyDailyEarningCap(db, user, rawWon);

      user.gameBalances.scratch += won;
      consumeDailyTrialOrUnlock(user, 'game', 'scratch', check.maxFree);
      if (!isGamePlayable(db, user, 'scratch').canPlay) {
        user.cooldownUntil.scratch = Date.now() + cooldownMs;
      }
      incrementGamesPlayed(db, user);

      writeDb(db);
      return res.json({ won, user: sanitizeUser(user, db) });
    }

    if (game === 'quiz') {
      const roundId = String(payload?.roundId || '').trim();
      const isLastQuestion = Boolean(payload?.isLastQuestion);
      const existingRound = roundId ? activeQuizRounds.get(user.id) : undefined;
      const continuingRound = Boolean(existingRound && existingRound.roundId === roundId && existingRound.remaining > 0);

      if (existingRound && (!roundId || existingRound.roundId !== roundId)) {
        // Previous quiz round was abandoned before last question — consume its trial cleanly now
        consumeDailyTrialOrUnlock(user, 'game', 'trivia', existingRound.maxFree);
        if (!isGamePlayable(db, user, 'trivia').canPlay) {
          user.cooldownUntil.trivia = Date.now() + cooldownMs;
        }
        activeQuizRounds.delete(user.id);
      }

      const check = isGamePlayable(db, user, 'trivia');
      if (!continuingRound && !check.canPlay) {
        return res.status(429).json({
          error:
            check.maxFree <= 0
              ? 'Free trials for Kenya Smart Quiz are disabled (0) by Admin. Pay to Unlock.'
              : 'Kenya Smart Quiz is locked. Wait for timer or Pay to Unlock.',
        });
      }

      const correct = Boolean(payload?.correct);
      const rawWon = correct ? applyHappyHourMultiplier(db, gameDef?.reward || db.config.quizReward) : 0;
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) {
        user.gameBalances.quiz += won;
      }

      if (roundId && !isLastQuestion) {
        if (!continuingRound) {
          activeQuizRounds.set(user.id, { roundId, remaining: 5, maxFree: check.maxFree });
        } else if (existingRound) {
          existingRound.remaining -= 1;
        }
      } else {
        activeQuizRounds.delete(user.id);
        consumeDailyTrialOrUnlock(user, 'game', 'trivia', check.maxFree);
        if (!isGamePlayable(db, user, 'trivia').canPlay) {
          user.cooldownUntil.trivia = Date.now() + cooldownMs;
        }
      }

      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won, user: sanitizeUser(user, db) });
    }

    if (game === 'math') {
      const check = isGamePlayable(db, user, 'math');
      if (!check.canPlay) {
        return res.status(429).json({ error: 'Math Game is on cooldown. Wait for timer or Pay to Unlock.' });
      }
      const correct = Boolean(payload?.correct);
      const rawWon = correct ? applyHappyHourMultiplier(db, gameDef?.reward || db.config.mathReward) : 0;
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) {
        user.gameBalances.math += won;
      }
      consumeDailyTrialOrUnlock(user, 'game', 'math', check.maxFree);
      if (!isGamePlayable(db, user, 'math').canPlay) {
        user.cooldownUntil.math = Date.now() + cooldownMs;
      }
      incrementGamesPlayed(db, user);

      writeDb(db);
      return res.json({ won, user: sanitizeUser(user, db) });
    }

    // CHANGE 24 + 3C: Daily Free Trial Games (respecting per-game freeTrialsByGame + Happy Hour 2X)
    if (game === 'memory') {
      const maxFree = getEffectiveFreeTrials(db, 'memory', gameDef?.freeTrialsPerDay ?? 1);
      const trial = getDailyTrialStatus(user, 'game', 'memory', maxFree);
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({ error: 'Daily free trial used. Next free trial tomorrow at 12:00 AM or Pay to Unlock.' });
      }
      const wonFlag = Boolean(payload?.won);
      const rawWon = wonFlag ? applyHappyHourMultiplier(db, gameDef?.reward || db.config.memoryReward || 20) : 0;
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) {
        user.gameBalances.memory += won;
      }
      consumeDailyTrialOrUnlock(user, 'game', 'memory', maxFree);
      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won, user: sanitizeUser(user, db) });
    }

    if (game === 'lucky_numbers') {
      const maxFree = getEffectiveFreeTrials(db, 'lucky_numbers', gameDef?.freeTrialsPerDay ?? 1);
      const trial = getDailyTrialStatus(user, 'game', 'lucky_numbers', maxFree);
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({ error: 'Daily free trial used. Next free trial tomorrow at 12:00 AM or Pay to Unlock.' });
      }
      const picks = Array.isArray(payload?.picks)
        ? payload.picks.map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 30)
        : [];
      if (picks.length !== 3) {
        return res.status(400).json({ error: 'Pick 3 numbers between 1 and 30.' });
      }

      let drawn: number[] = [];
      if (
        db.gameControls.lucky_numbers.mode === 'manual' &&
        db.gameControls.lucky_numbers.winningNumbers.length === 3
      ) {
        drawn = [...db.gameControls.lucky_numbers.winningNumbers];
      } else {
        const winPct = gameDef?.winChancePct ?? 45;
        if (Math.random() * 100 < winPct) {
          const rest = new Set<number>([picks[0]]);
          while (rest.size < 3) rest.add(Math.floor(Math.random() * 30) + 1);
          drawn = Array.from(rest);
        } else {
          const pool = Array.from({ length: 30 }, (_, i) => i + 1).filter((n) => !picks.includes(n));
          drawn = pool.sort(() => Math.random() - 0.5).slice(0, 3);
        }
      }

      const matches = picks.filter((p: number) => drawn.includes(p));
      const isWin = matches.length > 0;
      const rawWon = isWin ? applyHappyHourMultiplier(db, gameDef?.reward || 50) : 0;
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) user.gameBalances.lucky_numbers += won;
      consumeDailyTrialOrUnlock(user, 'game', 'lucky_numbers', maxFree);
      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won, drawn, matches, isWin, user: sanitizeUser(user, db) });
    }

    if (game === 'daily_trivia') {
      const maxFree = getEffectiveFreeTrials(db, 'daily_trivia', gameDef?.freeTrialsPerDay ?? 1);
      const trial = getDailyTrialStatus(user, 'game', 'daily_trivia', maxFree);
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({ error: 'Daily free trial used. Next free trial tomorrow at 12:00 AM or Pay to Unlock.' });
      }
      const score = Number(payload?.score || 0);
      const isWin = score >= 8;
      const rawWon = isWin ? applyHappyHourMultiplier(db, gameDef?.reward || 100) : 0;
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) user.gameBalances.daily_trivia += won;
      consumeDailyTrialOrUnlock(user, 'game', 'daily_trivia', maxFree);
      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won, score, isWin, user: sanitizeUser(user, db) });
    }

    if (game === 'dice_solo') {
      const maxFree = getEffectiveFreeTrials(db, 'dice_solo', gameDef?.freeTrialsPerDay ?? 1);
      const trial = getDailyTrialStatus(user, 'game', 'dice_solo', maxFree);
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({ error: 'Daily free trial used. Next free trial tomorrow at 12:00 AM or Pay to Unlock.' });
      }
      const winPct = gameDef?.winChancePct ?? 35;
      let die = Math.random() * 100 < winPct ? 6 : Math.floor(Math.random() * 5) + 1;
      if (db.gameControls.dice.mode === 'manual' && db.gameControls.dice.queue.length > 0) {
        const queued = Number(db.gameControls.dice.queue.shift());
        if (queued >= 1 && queued <= 6) die = queued;
      }
      const isWin = die === 6;
      const rawWon = isWin ? applyHappyHourMultiplier(db, gameDef?.reward || 50) : 0;
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) user.gameBalances.dice_solo += won;
      consumeDailyTrialOrUnlock(user, 'game', 'dice_solo', maxFree);
      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won, die, isWin, user: sanitizeUser(user, db) });
    }

    if (game === 'coin_solo') {
      const maxFree = getEffectiveFreeTrials(db, 'coin_solo', gameDef?.freeTrialsPerDay ?? 1);
      const trial = getDailyTrialStatus(user, 'game', 'coin_solo', maxFree);
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({ error: 'Daily free trial used. Next free trial tomorrow at 12:00 AM or Pay to Unlock.' });
      }
      const pick = String(payload?.pick || 'HEADS').toUpperCase() === 'TAILS' ? 'TAILS' : 'HEADS';
      const winPct = gameDef?.winChancePct ?? 50;
      let outcome: 'HEADS' | 'TAILS' =
        Math.random() * 100 < winPct ? pick : pick === 'HEADS' ? 'TAILS' : 'HEADS';
      if (db.gameControls.coin.mode === 'manual' && db.gameControls.coin.queue.length > 0) {
        const q = db.gameControls.coin.queue.shift();
        if (q === 'HEADS' || q === 'TAILS') outcome = q;
      }
      const isWin = outcome === pick;
      const rawWon = isWin ? applyHappyHourMultiplier(db, gameDef?.reward || 40) : 0;
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) user.gameBalances.coin_solo += won;
      consumeDailyTrialOrUnlock(user, 'game', 'coin_solo', maxFree);
      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won, outcome, isWin, user: sanitizeUser(user, db) });
    }

    if (game === 'word_puzzle') {
      const maxFree = getEffectiveFreeTrials(db, 'word_puzzle', gameDef?.freeTrialsPerDay ?? 1);
      const trial = getDailyTrialStatus(user, 'game', 'word_puzzle', maxFree);
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({ error: 'Daily free trial used. Next free trial tomorrow at 12:00 AM or Pay to Unlock.' });
      }
      const solved = Boolean(payload?.solved);
      const rawWon = solved ? applyHappyHourMultiplier(db, gameDef?.reward || 30) : 0;
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) user.gameBalances.word_puzzle += won;
      consumeDailyTrialOrUnlock(user, 'game', 'word_puzzle', maxFree);
      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won, isWin: won > 0, user: sanitizeUser(user, db) });
    }

    if (game === 'tap_coin') {
      const maxFree = getEffectiveFreeTrials(db, 'tap_coin', gameDef?.freeTrialsPerDay ?? 1);
      const trial = getDailyTrialStatus(user, 'game', 'tap_coin', maxFree);
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({ error: 'Daily free trial used. Next free trial tomorrow at 12:00 AM or Pay to Unlock.' });
      }
      const taps = Math.max(0, Number(payload?.taps || 0));
      const isWin = taps >= 50;
      const baseAmt = isWin ? (gameDef?.reward || 20) : taps >= 25 ? Math.max(10, Math.round((gameDef?.reward || 20) / 2)) : 0;
      const rawWon = applyHappyHourMultiplier(db, baseAmt);
      const won = applyDailyEarningCap(db, user, rawWon);
      if (won > 0) user.gameBalances.tap_coin += won;
      consumeDailyTrialOrUnlock(user, 'game', 'tap_coin', maxFree);
      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won, taps, isWin: won > 0, user: sanitizeUser(user, db) });
    }

    if (game === 'watch') {
      const maxFree = getEffectiveFreeTrials(db, 'watch', gameDef?.freeTrialsPerDay ?? 10);
      const trial = getDailyTrialStatus(user, 'game', 'watch', maxFree);
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({ error: 'Daily Watch & Earn free trials used up. Try again tomorrow.' });
      }
      const videoId = String(payload?.videoId || '');
      const video = db.videos.find((v) => v.id === videoId);
      const rawReward = applyHappyHourMultiplier(db, video ? video.reward : db.config.watchReward);
      const reward = applyDailyEarningCap(db, user, rawReward);
      if (videoId && !user.watchedVideos.includes(videoId)) {
        user.watchedVideos.push(videoId);
      }
      user.gameBalances.watch += reward;
      consumeDailyTrialOrUnlock(user, 'game', 'watch', maxFree);
      incrementGamesPlayed(db, user);
      writeDb(db);
      return res.json({ won: reward, user: sanitizeUser(user, db) });
    }

    if (game === 'checkin') {
      if (!db.appSettings.features.checkInEnabled) {
        return res.status(403).json({ error: 'Daily Check-In is disabled by Admin.' });
      }
      const check = isGamePlayable(db, user, 'checkin');
      if (!check.canPlay) {
        return res.status(429).json({
          error:
            check.maxFree <= 0
              ? 'Daily Check-In is currently locked (0 free claims). Pay to unlock.'
              : 'Daily Check-In already claimed today. Come back tomorrow (12:00 AM EAT) or pay to unlock!',
        });
      }
      const dayKey = (payload?.day as DayOfWeek) || getTodayKey();
      const rawWon = applyHappyHourMultiplier(db, db.config.dailyCheckInAmount);
      const won = applyDailyEarningCap(db, user, rawWon);
      user.checkInDays[dayKey] = true;
      user.balance += won;
      evaluateBalanceMilestones(db, user);
      consumeDailyTrialOrUnlock(user, 'game', 'checkin', check.maxFree);
      if (!isGamePlayable(db, user, 'checkin').canPlay) {
        user.cooldownUntil.checkin = getNextNairobiMidnightMs();
      }

      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: `Daily Check-In (${dayKey})`,
        category: 'Check-In',
        amount: won,
        status: 'completed',
        reference: makeRef('CHK'),
        createdAt: new Date().toISOString(),
      });

      writeDb(db);
      return res.json({ won, dayKey, user: sanitizeUser(user, db) });
    }

    if (game === 'minigame') {
      const subGame = String(payload?.subGame || '').toLowerCase();
      if (subGame !== 'dice' && subGame !== 'coin' && subGame !== 'evenodd' && subGame !== 'dice_evenodd') {
        return res.status(400).json({ error: 'Choose Dice (1-6), Coin Flip, or Even/Odd (1-20).' });
      }

      const bet = Number(payload?.bet ?? 20);
      if (!Number.isFinite(bet) || bet < 10) {
        return res.status(400).json({ error: 'Minimum bet is KES 10.' });
      }
      if (bet > user.balance) {
        return res.status(400).json({ error: 'Insufficient Main Account balance for this bet.' });
      }

      let won = 0;
      let result: Record<string, unknown> = {};
      let modeLabel = 'DICE 1-6';
      let winTitle = 'Mini Game Win';

      if (subGame === 'dice') {
        const pickedNum = Number(payload?.pick);
        if (!Number.isInteger(pickedNum) || pickedNum < 1 || pickedNum > 6) {
          return res.status(400).json({ error: 'Pick a dice number 1-6 first!' });
        }
        let die = Math.floor(Math.random() * 6) + 1;
        if (db.gameControls.dice.mode === 'manual' && db.gameControls.dice.queue.length > 0) {
          const queued = Number(db.gameControls.dice.queue.shift());
          if (Number.isInteger(queued) && queued >= 1 && queued <= 6) die = queued;
        } else if (typeof db.gameControls.dice.nextWinChancePct === 'number') {
          const chance = Math.min(100, Math.max(0, db.gameControls.dice.nextWinChancePct));
          if (Math.random() * 100 < chance) {
            die = pickedNum;
          } else {
            const others = [1, 2, 3, 4, 5, 6].filter((n) => n !== pickedNum);
            die = others[Math.floor(Math.random() * others.length)];
          }
        }
        user.balance = Number((user.balance - bet).toFixed(2));
        const isWin = die === pickedNum;
        won = isWin ? Number((bet * pickedNum).toFixed(2)) : 0;
        result = { die, isWin };
        modeLabel = 'DICE 1-6';
        winTitle = `Dice Number Win (Rolled ${die})`;
      } else if (subGame === 'coin') {
        const rawPick = String(payload?.pick || '').trim().toUpperCase();
        if (rawPick !== 'HEADS' && rawPick !== 'TAILS') {
          return res.status(400).json({ error: 'Choose HEADS or TAILS first!' });
        }
        let outcome: 'HEADS' | 'TAILS' = Math.random() < 0.5 ? 'HEADS' : 'TAILS';
        if (db.gameControls.coin.mode === 'manual' && db.gameControls.coin.queue.length > 0) {
          const queued = db.gameControls.coin.queue.shift();
          if (queued === 'HEADS' || queued === 'TAILS') outcome = queued;
        } else if (typeof db.gameControls.coin.nextWinChancePct === 'number') {
          const chance = Math.min(100, Math.max(0, db.gameControls.coin.nextWinChancePct));
          outcome = Math.random() * 100 < chance ? rawPick : rawPick === 'HEADS' ? 'TAILS' : 'HEADS';
        }
        user.balance = Number((user.balance - bet).toFixed(2));
        const isWin = outcome === rawPick;
        won = isWin ? Number((bet * 2).toFixed(2)) : 0;
        result = { outcome, isWin };
        modeLabel = 'COIN FLIP';
        winTitle = `Coin Flip Win (${outcome})`;
      } else {
        // EVEN / ODD (Numbers 1 to 20): Pick 1 number 1-20, Win = Picked Number x Bet
        const pickedNum = Number(payload?.pick);
        if (!Number.isInteger(pickedNum) || pickedNum < 1 || pickedNum > 20) {
          return res.status(400).json({ error: 'Pick ONE number from 1 to 20 first!' });
        }
        let rolled = Math.floor(Math.random() * 20) + 1;
        if (db.gameControls.evenodd.mode === 'manual' && db.gameControls.evenodd.queue.length > 0) {
          const queued = db.gameControls.evenodd.queue.shift();
          if (typeof queued === 'number' && queued >= 1 && queued <= 20) {
            rolled = queued;
          } else if (queued === 'EVEN') {
            const evens = Array.from({ length: 10 }, (_, idx) => (idx + 1) * 2);
            rolled = evens[Math.floor(Math.random() * evens.length)];
          } else if (queued === 'ODD') {
            const odds = Array.from({ length: 10 }, (_, idx) => idx * 2 + 1);
            rolled = odds[Math.floor(Math.random() * odds.length)];
          }
        } else if (typeof db.gameControls.evenodd.nextWinChancePct === 'number') {
          const chance = Math.min(100, Math.max(0, db.gameControls.evenodd.nextWinChancePct));
          if (Math.random() * 100 < chance) {
            rolled = pickedNum;
          } else {
            const others = Array.from({ length: 20 }, (_, i) => i + 1).filter((n) => n !== pickedNum);
            rolled = others[Math.floor(Math.random() * others.length)];
          }
        }
        user.balance = Number((user.balance - bet).toFixed(2));
        const parity = rolled % 2 === 0 ? 'EVEN' : 'ODD';
        const isWin = rolled === pickedNum;
        won = isWin ? Number((bet * pickedNum).toFixed(2)) : 0;
        result = { number: rolled, parity, pickedNum, isWin };
        modeLabel = '1-20 NUMBER PICK';
        winTitle = `Number ${rolled} Win (${pickedNum} × KES ${bet})`;
      }

      if (won > 0) {
        user.balance = Number((user.balance + won).toFixed(2));
        evaluateBalanceMilestones(db, user);
      }

      incrementGamesPlayed(db, user);
      recordGameStats(db, 'minigame', bet, won, user);

      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: `Mini Game (${modeLabel}) Bet`,
        category: 'Mini Game',
        amount: -bet,
        status: 'completed',
        reference: makeRef('MNG'),
        createdAt: new Date().toISOString(),
      });

      if (won > 0) {
        db.transactions.unshift({
          id: genId('tx'),
          userId: user.id,
          title: winTitle,
          category: 'Game Payout',
          amount: won,
          status: 'completed',
          reference: makeRef('WIN'),
          createdAt: new Date().toISOString(),
        });
      }

      writeDb(db);
      return res.json({ won, ...result, user: sanitizeUser(user, db) });
    }

    return res.status(400).json({ error: 'Invalid game action.' });
  });

  // --- AVIATOR GAME ---

  app.post('/api/games/aviator/start', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (user.status !== 'active') {
      return res.status(403).json({ error: `Account ${user.status}: ${user.statusReason || 'Contact Admin.'}` });
    }
    const aviatorDef = db.gamesCatalog.find((g) => g.id === 'aviator');
    if (aviatorDef && (!aviatorDef.enabled || aviatorDef.locked)) {
      return res.status(403).json({ error: 'BACHAT Aviator is currently locked by Admin.' });
    }

    const bet = Number(req.body?.bet || 0);
    if (!Number.isFinite(bet) || bet < 10) {
      return res.status(400).json({ error: 'Minimum Aviator bet is KES 10.' });
    }
    if (bet > user.balance) {
      return res.status(400).json({ error: 'Insufficient Main Account balance for this bet.' });
    }

    user.balance -= bet;
    let crashPoint = 1.8;
    if (db.gameControls.aviator.mode === 'manual' && db.gameControls.aviator.queue.length > 0) {
      const queued = Number(db.gameControls.aviator.queue.shift());
      if (Number.isFinite(queued) && queued >= 1.01) crashPoint = Number(queued.toFixed(2));
    } else {
      const oddsPct = db.gameControls.aviator.nextWinChancePct ?? aviatorDef?.winChancePct ?? 55;
      const r = Math.random();
      const bias = Math.min(1.6, Math.max(0.25, oddsPct / 55));
      if (r < Math.max(0.03, 0.08 / bias)) crashPoint = 1.04 + Math.random() * 0.14;
      else if (r < Math.min(0.92, 0.55 / Math.sqrt(bias))) crashPoint = 1.2 + Math.random() * 1.1;
      else if (r < 0.85) crashPoint = 2.1 + Math.random() * (2.4 * bias);
      else crashPoint = 4.5 + Math.random() * (6.5 * bias);
      crashPoint = Number(crashPoint.toFixed(2));
    }

    const roundId = genId('av');
    aviatorRounds.set(roundId, {
      id: roundId,
      userId: user.id,
      bet,
      crashPoint,
      cashedOut: false,
      finished: false,
      createdAt: Date.now(),
    });

    incrementGamesPlayed(db, user);
    db.transactions.unshift({
      id: genId('tx'),
      userId: user.id,
      title: 'Aviator Bet',
      category: 'Aviator',
      amount: -bet,
      status: 'completed',
      reference: makeRef('AVB'),
      createdAt: new Date().toISOString(),
    });

    writeDb(db);
    res.json({ roundId, crashPoint, user: sanitizeUser(user, db) });
  });

  app.post('/api/games/aviator/cashout', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const roundId = String(req.body?.roundId || '');
    const multiplier = Number(req.body?.multiplier || 0);
    const round = aviatorRounds.get(roundId);
    if (!round || round.userId !== user.id) return res.status(404).json({ error: 'Aviator round not found.' });
    if (round.finished || round.cashedOut) return res.status(400).json({ error: 'Round already settled.' });
    if (!Number.isFinite(multiplier) || multiplier < 1.01 || multiplier > round.crashPoint) {
      return res.status(400).json({ error: 'Plane already crashed before cash out!' });
    }

    round.cashedOut = true;
    round.finished = true;

    const won = Number((round.bet * multiplier).toFixed(2));
    user.gameBalances.aviator += won;
    db.aviatorHistory = [round.crashPoint, ...db.aviatorHistory].slice(0, 15);
    recordGameStats(db, 'aviator', round.bet, won, user);
    writeDb(db);

    res.json({
      won,
      multiplier: Number(multiplier.toFixed(2)),
      crashPoint: round.crashPoint,
      aviatorHistory: db.aviatorHistory,
      user: sanitizeUser(user, db),
    });
  });

  app.post('/api/games/aviator/crash', (req, res) => {
    const db = readDb();
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const roundId = String(req.body?.roundId || '');
    const round = aviatorRounds.get(roundId);
    if (round && round.userId === user.id && !round.finished) {
      round.finished = true;
      db.aviatorHistory = [round.crashPoint, ...db.aviatorHistory].slice(0, 15);
      recordGameStats(db, 'aviator', round.bet, 0, user);
      writeDb(db);
    }
    res.json({ aviatorHistory: db.aviatorHistory, user: sanitizeUser(user, db) });
  });

  // --- 5 NEW INTERACTIVE GAMES (MINES, PLINKO, PENALTY, TOWER, HI-LO) ---

  app.post('/api/games/interactive/plinko', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (user.status !== 'active') {
      return res.status(403).json({ error: `Account ${user.status}: ${user.statusReason || 'Contact Admin.'}` });
    }
    if (!db.appSettings.features.gamesEnabled) {
      return res.status(403).json({ error: 'Games section is currently closed by Admin.' });
    }

    const gameDef = db.gamesCatalog.find((g) => g.id === 'plinko');
    if (gameDef && (!gameDef.enabled || gameDef.locked)) {
      return res.status(403).json({ error: 'Plinko Drop is currently locked by Admin.' });
    }

    const playMode = req.body?.mode === 'trial' ? 'trial' : 'bet';
    const maxFree = getEffectiveFreeTrials(db, 'plinko', gameDef?.freeTrialsPerDay ?? 1);
    const trial = getDailyTrialStatus(user, 'game', 'plinko', maxFree);

    let bet = 0;
    const minBet = Math.max(10, gameDef?.minBet || 10);
    const maxBet = Math.max(minBet, gameDef?.maxBet || 500);

    if (playMode === 'trial') {
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({
          error:
            maxFree <= 0
              ? 'Free trials for Plinko Drop are disabled (0) by Admin. Pay to Unlock or switch to Main Balance Bet.'
              : 'Daily free trial used. Wait until 12:00 AM, Pay to Unlock, or bet from Main Balance.',
        });
      }
      consumeDailyTrialOrUnlock(user, 'game', 'plinko', maxFree);
    } else {
      if (maxFree <= 0 && !trial.unlocked) {
        return res.status(403).json({
          error: 'Plinko Drop requires Unlock by Admin/Fee before playing.',
        });
      }
      bet = Number(req.body?.bet ?? 20);
      if (!Number.isFinite(bet) || bet < minBet || bet > maxBet) {
        return res.status(400).json({ error: `Bet must be between KES ${minBet} and KES ${maxBet}.` });
      }
      if (bet > user.balance) {
        return res.status(400).json({ error: 'Insufficient Main Account balance for this bet.' });
      }
      user.balance = Number((user.balance - bet).toFixed(2));
      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: 'Plinko Drop Bet',
        category: 'Plinko',
        amount: -bet,
        status: 'completed',
        reference: makeRef('PLK'),
        createdAt: new Date().toISOString(),
      });
    }

    const multipliers =
      Array.isArray(gameDef?.multipliers) && gameDef.multipliers.length === 9
        ? gameDef.multipliers.map(Number)
        : [5, 2.5, 1.5, 1.1, 0.5, 1.1, 1.5, 2.5, 5];

    const ctrl = db.gameControls.plinko;
    let slotIndex = 4;

    if (ctrl.mode === 'manual' && ctrl.queue.length > 0) {
      const targetVal = Number(ctrl.queue.shift());
      if (Number.isInteger(targetVal) && targetVal >= 0 && targetVal <= 8 && !multipliers.includes(targetVal)) {
        slotIndex = targetVal;
      } else {
        let bestIdx = 4;
        let bestDiff = Infinity;
        multipliers.forEach((m, idx) => {
          const d = Math.abs(m - targetVal);
          if (d < bestDiff) {
            bestDiff = d;
            bestIdx = idx;
          }
        });
        slotIndex = bestIdx;
      }
    } else {
      const odds = Math.min(100, Math.max(1, ctrl.nextWinChancePct ?? gameDef?.winChancePct ?? 55));
      const isWinningBias = Math.random() * 100 < odds;
      if (isWinningBias) {
        const winPool = [1, 2, 3, 5, 6, 7];
        if (Math.random() < 0.14 * (odds / 55)) {
          slotIndex = Math.random() < 0.5 ? 0 : 8;
        } else {
          const weighted = [1, 2, 2, 3, 3, 3, 5, 5, 5, 6, 6, 7];
          slotIndex = weighted[Math.floor(Math.random() * weighted.length)] ?? winPool[0];
        }
      } else {
        slotIndex = 4; // low-multiplier center bin
      }
    }

    // Build exact 8-row L/R path whose Right count === slotIndex
    const path: Array<'L' | 'R'> = [
      ...Array.from({ length: slotIndex }, () => 'R' as const),
      ...Array.from({ length: 8 - slotIndex }, () => 'L' as const),
    ];
    for (let i = path.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [path[i], path[j]] = [path[j], path[i]];
    }

    const mult = multipliers[slotIndex] ?? 1;
    let won = 0;
    if (playMode === 'trial') {
      const baseReward = gameDef?.reward || 40;
      const rawWon = Number((baseReward * mult).toFixed(2));
      const cappedByGame = Math.min(gameDef?.dailyMaxWin || 800, rawWon);
      won = applyDailyEarningCap(db, user, applyHappyHourMultiplier(db, cappedByGame));
    } else {
      won = Number((bet * mult).toFixed(2));
    }

    if (won > 0) {
      user.gameBalances.plinko = Number(((user.gameBalances.plinko || 0) + won).toFixed(2));
    }
    incrementGamesPlayed(db, user);
    recordGameStats(db, 'plinko', bet, won, user);
    writeDb(db);

    res.json({
      slotIndex,
      multiplier: mult,
      multipliers,
      path,
      won,
      user: sanitizeUser(user, db),
    });
  });

  app.post('/api/games/interactive/start', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (user.status !== 'active') {
      return res.status(403).json({ error: `Account ${user.status}: ${user.statusReason || 'Contact Admin.'}` });
    }
    if (!db.appSettings.features.gamesEnabled) {
      return res.status(403).json({ error: 'Games section is currently closed by Admin.' });
    }

    const gameId = String(req.body?.gameId || '') as InteractiveRound['gameId'];
    if (!['mines', 'penalty', 'tower', 'hilo'].includes(gameId)) {
      return res.status(400).json({ error: 'Invalid interactive game.' });
    }

    const gameDef = db.gamesCatalog.find((g) => g.id === gameId);
    if (gameDef && (!gameDef.enabled || gameDef.locked)) {
      return res.status(403).json({ error: `${gameDef.title} is currently locked by Admin.` });
    }

    const playMode = req.body?.mode === 'trial' ? 'trial' : 'bet';
    const maxFree = getEffectiveFreeTrials(db, gameId, gameDef?.freeTrialsPerDay ?? 1);
    const trial = getDailyTrialStatus(user, 'game', gameId, maxFree);

    let bet = 0;
    let baseStake = gameDef?.reward || 50;
    const minBet = Math.max(10, gameDef?.minBet || 10);
    const maxBet = Math.max(minBet, gameDef?.maxBet || 500);

    if (playMode === 'trial') {
      if (!trial.hasFreeTrial && !trial.unlocked) {
        return res.status(429).json({
          error:
            maxFree <= 0
              ? `Free trials for ${gameDef?.title || gameId} are disabled (0) by Admin. Pay to Unlock.`
              : 'Daily free trial used. Wait until 12:00 AM, Pay to Unlock, or switch to Main Balance Bet.',
        });
      }
      consumeDailyTrialOrUnlock(user, 'game', gameId, maxFree);
    } else {
      if (maxFree <= 0 && !trial.unlocked) {
        return res.status(403).json({
          error: `${gameDef?.title || gameId} requires Unlock before playing.`,
        });
      }
      bet = Number(req.body?.bet ?? 20);
      if (!Number.isFinite(bet) || bet < minBet || bet > maxBet) {
        return res.status(400).json({ error: `Bet must be between KES ${minBet} and KES ${maxBet}.` });
      }
      if (bet > user.balance) {
        return res.status(400).json({ error: 'Insufficient Main Account balance for this bet.' });
      }
      user.balance = Number((user.balance - bet).toFixed(2));
      baseStake = bet;
      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: `${gameDef?.title || gameId.toUpperCase()} Bet`,
        category: 'Interactive Game',
        amount: -bet,
        status: 'completed',
        reference: makeRef('INT'),
        createdAt: new Date().toISOString(),
      });
    }

    const roundId = genId('ir');
    const round: InteractiveRound = {
      id: roundId,
      userId: user.id,
      gameId,
      mode: playMode,
      bet,
      baseStake,
      multiplier: 1.0,
      finished: false,
      cashedOut: false,
      createdAt: Date.now(),
    };

    if (gameId === 'mines') {
      const requestedBombs = Number(req.body?.bombs ?? 3);
      const bombsCount = [3, 5, 7].includes(requestedBombs) ? requestedBombs : 3;
      round.bombsCount = bombsCount;
      round.revealedTiles = [];
      round.bombTiles = [];
    } else if (gameId === 'penalty') {
      round.step = 0;
      round.maxSteps = 5;
    } else if (gameId === 'tower') {
      round.floor = 0;
      round.maxFloors = 6;
    } else if (gameId === 'hilo') {
      const startCard = Math.floor(Math.random() * 11) + 2; // 2..12
      round.currentCard = startCard;
      round.cardHistory = [startCard];
      round.streak = 0;
    }

    interactiveRounds.set(roundId, round);
    incrementGamesPlayed(db, user);
    writeDb(db);

    res.json({
      roundId,
      gameId,
      mode: playMode,
      multiplier: round.multiplier,
      currentCard: round.currentCard,
      bombsCount: round.bombsCount,
      user: sanitizeUser(user, db),
    });
  });

  app.post('/api/games/interactive/step', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const roundId = String(req.body?.roundId || '');
    const round = interactiveRounds.get(roundId);
    if (!round || round.userId !== user.id) {
      return res.status(404).json({ error: 'Game round not found or expired.' });
    }
    if (round.finished || round.cashedOut) {
      return res.status(400).json({ error: 'Round is already finished.' });
    }

    const gameDef = db.gamesCatalog.find((g) => g.id === round.gameId);
    const settleWinAmount = (mult: number): number => {
      if (round.mode === 'trial') {
        const rawWon = Number((round.baseStake * mult).toFixed(2));
        const capped = Math.min(gameDef?.dailyMaxWin || 1000, rawWon);
        return applyDailyEarningCap(db, user, applyHappyHourMultiplier(db, capped));
      }
      return Number((round.bet * mult).toFixed(2));
    };

    if (round.gameId === 'mines') {
      const tile = Number(req.body?.choice);
      const revealed = round.revealedTiles || [];
      const bombs = round.bombsCount || 3;
      if (!Number.isInteger(tile) || tile < 0 || tile >= 25 || revealed.includes(tile)) {
        return res.status(400).json({ error: 'Select an unrevealed tile (0–24).' });
      }

      const ctrl = db.gameControls.mines;
      const baseSafeProb = (25 - revealed.length - bombs) / Math.max(1, 25 - revealed.length);
      const oddsBias = Math.min(98, Math.max(5, ctrl.nextWinChancePct ?? gameDef?.winChancePct ?? 60)) / 60;
      const safeProb = Math.min(0.96, Math.max(0.08, baseSafeProb * oddsBias));

      let isBomb = Math.random() >= safeProb;
      if (ctrl.mode === 'manual' && ctrl.queue.length > 0) {
        const q = String(ctrl.queue.shift()).toUpperCase();
        if (q === 'BOMB' || q === 'LOSE' || q === '0') isBomb = true;
        else if (q === 'SAFE' || q === 'WIN' || q === '1') isBomb = false;
      }

      if (isBomb) {
        round.finished = true;
        const pool = Array.from({ length: 25 }, (_, idx) => idx).filter(
          (idx) => idx !== tile && !revealed.includes(idx)
        );
        for (let i = pool.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [pool[i], pool[j]] = [pool[j], pool[i]];
        }
        round.bombTiles = [tile, ...pool.slice(0, Math.max(0, bombs - 1))];
        recordGameStats(db, 'mines', round.bet, 0, user);
        writeDb(db);
        return res.json({
          roundId,
          outcome: 'BOMB',
          tile,
          bombTiles: round.bombTiles,
          revealedTiles: revealed,
          multiplier: 0,
          won: 0,
          user: sanitizeUser(user, db),
        });
      }

      revealed.push(tile);
      round.revealedTiles = revealed;
      const stepFactor = (25 - (revealed.length - 1)) / Math.max(1, 25 - (revealed.length - 1) - bombs);
      round.multiplier = Number(Math.min(50, round.multiplier * stepFactor * 0.97).toFixed(2));
      if (round.multiplier <= 1) round.multiplier = Number((1 + revealed.length * 0.15).toFixed(2));

      const maxSafe = 25 - bombs;
      let won = 0;
      let autoCashedOut = false;
      if (revealed.length >= maxSafe) {
        round.finished = true;
        round.cashedOut = true;
        autoCashedOut = true;
        won = settleWinAmount(round.multiplier);
        if (won > 0) {
          user.gameBalances.mines = Number(((user.gameBalances.mines || 0) + won).toFixed(2));
        }
        recordGameStats(db, 'mines', round.bet, won, user);
      }
      writeDb(db);
      return res.json({
        roundId,
        outcome: 'SAFE',
        tile,
        revealedTiles: revealed,
        multiplier: round.multiplier,
        autoCashedOut,
        won,
        user: sanitizeUser(user, db),
      });
    }

    if (round.gameId === 'penalty') {
      const kickDir = String(req.body?.choice || '').toUpperCase() as 'LEFT' | 'CENTER' | 'RIGHT';
      if (!['LEFT', 'CENTER', 'RIGHT'].includes(kickDir)) {
        return res.status(400).json({ error: 'Choose LEFT, CENTER, or RIGHT to shoot!' });
      }
      const mults =
        Array.isArray(gameDef?.multipliers) && gameDef.multipliers.length >= 5
          ? gameDef.multipliers.map(Number)
          : [1.8, 3.2, 5.5, 9.0, 15.0];
      const stepIdx = round.step || 0;
      const ctrl = db.gameControls.penalty;
      const odds = Math.min(98, Math.max(5, ctrl.nextWinChancePct ?? gameDef?.winChancePct ?? 60));

      let isGoal = Math.random() * 100 < odds;
      if (ctrl.mode === 'manual' && ctrl.queue.length > 0) {
        const q = ctrl.queue.shift();
        if (q === 'GOAL') isGoal = true;
        else if (q === 'SAVE') isGoal = false;
      }

      const dirs: Array<'LEFT' | 'CENTER' | 'RIGHT'> = ['LEFT', 'CENTER', 'RIGHT'];
      const keeperDir = isGoal
        ? dirs.filter((d) => d !== kickDir)[Math.floor(Math.random() * 2)]
        : kickDir;
      round.lastKeeperDir = keeperDir;

      if (!isGoal) {
        round.finished = true;
        recordGameStats(db, 'penalty', round.bet, 0, user);
        writeDb(db);
        return res.json({
          roundId,
          outcome: 'SAVE',
          kickDir,
          keeperDir,
          step: stepIdx,
          multiplier: 0,
          won: 0,
          user: sanitizeUser(user, db),
        });
      }

      round.step = stepIdx + 1;
      round.multiplier = Number((mults[stepIdx] || 1.8 * (stepIdx + 1)).toFixed(2));

      let won = 0;
      let autoCashedOut = false;
      if (round.step >= (round.maxSteps || 5)) {
        round.finished = true;
        round.cashedOut = true;
        autoCashedOut = true;
        won = settleWinAmount(round.multiplier);
        if (won > 0) {
          user.gameBalances.penalty = Number(((user.gameBalances.penalty || 0) + won).toFixed(2));
        }
        recordGameStats(db, 'penalty', round.bet, won, user);
      }
      writeDb(db);
      return res.json({
        roundId,
        outcome: 'GOAL',
        kickDir,
        keeperDir,
        step: round.step,
        multiplier: round.multiplier,
        autoCashedOut,
        won,
        user: sanitizeUser(user, db),
      });
    }

    if (round.gameId === 'tower') {
      const col = Number(req.body?.choice);
      if (![0, 1, 2].includes(col)) {
        return res.status(400).json({ error: 'Select one of the 3 boxes on the current floor.' });
      }
      const mults =
        Array.isArray(gameDef?.multipliers) && gameDef.multipliers.length >= 6
          ? gameDef.multipliers.map(Number)
          : [1.4, 2.0, 2.9, 4.2, 6.5, 10.0];
      const floorIdx = round.floor || 0;
      const ctrl = db.gameControls.tower;
      const odds = Math.min(98, Math.max(5, ctrl.nextWinChancePct ?? gameDef?.winChancePct ?? 62));

      let isSafe = Math.random() * 100 < odds;
      if (ctrl.mode === 'manual' && ctrl.queue.length > 0) {
        const q = ctrl.queue.shift();
        if (q === 'SAFE') isSafe = true;
        else if (q === 'TRAP') isSafe = false;
      }

      const trapCol = isSafe ? [0, 1, 2].filter((c) => c !== col)[Math.floor(Math.random() * 2)] : col;
      round.lastTrapCol = trapCol;

      if (!isSafe) {
        round.finished = true;
        recordGameStats(db, 'tower', round.bet, 0, user);
        writeDb(db);
        return res.json({
          roundId,
          outcome: 'TRAP',
          floor: floorIdx,
          pickedCol: col,
          trapCol,
          multiplier: 0,
          won: 0,
          user: sanitizeUser(user, db),
        });
      }

      round.floor = floorIdx + 1;
      round.multiplier = Number((mults[floorIdx] || 1.4 * (floorIdx + 1)).toFixed(2));

      let won = 0;
      let autoCashedOut = false;
      if (round.floor >= (round.maxFloors || 6)) {
        round.finished = true;
        round.cashedOut = true;
        autoCashedOut = true;
        won = settleWinAmount(round.multiplier);
        if (won > 0) {
          user.gameBalances.tower = Number(((user.gameBalances.tower || 0) + won).toFixed(2));
        }
        recordGameStats(db, 'tower', round.bet, won, user);
      }
      writeDb(db);
      return res.json({
        roundId,
        outcome: 'SAFE',
        floor: round.floor,
        pickedCol: col,
        trapCol,
        multiplier: round.multiplier,
        autoCashedOut,
        won,
        user: sanitizeUser(user, db),
      });
    }

    if (round.gameId === 'hilo') {
      const guess = String(req.body?.choice || '').toUpperCase();
      if (guess !== 'HIGHER' && guess !== 'LOWER') {
        return res.status(400).json({ error: 'Choose HIGHER or LOWER!' });
      }
      const prevCard = round.currentCard || 7;
      const ctrl = db.gameControls.hilo;
      const odds = Math.min(98, Math.max(5, ctrl.nextWinChancePct ?? gameDef?.winChancePct ?? 60));

      let nextCard = prevCard;
      const highPool = Array.from({ length: 14 }, (_, i) => i + 2).filter((c) => c >= prevCard && c <= 14);
      const lowPool = Array.from({ length: 14 }, (_, i) => i + 2).filter((c) => c <= prevCard && c >= 2);
      const winPool = guess === 'HIGHER' ? (highPool.length ? highPool : [14]) : lowPool.length ? lowPool : [2];
      const losePool =
        guess === 'HIGHER'
          ? Array.from({ length: 14 }, (_, i) => i + 2).filter((c) => c < prevCard)
          : Array.from({ length: 14 }, (_, i) => i + 2).filter((c) => c > prevCard && c <= 14);

      if (ctrl.mode === 'manual' && ctrl.queue.length > 0) {
        const q = ctrl.queue.shift();
        if (typeof q === 'number' && q >= 2 && q <= 14) {
          nextCard = q;
        } else if (q === 'WIN') {
          nextCard = winPool[Math.floor(Math.random() * winPool.length)] ?? prevCard;
        } else if (q === 'LOSS') {
          nextCard = losePool.length ? losePool[Math.floor(Math.random() * losePool.length)] : prevCard === 2 ? 14 : 2;
        }
      } else {
        const shouldWin = Math.random() * 100 < odds;
        if (shouldWin) {
          nextCard = winPool[Math.floor(Math.random() * winPool.length)] ?? prevCard;
        } else {
          nextCard = losePool.length
            ? losePool[Math.floor(Math.random() * losePool.length)]
            : guess === 'HIGHER'
              ? 2
              : 14;
        }
      }

      const isWin = guess === 'HIGHER' ? nextCard >= prevCard : nextCard <= prevCard;
      round.currentCard = nextCard;
      round.cardHistory = [...(round.cardHistory || []), nextCard];

      if (!isWin) {
        round.finished = true;
        recordGameStats(db, 'hilo', round.bet, 0, user);
        writeDb(db);
        return res.json({
          roundId,
          outcome: 'LOSS',
          prevCard,
          nextCard,
          cardHistory: round.cardHistory,
          multiplier: 0,
          won: 0,
          user: sanitizeUser(user, db),
        });
      }

      round.streak = (round.streak || 0) + 1;
      const stepMult =
        guess === 'HIGHER'
          ? Math.max(1.22, Number((14 / Math.max(2, 15 - prevCard)).toFixed(2)))
          : Math.max(1.22, Number((14 / Math.max(2, prevCard)).toFixed(2)));
      round.multiplier = Number(Math.min(50, round.multiplier * Math.min(2.2, stepMult)).toFixed(2));
      writeDb(db);

      return res.json({
        roundId,
        outcome: 'WIN',
        prevCard,
        nextCard,
        cardHistory: round.cardHistory,
        streak: round.streak,
        multiplier: round.multiplier,
        won: 0,
        user: sanitizeUser(user, db),
      });
    }

    return res.status(400).json({ error: 'Unsupported interactive game.' });
  });

  app.post('/api/games/interactive/cashout', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const roundId = String(req.body?.roundId || '');
    const round = interactiveRounds.get(roundId);
    if (!round || round.userId !== user.id) {
      return res.status(404).json({ error: 'Game round not found.' });
    }
    if (round.finished || round.cashedOut) {
      return res.status(400).json({ error: 'Round already settled.' });
    }
    if (round.multiplier <= 1.0) {
      return res.status(400).json({ error: 'Complete at least 1 move before cashing out!' });
    }

    round.finished = true;
    round.cashedOut = true;

    const gameDef = db.gamesCatalog.find((g) => g.id === round.gameId);
    let won = 0;
    if (round.mode === 'trial') {
      const rawWon = Number((round.baseStake * round.multiplier).toFixed(2));
      const capped = Math.min(gameDef?.dailyMaxWin || 1000, rawWon);
      won = applyDailyEarningCap(db, user, applyHappyHourMultiplier(db, capped));
    } else {
      won = Number((round.bet * round.multiplier).toFixed(2));
    }

    if (won > 0) {
      user.gameBalances[round.gameId] = Number(((user.gameBalances[round.gameId] || 0) + won).toFixed(2));
    }
    recordGameStats(db, round.gameId, round.bet, won, user);
    writeDb(db);

    res.json({
      won,
      multiplier: round.multiplier,
      gameId: round.gameId,
      user: sanitizeUser(user, db),
    });
  });

  app.post('/api/games/withdraw-to-main', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (user.status !== 'active') {
      return res.status(403).json({ error: `Account ${user.status}: ${user.statusReason || 'Contact Admin.'}` });
    }

    const gameId = String(req.body?.gameId || '') as WalletGameId;
    const validWallets: WalletGameId[] = [
      'spin',
      'scratch',
      'quiz',
      'math',
      'watch',
      'minigame',
      'aviator',
      'memory',
      'lucky_numbers',
      'daily_trivia',
      'dice_solo',
      'coin_solo',
      'word_puzzle',
      'tap_coin',
      'mines',
      'plinko',
      'penalty',
      'tower',
      'hilo',
    ];
    if (!validWallets.includes(gameId)) {
      return res.status(400).json({ error: 'Invalid game wallet.' });
    }

    const amount = user.gameBalances[gameId] || 0;
    if (amount <= 0) {
      return res.status(400).json({ error: 'No earnings available to withdraw in this game.' });
    }

    user.gameBalances[gameId] = 0;
    user.balance += amount;
    evaluateBalanceMilestones(db, user);

    const payoutTx: TransactionItem = {
      id: genId('tx'),
      userId: user.id,
      title: `${gameId.replace('_', ' ').toUpperCase()} Earnings → Main Account`,
      category: 'Game Payout',
      amount,
      status: 'completed',
      reference: makeRef('WIN'),
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(payoutTx);

    writeDb(db);
    res.json({ transferred: amount, transaction: payoutTx, user: sanitizeUser(user, db) });
  });

  // --- GAME UNLOCK REQUEST (MAIN BALANCE / MANUAL TILL / PAYBILL / BANK / CASH) ---

  app.post('/api/unlock/request', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const gameId = String(req.body?.gameId || '') as CooldownGameId;
    const mpesaCode = String(req.body?.mpesaCode || '').trim().toUpperCase();
    const payFromBalance = Boolean(req.body?.payFromBalance);
    const methodId = (String(req.body?.methodId || (payFromBalance ? 'main_balance' : 'mpesa_till')) as PaymentMethodId);

    const validIds: CooldownGameId[] = [
      'spin', 'scratch', 'math', 'checkin', 'dice', 'evenodd', 'trivia', 'memory',
      'lucky_numbers', 'daily_trivia', 'dice_solo', 'coin_solo', 'word_puzzle', 'tap_coin',
      'mines', 'plinko', 'penalty', 'tower', 'hilo',
    ];
    if (!validIds.includes(gameId)) {
      return res.status(400).json({ error: 'Invalid game unlock target.' });
    }

    const gameDef = db.gamesCatalog.find((g) => g.id === gameId);
    const fee =
      gameId === 'checkin'
        ? db.config.checkinUnlockFee && db.config.checkinUnlockFee > 0
          ? db.config.checkinUnlockFee
          : db.config.unlockFee
        : gameDef?.unlockPrice && gameDef.unlockPrice > 0
          ? gameDef.unlockPrice
          : db.config.unlockFee;
    const method = findMethod(db, methodId);

    const existingPending = db.requests.find(
      (r) => r.userId === user.id && r.type === 'unlock' && r.status === 'pending' && r.meta.gameId === gameId
    );
    if (existingPending) {
      return res.status(409).json({ error: 'Waiting for Admin Approval.' });
    }

    if (payFromBalance || methodId === 'main_balance') {
      if (user.balance < fee) {
        return res.status(400).json({ error: `Insufficient Main Account balance (KES ${fee} required).` });
      }
      user.balance -= fee;
    } else {
      if (!mpesaCode || mpesaCode.length < 4) {
        return res.status(400).json({ error: 'Enter your M-Pesa / payment confirmation code.' });
      }
      if (db.blockedMpesaCodes.includes(mpesaCode)) {
        return res.status(400).json({ error: 'Invalid or blocked payment code.' });
      }
      const duplicate = findDuplicateMpesaCode(db, mpesaCode);
      if (duplicate) {
        const { ip, device } = getClientMeta(req);
        logSecurityAlert(db, 'fake_mpesa', `Duplicate M-Pesa code ${mpesaCode} on Game Unlock (${gameId}) by @${user.username}`, ip, device);
        writeDb(db);
        return res.status(409).json({ error: `Duplicate M-Pesa code "${mpesaCode}" has already been used.` });
      }
    }

    const isAuto = method?.approvalRule === 'auto';
    const requestId = genId('req');
    const createdReq: ApprovalRequest = {
      id: requestId,
      type: 'unlock',
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      amount: fee,
      status: isAuto ? 'approved' : 'pending',
      meta: {
        gameId,
        mpesaCode: payFromBalance || methodId === 'main_balance' ? 'MAIN_BAL' : mpesaCode,
        paymentMethodId: method?.id || methodId,
        paymentMethodName: method?.name || 'Payment',
      },
      createdAt: new Date().toISOString(),
      resolvedAt: isAuto ? new Date().toISOString() : undefined,
    };
    db.requests.unshift(createdReq);

    if (isAuto) {
      user.unlockedByAdmin[gameId] = true;
      user.cooldownUntil[gameId] = 0;
    }

    const createdTx: TransactionItem = {
      id: genId('tx'),
      userId: user.id,
      title: `Unlock Request (${gameId.replace('_', ' ').toUpperCase()})`,
      category: 'Unlock',
      amount: -fee,
      status: isAuto ? 'approved' : 'pending',
      reference: requestId,
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(createdTx);

    writeDb(db);
    res.json({
      ok: true,
      status: isAuto ? 'approved' : 'pending',
      request: createdReq,
      transaction: createdTx,
      user: sanitizeUser(user, db),
    });
  });

  app.post('/api/unlock/stk-complete', async (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const gameId = String(req.body?.gameId || '') as CooldownGameId;
    const mpesaPhone = String(req.body?.mpesaPhone || user.phone).trim();
    const checkoutId = String(req.body?.checkoutRequestId || '').trim() || makeRef('ULK');
    const gameDef = db.gamesCatalog.find((g) => g.id === gameId);
    const fee =
      gameId === 'checkin'
        ? db.config.checkinUnlockFee && db.config.checkinUnlockFee > 0
          ? db.config.checkinUnlockFee
          : db.config.unlockFee
        : gameDef?.unlockPrice && gameDef.unlockPrice > 0
          ? gameDef.unlockPrice
          : db.config.unlockFee;

    const record: PaymentRecord = {
      id: genId('pay'),
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      purpose: 'game_unlock',
      targetId: gameId,
      methodId: 'mpesa_stk',
      phone: mpesaPhone,
      amount: fee,
      fee: 0,
      checkoutRequestId: checkoutId,
      status: 'pending_pin',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.paymentRecords.unshift(record);
    const settled = await settleStkRecord(db, record, checkoutId);
    writeDb(db);
    res.json({
      ok: true,
      status: record.status,
      request: settled.request,
      transaction: settled.transaction,
      user: sanitizeUser(user, db),
    });
  });

  // --- USER CHAT TO AI ASSISTANT & ADMIN ---

  app.post('/api/chat/stream', async (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (user.chatBlocked) {
      return res.status(403).json({ error: 'You have been restricted from Support Chat by Admin.' });
    }

    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Message cannot be empty.' });

    const requestedMode = req.body?.mode === 'admin' ? 'admin' : 'ai';
    const msg: ChatMessage = {
      id: genId('msg'),
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      sender: 'user',
      text,
      createdAt: new Date().toISOString(),
    };

    db.chatMessages.push(msg);
    user.lastSeenAt = Date.now();

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (event: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    writeEvent('user', {
      message: msg,
      chatMessages: db.chatMessages.filter((m) => m.userId === user.id),
    });

    const globalAiOn = db.appSettings.aiChatEnabled !== false;
    const shouldAskAi = requestedMode === 'ai' && globalAiOn && !user.aiMutedByAdmin;

    let aiMessage: ChatMessage | undefined;
    let aiError: string | undefined;

    if (shouldAskAi) {
      try {
        const replyText = await streamBachatAiReply(db, user, text, (deltaText) => {
          writeEvent('delta', { text: deltaText });
        });
        const latestDb = readDb();
        latestDb.chatMessages.push(msg);
        const latestUser = latestDb.users.find((u) => u.id === user.id);
        if (latestUser) latestUser.lastSeenAt = Date.now();
        aiMessage = {
          id: genId('msg'),
          userId: user.id,
          username: user.username,
          fullName: user.fullName,
          sender: 'ai',
          senderLabel: 'BACHAT AI',
          text: replyText,
          createdAt: new Date().toISOString(),
        };
        latestDb.chatMessages.push(aiMessage);
        writeDb(latestDb);
        writeEvent('done', {
          message: msg,
          aiMessage,
          chatMessages: latestDb.chatMessages.filter((m) => m.userId === user.id),
        });
        res.end();
        return;
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err || '');
        let cleanErr = rawErr;
        try {
          const parsed = JSON.parse(rawErr) as { error?: { message?: string } };
          if (parsed?.error?.message) cleanErr = parsed.error.message;
        } catch {
          // keep raw message
        }
        aiError = cleanErr || 'BACHAT AI could not reply right now. Admin can still respond manually here.';
      }
    }

    writeDb(db);
    writeEvent('done', {
      message: msg,
      aiMessage,
      aiError,
      chatMessages: db.chatMessages.filter((m) => m.userId === user.id),
    });
    res.end();
  });

  app.post('/api/chat/send', async (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (user.chatBlocked) {
      return res.status(403).json({ error: 'You have been restricted from Support Chat by Admin.' });
    }

    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Message cannot be empty.' });

    const requestedMode = req.body?.mode === 'admin' ? 'admin' : 'ai';

    const msg: ChatMessage = {
      id: genId('msg'),
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      sender: 'user',
      text,
      createdAt: new Date().toISOString(),
    };

    db.chatMessages.push(msg);
    user.lastSeenAt = Date.now();
    writeDb(db);

    const globalAiOn = db.appSettings.aiChatEnabled !== false;
    const shouldAskAi = requestedMode === 'ai' && globalAiOn && !user.aiMutedByAdmin;

    let aiMessage: ChatMessage | undefined;
    let aiError: string | undefined;

    if (shouldAskAi) {
      try {
        const replyText = await generateBachatAiReply(db, user, text);
        const latestDb = readDb();
        aiMessage = {
          id: genId('msg'),
          userId: user.id,
          username: user.username,
          fullName: user.fullName,
          sender: 'ai',
          senderLabel: 'BACHAT AI',
          text: replyText,
          createdAt: new Date().toISOString(),
        };
        latestDb.chatMessages.push(aiMessage);
        writeDb(latestDb);
        return res.json({
          message: msg,
          aiMessage,
          aiError,
          chatMessages: latestDb.chatMessages.filter((m) => m.userId === user.id),
        });
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err || '');
        let cleanErr = rawErr;
        try {
          const parsed = JSON.parse(rawErr) as { error?: { message?: string } };
          if (parsed?.error?.message) cleanErr = parsed.error.message;
        } catch {
          // keep raw message
        }
        aiError = cleanErr || 'BACHAT AI could not reply right now. Admin can still respond manually here.';
      }
    }

    res.json({
      message: msg,
      aiMessage,
      aiError,
      chatMessages: db.chatMessages.filter((m) => m.userId === user.id),
    });
  });

  // --- LEVELS & JOBS (CHANGES 16 & 22) ---

  app.post('/api/levels/request', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const targetLevel = Number(req.body?.targetLevel);
    const mpesaCode = String(req.body?.mpesaCode || '').trim().toUpperCase();
    const payFromBalance = Boolean(req.body?.payFromBalance);
    const methodId = (String(req.body?.methodId || (payFromBalance ? 'main_balance' : 'mpesa_till')) as PaymentMethodId);

    if (![2, 3, 4].includes(targetLevel)) {
      return res.status(400).json({ error: 'Choose Level 2, 3, or 4.' });
    }
    if (user.level >= targetLevel) {
      return res.status(400).json({ error: `You are already at Level ${user.level}.` });
    }

    const levelDef = db.levelsCatalog.find((l) => l.level === targetLevel);
    const price = levelDef?.price ?? db.config.levelPrices[targetLevel as 2 | 3 | 4];

    const existingPending = db.requests.find(
      (r) => r.userId === user.id && r.type === 'level' && r.status === 'pending' && r.meta.targetLevel === targetLevel
    );
    if (existingPending) {
      return res.status(409).json({ error: `Level ${targetLevel} upgrade is already waiting for Admin approval.` });
    }

    if (payFromBalance || methodId === 'main_balance') {
      if (user.balance < price) {
        return res.status(400).json({ error: `Insufficient Main Account balance (KES ${price} needed).` });
      }
      user.balance -= price;
    } else if (!mpesaCode || mpesaCode.length < 4) {
      return res.status(400).json({ error: 'Enter M-Pesa confirmation code or pay from Main Balance.' });
    } else if (db.blockedMpesaCodes.includes(mpesaCode)) {
      return res.status(400).json({ error: 'Invalid or blocked M-Pesa confirmation code.' });
    } else if (findDuplicateMpesaCode(db, mpesaCode)) {
      const { ip, device } = getClientMeta(req);
      logSecurityAlert(db, 'fake_mpesa', `Duplicate M-Pesa code ${mpesaCode} on Level ${targetLevel} upgrade by @${user.username}`, ip, device);
      writeDb(db);
      return res.status(409).json({ error: `Duplicate M-Pesa code "${mpesaCode}" has already been used.` });
    }

    const method = findMethod(db, methodId);
    const requestId = genId('req');
    const createdReq: ApprovalRequest = {
      id: requestId,
      type: 'level',
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      amount: price,
      status: 'pending',
      meta: {
        targetLevel,
        mpesaCode: payFromBalance || methodId === 'main_balance' ? 'MAIN_BAL' : mpesaCode,
        paymentMethodId: method?.id || methodId,
        paymentMethodName: method?.name || 'M-Pesa Till',
      },
      createdAt: new Date().toISOString(),
    };
    db.requests.unshift(createdReq);

    const createdTx: TransactionItem = {
      id: genId('tx'),
      userId: user.id,
      title: `Level ${targetLevel} Upgrade Payment`,
      category: 'Level Upgrade',
      amount: -price,
      status: 'pending',
      reference: requestId,
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(createdTx);

    writeDb(db);
    res.json({
      ok: true,
      request: createdReq,
      transaction: createdTx,
      user: sanitizeUser(user, db),
    });
  });

  app.post('/api/jobs/unlock', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;

    const jobId = String(req.body?.jobId || '');
    const mpesaCode = String(req.body?.mpesaCode || '').trim().toUpperCase();
    const payFromBalance = Boolean(req.body?.payFromBalance);
    const methodId = (String(req.body?.methodId || (payFromBalance ? 'main_balance' : 'mpesa_till')) as PaymentMethodId);

    const job = db.jobsCatalog.find((j) => j.id === jobId && j.enabled);
    if (!job) return res.status(404).json({ error: 'Job not found.' });

    const fee = job.unlockPrice || db.config.unlockFee;
    const existingPending = db.requests.find(
      (r) => r.userId === user.id && r.type === 'job_unlock' && r.status === 'pending' && r.meta.jobId === jobId
    );
    if (existingPending) {
      return res.status(409).json({ error: 'Waiting for Admin Approval.' });
    }

    if (payFromBalance || methodId === 'main_balance') {
      if (user.balance < fee) {
        return res.status(400).json({ error: `Insufficient Main Account balance (KES ${fee} required).` });
      }
      user.balance -= fee;
    } else if (!mpesaCode || mpesaCode.length < 4) {
      return res.status(400).json({ error: 'Enter M-Pesa confirmation code.' });
    } else if (db.blockedMpesaCodes.includes(mpesaCode)) {
      return res.status(400).json({ error: 'Invalid or blocked M-Pesa confirmation code.' });
    } else if (findDuplicateMpesaCode(db, mpesaCode)) {
      const { ip, device } = getClientMeta(req);
      logSecurityAlert(db, 'fake_mpesa', `Duplicate M-Pesa code ${mpesaCode} on Job Unlock (${job.title}) by @${user.username}`, ip, device);
      writeDb(db);
      return res.status(409).json({ error: `Duplicate M-Pesa code "${mpesaCode}" has already been used.` });
    }

    const method = findMethod(db, methodId);
    const isAuto = method?.approvalRule === 'auto';
    const requestId = genId('req');
    const createdReq: ApprovalRequest = {
      id: requestId,
      type: 'job_unlock',
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      amount: fee,
      status: isAuto ? 'approved' : 'pending',
      meta: {
        jobId: job.id,
        jobTitle: job.title,
        mpesaCode: payFromBalance || methodId === 'main_balance' ? 'MAIN_BAL' : mpesaCode,
        paymentMethodId: method?.id || methodId,
        paymentMethodName: method?.name || 'M-Pesa Till',
      },
      createdAt: new Date().toISOString(),
      resolvedAt: isAuto ? new Date().toISOString() : undefined,
    };
    db.requests.unshift(createdReq);

    if (isAuto) {
      user.unlockedJobs[job.id] = true;
    }

    const createdTx: TransactionItem = {
      id: genId('tx'),
      userId: user.id,
      title: `Job Unlock (${job.title})`,
      category: 'Job Unlock',
      amount: -fee,
      status: isAuto ? 'approved' : 'pending',
      reference: requestId,
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(createdTx);

    writeDb(db);
    res.json({
      ok: true,
      status: isAuto ? 'approved' : 'pending',
      request: createdReq,
      transaction: createdTx,
      user: sanitizeUser(user),
    });
  });

  app.post('/api/jobs/complete', (req, res) => {
    const db = readDb();
    if (rejectIfUserAppPaused(db, res)) return;
    const user = getUserFromReq(req, db);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (requireCompletedProfile(user, res)) return;
    if (!db.appSettings.features.jobsEnabled) {
      return res.status(403).json({ error: 'Jobs section is temporarily disabled.' });
    }

    const jobType = String(req.body?.jobType || '');
    const job = db.jobsCatalog.find((j) => j.id === jobType && j.enabled);
    if (!job) {
      return res.status(400).json({ error: 'Unknown job type.' });
    }

    const trial = getDailyTrialStatus(user, 'job', job.id, job.freeTrialsPerDay ?? 1);
    if (!trial.hasFreeTrial && !trial.unlocked) {
      return res.status(429).json({
        error: 'Daily free trial used. Next free trial tomorrow at 12:00 AM or Pay to Unlock.',
      });
    }

    const configReward =
      job.id === 'dataEntry'
        ? db.config.jobRewards.dataEntry
        : job.id === 'watchAds'
          ? db.config.jobRewards.watchAds
          : job.id === 'survey'
            ? db.config.jobRewards.survey
            : job.reward;
    const rawReward = applyHappyHourMultiplier(db, job.reward || configReward);
    const credited = applyDailyEarningCap(db, user, rawReward);
    if (credited <= 0) {
      return res.status(429).json({
        error: `Daily earning limit (KES ${db.config.dailyEarningCap}) reached for today. Upgrade your Level or return tomorrow!`,
      });
    }

    user.balance += credited;
    user.completedJobs[job.id] = (user.completedJobs[job.id] || 0) + 1;
    consumeDailyTrialOrUnlock(user, 'job', job.id, job.freeTrialsPerDay ?? 1);
    evaluateBalanceMilestones(db, user);

    db.transactions.unshift({
      id: genId('tx'),
      userId: user.id,
      title: `${job.title} Payout`,
      category: 'Jobs',
      amount: credited,
      status: 'completed',
      reference: makeRef('JOB'),
      createdAt: new Date().toISOString(),
    });

    writeDb(db);
    res.json({ won: credited, user: sanitizeUser(user, db) });
  });

  // --- STANDALONE BACHAT ADMIN AUTH (EMAIL + PASSWORD ONLY — NO OTP, NO MAGIC LINK) ---

  app.get('/api/admin/status', (_req, res) => {
    const db = readDb();
    res.json({
      needsPasswordSetup: !db.adminCredential.initialized,
      locked: false,
      lockedUntil: null,
      wrongTries: 0,
    });
  });

  app.post('/api/admin/auth/login', (req, res) => {
    const db = readDb();
    const { ip, device } = getClientMeta(req);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    const configuredAdminEmail = (db.appSettings.adminEmail || 'barracko009@gmail.com').toLowerCase();
    const authorizedEmails = Array.from(new Set(['barracko009@gmail.com', configuredAdminEmail]));
    const isOwnerEmail = Boolean(email && authorizedEmails.includes(email));
    const staffAcct = !isOwnerEmail
      ? (db.staffAdmins || []).find((s) => s.enabled && s.email.toLowerCase() === email)
      : undefined;

    if (!email || (!isOwnerEmail && !staffAcct)) {
      logSecurityAlert(db, 'admin_failed', `Unauthorized Admin login attempt for ${email || '(empty)'}`, ip, device);
      writeDb(db);
      return res.status(403).json({
        error: 'Access Denied: Only authorized admin or enabled staff emails can sign in to BACHAT ADMIN.',
      });
    }

    if (!password) {
      return res.status(400).json({ error: 'Password is required.' });
    }

    const now = Date.now();
    db.adminLockState = { wrongTries: 0, locked: false, lockedAt: null, lockedUntil: null };

    if (staffAcct) {
      const validStaff = verifyAdminPasswordHash(password, staffAcct.passwordHash);
      if (!validStaff) {
        return res.status(401).json({ error: 'Wrong password, try again' });
      }
      staffAcct.lastLoginAt = now;
      const adminToken = crypto.randomBytes(24).toString('hex');
      db.adminSessions[adminToken] = {
        token: adminToken,
        email,
        role: staffAcct.role,
        permissions: staffAcct.permissions,
        ip,
        device,
        createdAt: now,
        lastActivityAt: now,
        rememberMe: true,
      };
      logAudit(db, email, `Staff Login (${staffAcct.role})`, `Device: ${device}`, ip);
      writeDb(db);
      return res.json({
        ok: true,
        adminToken,
        email,
        role: staffAcct.role,
        adminSessionMeta: { durationMins: 0, createdAt: now, expiresAt: null, rememberMe: true },
      });
    }

    if (!db.adminCredential.initialized) {
      db.adminCredential = {
        email,
        passwordHash: hashAdminPassword(password),
        initialized: true,
      };
      const adminToken = crypto.randomBytes(24).toString('hex');
      db.adminSessions[adminToken] = {
        token: adminToken,
        email,
        role: 'owner',
        ip,
        device,
        createdAt: now,
        lastActivityAt: now,
        rememberMe: true,
      };
      logAudit(db, email, 'Admin Login', `Device: ${device}`, ip);
      writeDb(db);
      return res.json({
        ok: true,
        adminToken,
        email,
        role: 'owner',
        firstSetup: true,
        adminSessionMeta: { durationMins: 0, createdAt: now, expiresAt: null, rememberMe: true },
      });
    }

    const validPassword = verifyAdminPasswordHash(password, db.adminCredential.passwordHash);
    if (!validPassword) {
      return res.status(401).json({
        error: 'Wrong password, try again',
      });
    }

    db.adminCredential.email = email;
    const adminToken = crypto.randomBytes(24).toString('hex');
    db.adminSessions[adminToken] = {
      token: adminToken,
      email,
      role: 'owner',
      ip,
      device,
      createdAt: now,
      lastActivityAt: now,
      rememberMe: true,
    };

    logAudit(db, email, 'Admin Login', `Device: ${device}`, ip);
    writeDb(db);

    res.json({
      ok: true,
      adminToken,
      email,
      role: 'owner',
      adminSessionMeta: { durationMins: 0, createdAt: now, expiresAt: null, rememberMe: true },
    });
  });

  // Silent Keep-Alive endpoint so Admin token stays active forever
  app.post('/api/admin/auth/keepalive', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;
    writeDb(db);
    res.json({
      ok: true,
      adminSessionMeta: {
        durationMins: 0,
        createdAt: session.createdAt,
        expiresAt: null,
        rememberMe: true,
      },
    });
  });

  app.post('/api/admin/auth/change-password', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');

    if (!verifyAdminPasswordHash(currentPassword, db.adminCredential.passwordHash)) {
      return res.status(401).json({ error: 'Wrong password, try again' });
    }
    if (!newPassword.trim()) {
      return res.status(400).json({ error: 'New password cannot be empty.' });
    }

    db.adminCredential.passwordHash = hashAdminPassword(newPassword);
    db.adminCredential.initialized = true;
    logAudit(db, session.email, 'Changed Admin Password', `IP: ${session.ip}`, session.ip);
    writeDb(db);
    res.json({ ok: true, message: 'Admin password updated successfully.' });
  });

  app.post('/api/admin/logout', (req, res) => {
    const adminToken = (req.headers['x-admin-token'] as string) || '';
    if (adminToken) {
      const db = readDb();
      delete db.adminSessions[adminToken];
      writeDb(db);
    }
    res.json({ ok: true });
  });

  // --- ADMIN DASHBOARD & FULL CONTROL ENDPOINTS (CHANGES 25, 26, 27 + SYSTEM SETTINGS) ---

  app.get('/api/admin/dashboard', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const today = getNairobiDateKey();
    const isToday = (iso: string) => {
      const ms = new Date(iso).getTime();
      return Number.isFinite(ms) && getNairobiDateKey(ms) === today;
    };

    const depositsToday = db.requests
      .filter((r) => r.type === 'deposit' && r.status === 'approved' && isToday(r.createdAt))
      .reduce((sum, r) => sum + r.amount, 0);

    const withdrawalsToday = db.requests
      .filter((r) => r.type === 'withdraw' && r.status === 'approved' && isToday(r.createdAt))
      .reduce((sum, r) => sum + r.amount, 0);

    const earningsPaidToday = db.transactions
      .filter((t) => t.amount > 0 && ['Game Payout', 'Jobs', 'Check-In', 'Bonus', 'Promo Bonus', 'Referral'].includes(t.category) && isToday(t.createdAt))
      .reduce((sum, t) => sum + t.amount, 0);

    const totalDepositsAllTime = db.requests
      .filter((r) => r.type === 'deposit' && r.status === 'approved')
      .reduce((sum, r) => sum + r.amount, 0);
    const totalWithdrawalsAllTime = db.requests
      .filter((r) => r.type === 'withdraw' && r.status === 'approved')
      .reduce((sum, r) => sum + r.amount, 0);
    const totalRewardsAllTime = db.transactions
      .filter((t) => t.amount > 0 && ['Game Payout', 'Jobs', 'Check-In', 'Bonus', 'Promo Bonus', 'Referral'].includes(t.category))
      .reduce((sum, t) => sum + t.amount, 0);

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const sortedUsers = [...db.users]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((u) => sanitizeUser(u, db));

    writeDb(db);
    res.json({
      users: sortedUsers,
      requests: db.requests,
      payments: db.paymentRecords,
      transactions: db.transactions,
      vaults: db.vaults,
      chamas: db.chamas,
      config: db.config,
      appSettings: db.appSettings,
      paymentMethods: db.paymentMethods.sort((a, b) => a.order - b.order),
      gamesCatalog: db.gamesCatalog,
      jobsCatalog: db.jobsCatalog,
      levelsCatalog: db.levelsCatalog,
      quizQuestions: db.quizQuestions,
      dailyTriviaQuestions: db.dailyTriviaQuestions,
      wordPuzzleWords: db.wordPuzzleWords,
      promoCodes: db.promoCodes,
      blockedMpesaCodes: db.blockedMpesaCodes,
      videos: db.videos,
      liveUpdates: db.liveUpdates,
      gameControls: db.gameControls,
      aviatorHistory: db.aviatorHistory,
      chatMessages: db.chatMessages,
      notifications: db.notifications,
      auditLogs: db.auditLogs,
      emailOutbox: db.emailOutbox,
      securityAlerts: db.securityAlerts,
      fraudClusters: computeFraudClusters(db),
      gameStats: computeGameStatsList(db),
      blacklist: db.blacklist || [],
      balanceLedger: db.balanceLedger || [],
      staffAdmins: (db.staffAdmins || []).map(({ passwordHash: _p, ...rest }) => rest),
      cashflowSeries: computeCashflowSeries(db),
      highWins: computeHighWins(db),
      currentAdminRole: session.role || 'owner',
      serverSyncedAt: Date.now(),
      adminSessionMeta: {
        durationMins: 0,
        createdAt: session.createdAt,
        expiresAt: null,
        rememberMe: true,
      },
      metrics: {
        totalUsers: db.users.length,
        onlineUsers: db.users.filter((u) => Date.now() - (u.lastSeenAt || 0) < 45000).length,
        totalUserBalance: db.users.reduce((s, u) => s + (u.balance || 0), 0),
        depositsToday,
        withdrawalsToday,
        pendingApprovals: db.requests.filter((r) => r.status === 'pending').length,
        gamesPlayedToday: db.gamesPlayedToday?.dateKey === today ? db.gamesPlayedToday.count : 0,
        earningsPaidToday,
        totalDepositsAllTime,
        totalWithdrawalsAllTime,
        totalRewardsAllTime,
        netProfit: Number((totalDepositsAllTime - totalWithdrawalsAllTime - totalRewardsAllTime).toFixed(2)),
      },
    });
  });

  // CHANGE 3 + Feature #17: Dedicated System Settings (Admin Session Duration, Pause User App, Per-Game Free Trials, Happy Hour)
  app.post('/api/admin/system-settings', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const {
      userSessionDurationMins,
      userAppPaused,
      userAppPauseMessage,
      freeTrialsByGame,
      checkinUnlockFee,
      happyHour,
      aiChatEnabled,
      balanceMilestoneNotify,
      leaderboardConfig,
      depositTurnoverMultiplier,
      payoutCircuitBreaker,
    } = req.body || {};

    // Admin session is permanently non-expiring (0)
    db.appSettings.adminSessionDurationMins = 0;

    if (typeof depositTurnoverMultiplier === 'number' && Number.isFinite(depositTurnoverMultiplier) && depositTurnoverMultiplier >= 0) {
      db.appSettings.depositTurnoverMultiplier = Number(depositTurnoverMultiplier.toFixed(1));
    }

    if (payoutCircuitBreaker && typeof payoutCircuitBreaker === 'object') {
      db.appSettings.payoutCircuitBreaker = {
        ...DEFAULT_PAYOUT_CIRCUIT_BREAKER,
        ...(db.appSettings.payoutCircuitBreaker || {}),
        ...payoutCircuitBreaker,
        hourlyLimitKes: Math.max(0, Number(payoutCircuitBreaker.hourlyLimitKes ?? db.appSettings.payoutCircuitBreaker?.hourlyLimitKes ?? 25000)),
        dailyLimitKes: Math.max(0, Number(payoutCircuitBreaker.dailyLimitKes ?? db.appSettings.payoutCircuitBreaker?.dailyLimitKes ?? 100000)),
      };
    }

    if (typeof userSessionDurationMins === 'number' && Number.isFinite(userSessionDurationMins) && userSessionDurationMins >= 0) {
      db.appSettings.userSessionDurationMins = Math.floor(userSessionDurationMins);
    }

    if (typeof checkinUnlockFee === 'number' && Number.isFinite(checkinUnlockFee) && checkinUnlockFee > 0) {
      db.config.checkinUnlockFee = Math.round(checkinUnlockFee);
    }

    if (typeof userAppPaused === 'boolean') {
      db.appSettings.userAppPaused = userAppPaused;
    }
    if (typeof userAppPauseMessage === 'string') {
      db.appSettings.userAppPauseMessage = userAppPauseMessage.trim() || 'App Paused - Try Again Later';
    }

    if (freeTrialsByGame && typeof freeTrialsByGame === 'object') {
      const nextMap: Record<string, number> = { ...(db.appSettings.freeTrialsByGame || DEFAULT_FREE_TRIALS_BY_GAME) };
      for (const [gid, count] of Object.entries(freeTrialsByGame as Record<string, unknown>)) {
        const val = Math.max(0, Math.floor(Number(count) || 0));
        nextMap[gid] = val;
        if (gid === 'quiz') nextMap.trivia = val;
        if (gid === 'trivia') nextMap.quiz = val;
        const catGame = db.gamesCatalog.find((g) => g.id === gid);
        if (catGame) {
          catGame.freeTrialsPerDay = val;
        }
      }
      db.appSettings.freeTrialsByGame = nextMap;
    }

    if (happyHour && typeof happyHour === 'object') {
      db.appSettings.happyHour = {
        ...db.appSettings.happyHour,
        ...happyHour,
        multiplier: Math.max(1, Number((happyHour as HappyHourConfig).multiplier) || 2),
      };
    }

    if (typeof aiChatEnabled === 'boolean') {
      db.appSettings.aiChatEnabled = aiChatEnabled;
    }

    if (balanceMilestoneNotify && typeof balanceMilestoneNotify === 'object') {
      const prevCfg = db.appSettings.balanceMilestoneNotify || DEFAULT_BALANCE_MILESTONE_NOTIFY;
      const incoming = balanceMilestoneNotify as Partial<BalanceMilestoneSettings>;
      const nextAmounts = Array.isArray(incoming.amounts)
        ? Array.from(
            new Set(incoming.amounts.map(Number).filter((n) => Number.isFinite(n) && n > 0))
          ).sort((a, b) => a - b)
        : prevCfg.amounts;
      const nextTemplate =
        typeof incoming.messageTemplate === 'string' && incoming.messageTemplate.trim()
          ? incoming.messageTemplate.trim()
          : prevCfg.messageTemplate;
      const nextWithdrawMsg =
        typeof incoming.withdrawReachedMessage === 'string' && incoming.withdrawReachedMessage.trim()
          ? incoming.withdrawReachedMessage.trim()
          : (prevCfg.withdrawReachedMessage || DEFAULT_BALANCE_MILESTONE_NOTIFY.withdrawReachedMessage);

      db.appSettings.balanceMilestoneNotify = {
        enabled: typeof incoming.enabled === 'boolean' ? incoming.enabled : prevCfg.enabled,
        amounts: nextAmounts,
        messageTemplate: nextTemplate,
        notifyOnWithdrawReached:
          typeof incoming.notifyOnWithdrawReached === 'boolean'
            ? incoming.notifyOnWithdrawReached
            : (prevCfg.notifyOnWithdrawReached ?? true),
        withdrawReachedMessage: nextWithdrawMsg,
      };

      if (db.appSettings.balanceMilestoneNotify.enabled) {
        for (const u of db.users) {
          evaluateBalanceMilestones(db, u);
        }
      }
    }

    if (leaderboardConfig && typeof leaderboardConfig === 'object') {
      const prevLb = db.appSettings.leaderboardConfig || DEFAULT_LEADERBOARD_CONFIG;
      const incomingLb = leaderboardConfig as Partial<LeaderboardConfig>;
      db.appSettings.leaderboardConfig = {
        enabled:
          typeof incomingLb.enabled === 'boolean' ? incomingLb.enabled : prevLb.enabled,
        title:
          typeof incomingLb.title === 'string' && incomingLb.title.trim()
            ? incomingLb.title.trim()
            : prevLb.title,
        prizes: {
          first: Math.max(0, Math.round(Number(incomingLb.prizes?.first ?? prevLb.prizes.first) || 0)),
          second: Math.max(0, Math.round(Number(incomingLb.prizes?.second ?? prevLb.prizes.second) || 0)),
          third: Math.max(0, Math.round(Number(incomingLb.prizes?.third ?? prevLb.prizes.third) || 0)),
        },
      };
    }

    logAudit(
      db,
      session.email,
      'Updated System Settings',
      `AdminSession: ${db.appSettings.adminSessionDurationMins}m | UserSession: ${db.appSettings.userSessionDurationMins ?? DEFAULT_USER_SESSION_MINS}m | App Paused: ${db.appSettings.userAppPaused ? 'ON' : 'OFF'}`,
      session.ip
    );
    writeDb(db);
    res.json({
      ok: true,
      config: db.config,
      appSettings: db.appSettings,
      gamesCatalog: db.gamesCatalog,
      adminSessionMeta: {
        durationMins: 0,
        createdAt: session.createdAt,
        expiresAt: null,
        rememberMe: true,
      },
    });
  });

  // Weekly Leaderboard Top-3 Prize Award (Suggestion #2)
  app.post('/api/admin/leaderboard/award', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const lb = computeLeaderboard(db, null);
    const prizeList = [lb.prizes.first, lb.prizes.second, lb.prizes.third];
    const winners = lb.topEntries.slice(0, 3);
    if (winners.length === 0) {
      return res.status(400).json({ error: 'No eligible leaderboard winners yet.' });
    }

    const awarded: Array<{ rank: number; username: string; prize: number }> = [];
    winners.forEach((entry, idx) => {
      const prize = prizeList[idx] || 0;
      if (prize <= 0) return;
      const user = db.users.find((u) => u.id === entry.userId);
      if (!user) return;
      user.balance = Number((user.balance + prize).toFixed(2));
      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: `Weekly Leaderboard #${entry.rank} Prize`,
        category: 'Leaderboard Prize',
        amount: prize,
        status: 'completed',
        reference: makeRef('LBP'),
        createdAt: new Date().toISOString(),
      });
      db.notifications.unshift({
        id: genId('ntf'),
        target: 'user',
        targetValue: user.id,
        category: 'broadcast',
        title: `Leaderboard #${entry.rank} Winner!`,
        message: `Congratulations ${user.fullName}! You ranked #${entry.rank} on ${lb.title} and won KES ${formatKesPlain(prize)}!`,
        createdAt: new Date().toISOString(),
      });
      evaluateBalanceMilestones(db, user);
      awarded.push({ rank: entry.rank, username: user.username, prize });
    });

    db.notifications = db.notifications.slice(0, 120);
    logAudit(
      db,
      session.email,
      'Awarded Weekly Leaderboard Prizes',
      awarded.map((a) => `#${a.rank} @${a.username}: KES ${a.prize}`).join(', ') || 'None',
      session.ip
    );
    writeDb(db);
    res.json({ ok: true, awarded });
  });

  // Fraud Shield: 1-Click Cluster Moderation (Suggestion #11)
  app.post('/api/admin/fraud/cluster-action', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const userIds = Array.isArray(req.body?.userIds)
      ? Array.from(new Set(req.body.userIds.map(String).filter(Boolean)))
      : [];
    const action = String(req.body?.action || '') as 'suspend' | 'ban' | 'activate';
    const reason =
      String(req.body?.reason || '').trim() ||
      'Multi-account Fraud Shield cluster enforcement';
    const durationDays = req.body?.durationDays ? Number(req.body.durationDays) : 7;

    if (userIds.length === 0) {
      return res.status(400).json({ error: 'Select at least one account in the cluster.' });
    }
    if (!['suspend', 'ban', 'activate'].includes(action)) {
      return res.status(400).json({ error: 'Invalid cluster action.' });
    }

    const nextStatus: UserAccountStatus =
      action === 'suspend' ? 'suspended' : action === 'ban' ? 'banned' : 'active';
    const affected: string[] = [];

    for (const uid of userIds) {
      const user = db.users.find((u) => u.id === uid);
      if (!user) continue;
      user.status = nextStatus;
      user.statusReason = nextStatus === 'active' ? undefined : reason;
      user.suspendedUntil =
        nextStatus === 'suspended' && durationDays > 0
          ? Date.now() + durationDays * 24 * 60 * 60 * 1000
          : null;
      if (nextStatus !== 'active') {
        revokeUserSessionsForUser(db, user.id);
      }
      affected.push(`@${user.username}`);
    }

    if (affected.length === 0) {
      return res.status(404).json({ error: 'No matching accounts found in cluster.' });
    }

    if (nextStatus !== 'active') {
      db.securityAlerts.unshift({
        id: genId('sec'),
        type: 'fake_mpesa',
        message: `Fraud Shield ${nextStatus.toUpperCase()} applied to ${affected.length} accounts (${affected.join(', ')}): ${reason}`,
        ip: session.ip,
        device: 'Admin Fraud Shield',
        createdAt: new Date().toISOString(),
      });
      db.securityAlerts = db.securityAlerts.slice(0, 150);
    }

    logAudit(
      db,
      session.email,
      `Fraud Shield Cluster -> ${nextStatus.toUpperCase()}`,
      `${affected.length} accounts (${affected.join(', ')}): ${reason}`,
      session.ip
    );
    writeDb(db);
    res.json({
      ok: true,
      affectedCount: affected.length,
      fraudClusters: computeFraudClusters(db),
    });
  });

  // Feature #17: Chronological User Activity Timeline for Admin Manage Modal
  app.get('/api/admin/users/:id/timeline', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const user = db.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const items: UserTimelineItem[] = [
      {
        id: `signup-${user.id}`,
        kind: 'signup',
        title: 'Account Created',
        detail: `${user.fullName} (@${user.username}) · IP: ${user.lastIp || 'unknown'} · ${user.deviceInfo || 'Web'}`,
        status: user.status,
        createdAt: user.createdAt,
      },
      ...db.transactions
        .filter((t) => t.userId === user.id)
        .map((t) => ({
          id: t.id,
          kind: 'transaction' as const,
          title: t.title,
          detail: `${t.category} · Ref: ${t.reference}`,
          amount: t.amount,
          status: t.status,
          createdAt: t.createdAt,
        })),
      ...db.requests
        .filter((r) => r.userId === user.id)
        .map((r) => ({
          id: r.id,
          kind: 'request' as const,
          title: `${r.type.toUpperCase()} Request`,
          detail: `${r.meta.paymentMethodName || r.meta.mpesaPhone || 'BACHAT'} ${r.meta.mpesaCode ? `(${r.meta.mpesaCode})` : ''}`,
          amount: r.amount,
          status: r.status,
          createdAt: r.createdAt,
        })),
      ...db.vaults
        .filter((v) => v.userId === user.id)
        .map((v) => ({
          id: v.id,
          kind: 'vault' as const,
          title: `Vault: ${v.title}`,
          detail: `${v.durationDays} days (+${v.bonusRatePct}%)`,
          amount: v.principal,
          status: v.status,
          createdAt: v.createdAt,
        })),
    ];

    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    res.json({ ok: true, timeline: items.slice(0, 120) });
  });

  // Feature #15: Full JSON DB Backup & Restore
  app.get('/api/admin/backup', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    logAudit(db, session.email, 'Downloaded Full JSON Backup', `${db.users.length} users, ${db.transactions.length} tx`, session.ip);
    writeDb(db);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="bachat-backup-${getNairobiDateKey()}.json"`);
    res.send(JSON.stringify(db, null, 2));
  });

  app.post('/api/admin/restore', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const bodyObj = (req.body || {}) as Record<string, unknown>;
    const payload = (bodyObj.backup ??
      bodyObj.database ??
      (Array.isArray(bodyObj.users) ? bodyObj : undefined)) as Partial<DatabaseSchema> | undefined;
    if (!payload || !Array.isArray(payload.users) || !Array.isArray(payload.transactions)) {
      return res.status(400).json({ error: 'Invalid BACHAT backup JSON file.' });
    }

    const restored: DatabaseSchema = {
      ...db,
      ...payload,
      adminCredential: db.adminCredential,
      adminSessions: db.adminSessions,
      users: payload.users.map(normalizeUser),
      requests: Array.isArray(payload.requests) ? payload.requests : db.requests,
      transactions: Array.isArray(payload.transactions) ? payload.transactions : db.transactions,
      vaults: Array.isArray(payload.vaults) ? payload.vaults : [],
      chamas: Array.isArray(payload.chamas) ? payload.chamas : [],
    };
    logAudit(restored, session.email, 'Restored Database from Backup', `${restored.users.length} users restored`, session.ip);
    writeDb(restored);
    res.json({ ok: true, message: `Restored ${restored.users.length} users & ${restored.transactions.length} transactions!` });
  });

  // User moderation: Active, Suspend (1d / 7d / forever), Ban
  app.post('/api/admin/users/:id/status', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const user = db.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const status = String(req.body?.status || '') as UserAccountStatus;
    const reason = String(req.body?.reason || '').trim();
    const durationDays = req.body?.durationDays ? Number(req.body.durationDays) : null;

    if (!['active', 'suspended', 'banned'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status.' });
    }
    if ((status === 'suspended' || status === 'banned') && !reason) {
      return res.status(400).json({ error: 'A reason is required to suspend or ban a user.' });
    }

    user.status = status;
    user.statusReason = status === 'active' ? undefined : reason;
    user.suspendedUntil =
      status === 'suspended' && durationDays && durationDays > 0
        ? Date.now() + durationDays * 24 * 60 * 60 * 1000
        : null;

    logAudit(db, session.email, `User Status -> ${status.toUpperCase()}`, `@${user.username}: ${reason || 'Reactivated'}`, session.ip);
    writeDb(db);
    res.json({ ok: true, user: sanitizeUser(user) });
  });

  // Hydrate users read from Firestore into server memory if container restarted
  app.post('/api/admin/users/hydrate', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const incoming = req.body?.user || {};
    const rawPhone = String(incoming.phone || '').trim();
    const normalizedPhone = normalizeKenyanPhone(rawPhone);
    const cleanEmail = String(incoming.email || '').trim().toLowerCase();
    const cleanId = String(incoming.id || incoming.docId || normalizedPhone || '').trim();

    let existing = db.users.find(
      (u) =>
        (cleanId && u.id === cleanId) ||
        (normalizedPhone && normalizeKenyanPhone(u.phone) === normalizedPhone) ||
        (cleanEmail && u.email.toLowerCase() === cleanEmail)
    );

    if (!existing) {
      existing = normalizeUser({
        id: cleanId || genId('usr'),
        fullName: String(incoming.fullName || incoming.name || 'BACHAT Member').trim(),
        username: String(incoming.username || 'member').trim().toLowerCase(),
        email: cleanEmail || 'member@bachat.ke',
        phone: normalizedPhone || rawPhone,
        photoURL: incoming.photoURL ? String(incoming.photoURL) : undefined,
        avatarUrl: incoming.photoURL ? String(incoming.photoURL) : undefined,
        firebaseUid: incoming.firebaseUid ? String(incoming.firebaseUid) : undefined,
        authProvider: incoming.authProvider === 'google' ? 'google' : 'local',
        balance: Math.max(0, Number(incoming.balance) || 0),
        bonusRevealed: true,
        level: Math.min(4, Math.max(1, Number(incoming.level) || 1)),
        status: incoming.status === 'banned' || incoming.status === 'suspended' ? incoming.status : 'active',
        lastSeenAt: Number(incoming.lastSeenAt) || Date.now(),
        createdAt: typeof incoming.createdAt === 'string' && incoming.createdAt ? incoming.createdAt : new Date().toISOString(),
        passwordHash: String(incoming.passwordHash || hashPassword(crypto.randomBytes(12).toString('hex'))),
      });
      db.users.push(existing);
      writeDb(db);
    }

    res.json({ ok: true, user: sanitizeUser(existing, db) });
  });

  // Edit user details, balance (add/deduct/set), level, reset password, chat block, force logout
  app.post('/api/admin/users/:id/manage', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const user = db.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const {
      action,
      fullName,
      phone,
      level,
      balanceDelta,
      setBalance,
      bonusAmount,
      newPassword,
      chatBlocked,
      aiMutedByAdmin,
      adminNote,
      vipTags,
      withdrawBlocked,
      turnoverExempt,
      resetWithdrawPin,
      gameBalances,
      sweepGamesToMain,
    } = req.body || {};

    if (action === 'force_logout') {
      revokeUserSessionsForUser(db, user.id);
      logAudit(db, session.email, 'Force Logout User', `@${user.username}`, session.ip);
      writeDb(db);
      return res.json({ ok: true, user: sanitizeUser(user, db) });
    }

    if (typeof fullName === 'string' && fullName.trim().length >= 2) user.fullName = fullName.trim();
    if (typeof phone === 'string' && phone.trim().length >= 8) user.phone = phone.trim();
    if (Number.isInteger(Number(level)) && Number(level) >= 1 && Number(level) <= 4) user.level = Number(level);
    if (typeof chatBlocked === 'boolean') user.chatBlocked = chatBlocked;
    if (typeof aiMutedByAdmin === 'boolean') user.aiMutedByAdmin = aiMutedByAdmin;
    if (typeof adminNote === 'string') user.adminNote = adminNote.trim();
    if (Array.isArray(vipTags)) user.vipTags = Array.from(new Set(vipTags.map(String).filter(Boolean)));
    if (typeof withdrawBlocked === 'boolean') user.withdrawBlocked = withdrawBlocked;
    if (typeof turnoverExempt === 'boolean') user.turnoverExempt = turnoverExempt;
    if (resetWithdrawPin) {
      user.withdrawPinHash = undefined;
      logAudit(db, session.email, 'Reset Withdrawal PIN', `@${user.username}`, session.ip);
    }

    if (gameBalances && typeof gameBalances === 'object') {
      for (const [gid, val] of Object.entries(gameBalances as Record<string, unknown>)) {
        const num = Number(val);
        if (Number.isFinite(num) && num >= 0 && gid in user.gameBalances) {
          user.gameBalances[gid as WalletGameId] = Number(num.toFixed(2));
        }
      }
      logAudit(db, session.email, 'Updated Game Sub-Wallets', `@${user.username}`, session.ip);
    }

    if (sweepGamesToMain) {
      let swept = 0;
      for (const gid of Object.keys(user.gameBalances) as WalletGameId[]) {
        swept += Number(user.gameBalances[gid] || 0);
        user.gameBalances[gid] = 0;
      }
      if (swept > 0) {
        const beforeBal = user.balance;
        user.balance = Number((user.balance + swept).toFixed(2));
        logBalanceLedger(db, session.email, user, beforeBal, user.balance, 'Admin sweep game wallets to Main');
        logAudit(db, session.email, 'Swept Game Wallets to Main', `@${user.username}: +KES ${swept}`, session.ip);
      }
    }

    if (typeof setBalance === 'number' && Number.isFinite(setBalance) && setBalance >= 0) {
      const beforeBal = user.balance;
      user.balance = Number(setBalance.toFixed(2));
      logBalanceLedger(db, session.email, user, beforeBal, user.balance, 'Admin set exact balance');
      logAudit(db, session.email, 'Set User Balance', `@${user.username} -> KES ${user.balance}`, session.ip);
    } else if (typeof balanceDelta === 'number' && Number.isFinite(balanceDelta) && balanceDelta !== 0) {
      const beforeBal = user.balance;
      user.balance = Math.max(0, Number((user.balance + balanceDelta).toFixed(2)));
      logBalanceLedger(db, session.email, user, beforeBal, user.balance, balanceDelta > 0 ? 'Admin credit' : 'Admin deduction');
      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: balanceDelta > 0 ? 'Admin Balance Credit' : 'Admin Balance Adjustment',
        category: 'Bonus',
        amount: balanceDelta,
        status: 'completed',
        reference: makeRef('ADM'),
        createdAt: new Date().toISOString(),
      });
      logAudit(db, session.email, 'Adjust User Balance', `@${user.username}: ${balanceDelta > 0 ? '+' : ''}${balanceDelta}`, session.ip);
    }

    if (typeof bonusAmount === 'number' && Number.isFinite(bonusAmount) && bonusAmount > 0) {
      const beforeBal = user.balance;
      user.balance = Number((user.balance + bonusAmount).toFixed(2));
      logBalanceLedger(db, session.email, user, beforeBal, user.balance, 'Special Admin Bonus');
      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: 'Special Admin Bonus',
        category: 'Bonus',
        amount: bonusAmount,
        status: 'completed',
        reference: makeRef('BON'),
        createdAt: new Date().toISOString(),
      });
      logAudit(db, session.email, 'Send Bonus to User', `@${user.username}: KES ${bonusAmount}`, session.ip);
    }

    evaluateBalanceMilestones(db, user);

    if (typeof newPassword === 'string' && newPassword.trim()) {
      if (!isStrongPassword(newPassword.trim())) {
        return res.status(400).json({ error: 'Password must be 8+ chars with letters, numbers & special char.' });
      }
      user.passwordHash = hashPassword(newPassword.trim());
      revokeUserSessionsForUser(db, user.id);
      logAudit(db, session.email, 'Reset User Password', `@${user.username}`, session.ip);
    }

    writeDb(db);
    res.json({ ok: true, user: sanitizeUser(user, db) });
  });

  app.delete('/api/admin/users/:id', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const user = db.users.find((u) => u.id === req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    db.users = db.users.filter((u) => u.id !== req.params.id);
    revokeUserSessionsForUser(db, req.params.id);
    logAudit(db, session.email, 'Delete User Account', `@${user.username} (${user.email})`, session.ip);
    writeDb(db);
    res.json({ ok: true });
  });

  app.post('/api/admin/bonus-all', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const amount = Number(req.body?.amount || 0);
    const title = String(req.body?.title || 'BACHAT Loyalty Bonus').trim();
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Enter a valid bonus amount.' });
    }

    for (const u of db.users) {
      u.balance += amount;
      evaluateBalanceMilestones(db, u);
      db.transactions.unshift({
        id: genId('tx'),
        userId: u.id,
        title,
        category: 'Bonus',
        amount,
        status: 'completed',
        reference: makeRef('BLK'),
        createdAt: new Date().toISOString(),
      });
    }
    logAudit(db, session.email, 'Bulk Bonus All Users', `KES ${amount} to ${db.users.length} users (${title})`, session.ip);
    writeDb(db);
    res.json({ ok: true, count: db.users.length });
  });

  app.post('/api/admin/requests/:id/decide', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const { id } = req.params;
    const decision = req.body?.decision === 'approve' ? 'approved' : 'rejected';
    const rejectionReason = String(req.body?.reason || '').trim();
    let request = db.requests.find((r) => r.id === id);
    if (!request && req.body?.request && typeof req.body.request === 'object') {
      const incomingReq = req.body.request as ApprovalRequest;
      if (incomingReq.id === id) {
        request = {
          ...incomingReq,
          meta: incomingReq.meta || {},
          status: incomingReq.status || 'pending',
        };
        db.requests.unshift(request);
      }
    }
    if (!request) return res.status(404).json({ error: 'Request not found.' });
    if (request.status !== 'pending' && request.status !== 'on_hold') {
      return res.status(400).json({ error: 'Request already processed.' });
    }

    const user =
      db.users.find((u) => u.id === request.userId) ||
      db.users.find((u) => u.username.toLowerCase() === request.username.toLowerCase()) ||
      (request.meta?.mpesaPhone
        ? db.users.find(
            (u) => normalizeKenyanPhone(u.phone) === normalizeKenyanPhone(request.meta.mpesaPhone)
          )
        : undefined);
    request.status = decision;
    request.rejectionReason = decision === 'rejected' ? rejectionReason || 'Declined by Admin' : undefined;
    request.resolvedAt = new Date().toISOString();

    const linkedTx = db.transactions.find((t) => t.reference === request.id);
    if (linkedTx) {
      linkedTx.status = decision;
      if (decision === 'rejected' && rejectionReason) {
        linkedTx.note = rejectionReason;
      }
    }

    const linkedPay = db.paymentRecords.find((p) => p.approvalRequestId === request.id);
    if (linkedPay) {
      linkedPay.status = decision === 'approved' ? 'completed' : 'rejected';
      linkedPay.statusMessage = decision === 'approved' ? 'Approved by Admin' : rejectionReason || 'Rejected by Admin';
      linkedPay.updatedAt = new Date().toISOString();
    }

    if (user) {
      if (request.type === 'deposit' && decision === 'approved') {
        user.balance += request.amount;
      } else if (request.type === 'withdraw' && decision === 'rejected') {
        user.balance += request.amount;
      } else if (request.type === 'level') {
        if (decision === 'approved' && request.meta.targetLevel) {
          user.level = Math.max(user.level, request.meta.targetLevel);
        } else if (decision === 'rejected' && request.meta.mpesaCode === 'MAIN_BAL') {
          user.balance += request.amount;
        }
      } else if (request.type === 'unlock') {
        if (decision === 'approved' && request.meta.gameId) {
          user.unlockedByAdmin[request.meta.gameId] = true;
          user.cooldownUntil[request.meta.gameId] = 0;
        } else if (decision === 'rejected' && request.meta.mpesaCode === 'MAIN_BAL') {
          user.balance += request.amount;
        }
      } else if (request.type === 'job_unlock') {
        if (decision === 'approved' && request.meta.jobId) {
          user.unlockedJobs[request.meta.jobId] = true;
        } else if (decision === 'rejected' && request.meta.mpesaCode === 'MAIN_BAL') {
          user.balance += request.amount;
        }
      } else if (request.type === 'referral' && decision === 'approved') {
        user.balance += request.amount;
        db.transactions.unshift({
          id: genId('tx'),
          userId: user.id,
          title: `Referral Bonus (@${request.meta.referredUsername || 'friend'})`,
          category: 'Referral',
          amount: request.amount,
          status: 'approved',
          reference: request.id,
          createdAt: new Date().toISOString(),
        });
      }
      evaluateBalanceMilestones(db, user);

      const typeLabelMap: Record<ApprovalRequest['type'], string> = {
        deposit: 'Deposit',
        withdraw: 'M-Pesa Withdrawal',
        airtime: 'Airtime Redemption',
        level: `Level ${request.meta.targetLevel || ''} Upgrade`.trim(),
        unlock: `Game Unlock (${request.meta.gameId || 'game'})`,
        job_unlock: `Job Unlock (${request.meta.jobTitle || request.meta.jobId || 'job'})`,
        referral: `Referral Bonus (@${request.meta.referredUsername || 'friend'})`,
      };
      const reqLabel = typeLabelMap[request.type] || request.type;
      db.notifications.unshift({
        id: genId('ntf'),
        target: 'user',
        targetValue: user.id,
        category: 'approval',
        title: `${reqLabel} ${decision === 'approved' ? 'Approved' : 'Rejected'}`,
        message:
          decision === 'approved'
            ? `Your ${reqLabel} of KES ${formatKesPlain(request.amount)} was approved!`
            : `Your ${reqLabel} of KES ${formatKesPlain(request.amount)} was declined: ${request.rejectionReason || 'Contact Admin support.'}`,
        createdAt: new Date().toISOString(),
      });
      db.notifications = db.notifications.slice(0, 120);
    }

    logAudit(
      db,
      session.email,
      `${decision.toUpperCase()} ${request.type}`,
      `@${request.username} · KES ${request.amount}${rejectionReason ? ` (${rejectionReason})` : ''}`,
      session.ip
    );
    writeDb(db);
    res.json({ ok: true, request, user: user ? sanitizeUser(user, db) : undefined });
  });

  // CHANGE 26: Admin Payment Methods CRUD + Email Alert to barracko009@gmail.com
  app.post('/api/admin/payment-methods', async (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const incoming = req.body?.methods as PaymentMethodConfig[] | undefined;
    if (!Array.isArray(incoming) || incoming.length === 0) {
      return res.status(400).json({ error: 'Invalid payment methods payload.' });
    }

    const oldSnapshot = JSON.stringify(db.paymentMethods);
    let hasDefault = false;
    const normalized = incoming.map((m, idx) => {
      const isDefault = Boolean(m.isDefault) && !hasDefault && m.enabled;
      if (isDefault) hasDefault = true;
      return {
        ...m,
        order: Number(m.order) || idx + 1,
        minDeposit: Math.max(1, Number(m.minDeposit) || 10),
        maxDeposit: Math.max(10, Number(m.maxDeposit) || 100000),
        minWithdraw: Math.max(10, Number(m.minWithdraw) || 2500),
        maxWithdraw: Math.max(100, Number(m.maxWithdraw) || 1000000),
        feeValue: Math.max(0, Number(m.feeValue) || 0),
        isDefault,
      };
    });
    if (!hasDefault) {
      const firstEnabled = normalized.find((m) => m.enabled);
      if (firstEnabled) firstEnabled.isDefault = true;
    }

    db.paymentMethods = normalized.sort((a, b) => a.order - b.order);

    // Sync global deposit/withdraw limits from default/active methods if desired
    const nowIso = new Date().toISOString();
    logAudit(db, session.email, 'Updated Payment Methods', `${normalized.filter((m) => m.enabled).length} methods enabled`, session.ip);
    await sendEmail(
      db,
      db.appSettings.adminEmail || 'barracko009@gmail.com',
      'BACHAT Alert: Payment Methods Configuration Changed',
      `Admin ${session.email} updated Payment Methods at ${nowIso} (IP: ${session.ip}).\n\nOLD CONFIG:\n${oldSnapshot}\n\nNEW CONFIG:\n${JSON.stringify(db.paymentMethods)}`
    );
    writeDb(db);
    res.json({ ok: true, paymentMethods: db.paymentMethods });
  });

  // Games Catalog CMS (Add, Edit, Delete, Hide/Show)
  app.post('/api/admin/games', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const games = req.body?.gamesCatalog as GameDefinition[] | undefined;
    if (Array.isArray(games)) {
      db.gamesCatalog = games;
      const nextMap: Record<string, number> = { ...(db.appSettings.freeTrialsByGame || {}) };
      for (const g of games) {
        nextMap[g.id] = Math.max(0, Math.floor(Number(g.freeTrialsPerDay) ?? 1));
      }
      db.appSettings.freeTrialsByGame = nextMap;
      logAudit(db, session.email, 'Updated Games Catalog', `${games.length} games configured`, session.ip);
      writeDb(db);
      return res.json({ ok: true, gamesCatalog: db.gamesCatalog });
    }

    const item = req.body?.game as Partial<GameDefinition> | undefined;
    if (!item || !item.title) return res.status(400).json({ error: 'Game title is required.' });
    const newGame: GameDefinition = {
      id: item.id || genId('game'),
      title: item.title.trim(),
      subtitle: item.subtitle || 'Play & Win KES Rewards',
      iconKey: item.iconKey || 'gamepad',
      emoji: item.emoji || '🎮',
      imageUrl: item.imageUrl,
      category: 'new_trial',
      enabled: item.enabled !== false,
      reward: Math.max(1, Number(item.reward) || 20),
      unlockPrice: Math.max(0, Number(item.unlockPrice) || 50),
      freeTrialsPerDay: Math.max(0, Number(item.freeTrialsPerDay) ?? 1),
      winChancePct: Math.min(100, Math.max(1, Number(item.winChancePct) || 50)),
      difficulty: item.difficulty || 'medium',
      dailyMaxWin: Math.max(10, Number(item.dailyMaxWin) || 200),
      bgGradient: item.bgGradient || 'from-[#162C23] to-[#08130F] border-emerald-400/40',
    };
    db.gamesCatalog.push(newGame);
    db.appSettings.freeTrialsByGame = {
      ...(db.appSettings.freeTrialsByGame || {}),
      [newGame.id]: newGame.freeTrialsPerDay,
    };
    logAudit(db, session.email, 'Added New Game', newGame.title, session.ip);
    writeDb(db);
    res.json({ ok: true, game: newGame, gamesCatalog: db.gamesCatalog });
  });

  app.delete('/api/admin/games/:id', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    db.gamesCatalog = db.gamesCatalog.filter((g) => g.id !== req.params.id);
    logAudit(db, session.email, 'Deleted Game', req.params.id, session.ip);
    writeDb(db);
    res.json({ ok: true, gamesCatalog: db.gamesCatalog });
  });

  // Jobs & Levels Catalog CMS
  app.post('/api/admin/jobs-levels', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    if (Array.isArray(req.body?.jobsCatalog)) {
      db.jobsCatalog = req.body.jobsCatalog;
    }
    if (Array.isArray(req.body?.levelsCatalog)) {
      db.levelsCatalog = req.body.levelsCatalog;
      for (const lv of db.levelsCatalog) {
        if (lv.level === 2) db.config.levelPrices[2] = lv.price;
        if (lv.level === 3) db.config.levelPrices[3] = lv.price;
        if (lv.level === 4) db.config.levelPrices[4] = lv.price;
      }
    }
    logAudit(db, session.email, 'Updated Jobs & Levels Catalog', undefined, session.ip);
    writeDb(db);
    res.json({ ok: true, jobsCatalog: db.jobsCatalog, levelsCatalog: db.levelsCatalog });
  });

  // Quiz, Daily Trivia, Word Puzzle content management
  app.post('/api/admin/game-content', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    if (Array.isArray(req.body?.quizQuestions)) db.quizQuestions = req.body.quizQuestions;
    if (Array.isArray(req.body?.dailyTriviaQuestions)) db.dailyTriviaQuestions = req.body.dailyTriviaQuestions;
    if (Array.isArray(req.body?.wordPuzzleWords)) db.wordPuzzleWords = req.body.wordPuzzleWords;

    logAudit(db, session.email, 'Updated Quiz/Trivia/Word Puzzle Content', undefined, session.ip);
    writeDb(db);
    res.json({
      ok: true,
      quizQuestions: db.quizQuestions,
      dailyTriviaQuestions: db.dailyTriviaQuestions,
      wordPuzzleWords: db.wordPuzzleWords,
    });
  });

  app.post('/api/admin/game-controls', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const game = String(req.body?.game || '') as ControlledGameKey;
    const mode = req.body?.mode === 'manual' ? 'manual' : 'random';
    const rawQueue = Array.isArray(req.body?.queue) ? req.body.queue : [];
    const rawOdds = req.body?.nextWinChancePct;
    const nextWinChancePct =
      rawOdds !== undefined && rawOdds !== null && String(rawOdds).trim() !== '' && Number.isFinite(Number(rawOdds))
        ? Math.min(100, Math.max(0, Number(rawOdds)))
        : undefined;

    if (
      !['spin', 'dice', 'coin', 'evenodd', 'aviator', 'lucky_numbers', 'mines', 'plinko', 'penalty', 'tower', 'hilo'].includes(
        game
      )
    ) {
      return res.status(400).json({ error: 'Invalid game key.' });
    }

    if (game === 'spin') {
      const ctrlMode =
        req.body?.controlMode === 'force_win' ||
        req.body?.controlMode === 'force_lose' ||
        req.body?.controlMode === 'force_prize'
          ? req.body.controlMode
          : mode === 'manual'
            ? 'force_prize'
            : 'random';
      const forcedIndex =
        typeof req.body?.forcedIndex === 'number' ? req.body.forcedIndex : undefined;
      const forcedPrize =
        typeof req.body?.forcedPrize === 'number' ? req.body.forcedPrize : undefined;
      db.gameControls.spin = {
        mode: ctrlMode === 'random' ? 'random' : 'manual',
        controlMode: ctrlMode,
        forcedIndex,
        forcedPrize,
        queue: rawQueue.map((v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : String(v))),
        nextWinChancePct,
      };
    } else if (game === 'dice') {
      db.gameControls.dice = {
        mode,
        queue: rawQueue.map(Number).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 6),
        nextWinChancePct,
      };
    } else if (game === 'coin') {
      db.gameControls.coin = {
        mode,
        queue: rawQueue
          .map((v: unknown) => String(v).trim().toUpperCase())
          .filter((s: string): s is 'HEADS' | 'TAILS' => s === 'HEADS' || s === 'TAILS'),
        nextWinChancePct,
      };
    } else if (game === 'evenodd') {
      const queue: Array<'EVEN' | 'ODD' | number> = [];
      for (const item of rawQueue) {
        const s = String(item).trim().toUpperCase();
        if (s === 'EVEN' || s === 'ODD') queue.push(s);
        else {
          const n = Number(s);
          if (Number.isInteger(n) && n >= 1 && n <= 20) queue.push(n);
        }
      }
      db.gameControls.evenodd = { mode, queue, nextWinChancePct };
    } else if (game === 'aviator') {
      db.gameControls.aviator = {
        mode,
        queue: rawQueue
          .map(Number)
          .filter((n: number) => Number.isFinite(n) && n >= 1.01 && n <= 500)
          .map((n: number) => Number(n.toFixed(2))),
        nextWinChancePct,
      };
    } else if (game === 'lucky_numbers') {
      db.gameControls.lucky_numbers = {
        mode,
        winningNumbers: rawQueue
          .map(Number)
          .filter((n: number) => Number.isInteger(n) && n >= 1 && n <= 30)
          .slice(0, 3),
        nextWinChancePct,
      };
    } else if (game === 'mines') {
      const queue: Array<'SAFE' | 'BOMB' | number> = [];
      for (const item of rawQueue) {
        const s = String(item).trim().toUpperCase();
        if (s === 'SAFE' || s === 'BOMB') queue.push(s);
        else if (s === 'WIN' || s === '1') queue.push('SAFE');
        else if (s === 'LOSE' || s === '0') queue.push('BOMB');
      }
      db.gameControls.mines = { mode, queue, nextWinChancePct };
    } else if (game === 'plinko') {
      db.gameControls.plinko = {
        mode,
        queue: rawQueue
          .map(Number)
          .filter((n: number) => Number.isFinite(n) && n >= 0 && n <= 100)
          .map((n: number) => Number(n.toFixed(2))),
        nextWinChancePct,
      };
    } else if (game === 'penalty') {
      db.gameControls.penalty = {
        mode,
        queue: rawQueue
          .map((v: unknown) => String(v).trim().toUpperCase())
          .filter((s: string): s is 'GOAL' | 'SAVE' => s === 'GOAL' || s === 'SAVE'),
        nextWinChancePct,
      };
    } else if (game === 'tower') {
      db.gameControls.tower = {
        mode,
        queue: rawQueue
          .map((v: unknown) => String(v).trim().toUpperCase())
          .filter((s: string): s is 'SAFE' | 'TRAP' => s === 'SAFE' || s === 'TRAP'),
        nextWinChancePct,
      };
    } else if (game === 'hilo') {
      const queue: Array<'WIN' | 'LOSS' | number> = [];
      for (const item of rawQueue) {
        const s = String(item).trim().toUpperCase();
        if (s === 'WIN' || s === 'LOSS') queue.push(s);
        else {
          const n = Number(s);
          if (Number.isInteger(n) && n >= 2 && n <= 14) queue.push(n);
        }
      }
      db.gameControls.hilo = { mode, queue, nextWinChancePct };
    }

    logAudit(
      db,
      session.email,
      `Updated Game Control (${game})`,
      `Mode: ${mode}${nextWinChancePct !== undefined ? ` · Odds: ${nextWinChancePct}%` : ''}`,
      session.ip
    );
    writeDb(db);
    res.json({ ok: true, gameControls: db.gameControls });
  });

  app.post('/api/admin/config', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const next = req.body || {};
    db.config = {
      ...db.config,
      ...next,
      jobRewards: { ...db.config.jobRewards, ...(next.jobRewards || {}) },
      levelPrices: { ...db.config.levelPrices, ...(next.levelPrices || {}) },
    };
    logAudit(db, session.email, 'Updated Game & Financial Limits Config', undefined, session.ip);
    writeDb(db);
    res.json({ config: db.config });
  });

  app.post('/api/admin/app-settings', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const wasAutoOn = Boolean(db.appSettings.autoLiveUpdates?.enabled);
    const next = req.body || {};
    db.appSettings = {
      ...db.appSettings,
      ...next,
      adPopup: { ...db.appSettings.adPopup, ...(next.adPopup || {}) },
      glowEffects: { ...db.appSettings.glowEffects, ...(next.glowEffects || {}) },
      autoLiveUpdates: { ...db.appSettings.autoLiveUpdates, ...(next.autoLiveUpdates || {}) },
      features: { ...db.appSettings.features, ...(next.features || {}) },
    };
    if (!wasAutoOn && db.appSettings.autoLiveUpdates.enabled) {
      db.lastAutoLiveAt = 0;
      maybeGenerateAutoLiveUpdate(db);
    }
    logAudit(db, session.email, 'Updated App Look & CMS Settings', undefined, session.ip);
    writeDb(db);
    res.json({ ok: true, appSettings: db.appSettings, liveUpdates: db.liveUpdates });
  });

  // Promo codes & Fake M-Pesa blocklist
  app.post('/api/admin/promos', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const { code, bonusAmount, maxUses, expiresAt, eligibility } = req.body || {};
    const cleanCode = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!cleanCode) return res.status(400).json({ error: 'Promo code is required.' });
    const elig: PromoCode['eligibility'] =
      eligibility === 'new_users' || eligibility === 'level_2_plus' ? eligibility : 'all';
    const item: PromoCode = {
      id: genId('prc'),
      code: cleanCode,
      bonusAmount: Math.max(10, Number(bonusAmount) || 100),
      maxUses: Math.max(1, Number(maxUses) || 50),
      eligibility: elig,
      usedBy: [],
      redemptionLogs: [],
      expiresAt: expiresAt || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    db.promoCodes.unshift(item);
    logAudit(db, session.email, 'Created Promo Code', `${item.code} (KES ${item.bonusAmount})`, session.ip);
    writeDb(db);
    res.json({ ok: true, promoCodes: db.promoCodes });
  });

  app.delete('/api/admin/promos/:id', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    db.promoCodes = db.promoCodes.filter((p) => p.id !== req.params.id);
    writeDb(db);
    res.json({ ok: true, promoCodes: db.promoCodes });
  });

  app.post('/api/admin/blocked-codes', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const code = String(req.body?.code || '').trim().toUpperCase();
    const remove = Boolean(req.body?.remove);
    if (remove) {
      db.blockedMpesaCodes = db.blockedMpesaCodes.filter((c) => c !== code);
    } else if (code && !db.blockedMpesaCodes.includes(code)) {
      db.blockedMpesaCodes.unshift(code);
    }
    logAudit(db, session.email, remove ? 'Unblocked M-Pesa Code' : 'Blocked Fake M-Pesa Code', code, session.ip);
    writeDb(db);
    res.json({ ok: true, blockedMpesaCodes: db.blockedMpesaCodes });
  });

  // Notifications & Chat Moderation
  app.post('/api/admin/notifications', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const { target, targetValue, title, message } = req.body || {};
    if (!title || !message) return res.status(400).json({ error: 'Title and message are required.' });

    const note: NotificationItem = {
      id: genId('ntf'),
      target: target === 'user' || target === 'level' ? target : 'all',
      targetValue,
      title: String(title).trim(),
      message: String(message).trim(),
      createdAt: new Date().toISOString(),
    };
    db.notifications.unshift(note);
    db.notifications = db.notifications.slice(0, 60);
    logAudit(db, session.email, 'Sent Broadcast Notification', `${note.target}: ${note.title}`, session.ip);
    writeDb(db);
    res.json({ ok: true, notifications: db.notifications });
  });

  app.post('/api/admin/chat/send', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const userId = String(req.body?.userId || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!userId || !text) return res.status(400).json({ error: 'User and reply message are required.' });

    const user = db.users.find((u) => u.id === userId);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const msg: ChatMessage = {
      id: genId('msg'),
      userId: user.id,
      username: user.username,
      fullName: user.fullName,
      sender: 'admin',
      text,
      createdAt: new Date().toISOString(),
    };
    db.chatMessages.push(msg);
    writeDb(db);
    res.json({ message: msg, chatMessages: db.chatMessages });
  });

  app.post('/api/admin/chat/solve', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const userId = String(req.body?.userId || '');
    for (const m of db.chatMessages) {
      if (m.userId === userId) m.solved = true;
    }
    logAudit(db, session.email, 'Marked Support Chat Solved', userId, session.ip);
    writeDb(db);
    res.json({ ok: true, chatMessages: db.chatMessages });
  });

  // Videos & Live Updates
  app.post('/api/admin/videos', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const { title, category, durationSec, reward, summary, videoUrl } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ error: 'Video title is required.' });

    const newVideo: VideoItem = {
      id: genId('vid'),
      title: String(title).trim(),
      category: String(category || 'Finance · Kenya').trim(),
      durationSec: Math.max(5, Number(durationSec) || 12),
      reward: Math.max(1, Number(reward) || db.config.watchReward),
      thumbnail: '/src/assets/images/video_thumb_savings_1794924179706.jpg',
      videoUrl: videoUrl ? String(videoUrl).trim() : undefined,
      summary: String(summary || 'Watch the full video to claim your KES reward.').trim(),
    };
    db.videos.unshift(newVideo);
    writeDb(db);
    res.json({ video: newVideo, videos: db.videos });
  });

  app.delete('/api/admin/videos/:id', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    db.videos = db.videos.filter((v) => v.id !== req.params.id);
    writeDb(db);
    res.json({ videos: db.videos });
  });

  app.post('/api/admin/live-updates', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const name = String(req.body?.name || 'Member').trim();
    const amount = req.body?.amount ? Number(req.body.amount) : undefined;
    const message = String(req.body?.message || '').trim();
    const timeLabel = String(req.body?.timeLabel || 'Just now').trim();
    const avatarColor = String(req.body?.avatarColor || AVATAR_COLORS[name.charCodeAt(0) % AVATAR_COLORS.length]);
    if (!message) return res.status(400).json({ error: 'Update message cannot be empty.' });

    const item: LiveUpdateItem = {
      id: genId('upd'),
      name,
      amount,
      message,
      timeLabel,
      avatarColor,
      source: 'manual',
      createdAt: new Date().toISOString(),
    };
    db.liveUpdates.unshift(item);
    logAudit(db, session.email, 'Published Manual Live Update', message, session.ip);
    writeDb(db);
    res.json({ liveUpdates: db.liveUpdates });
  });

  app.delete('/api/admin/live-updates/:id', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    db.liveUpdates = db.liveUpdates.filter((u) => u.id !== req.params.id);
    writeDb(db);
    res.json({ liveUpdates: db.liveUpdates });
  });

  // CSV Exports (Users, Payments, Withdrawals, Profit)
  app.get('/api/admin/export/:kind', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const kind = req.params.kind;
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    let csv = '';

    if (kind === 'users') {
      csv = 'ID,FullName,Username,Email,Phone,Level,Balance,Status,IP,Device,CreatedAt\n';
      csv += db.users
        .map((u) => [u.id, u.fullName, u.username, u.email, u.phone, u.level, u.balance, u.status, u.lastIp, u.deviceInfo, u.createdAt].map(esc).join(','))
        .join('\n');
    } else if (kind === 'payments') {
      csv = 'ID,Username,Purpose,Method,Phone,Amount,Receipt,Status,CreatedAt\n';
      csv += db.paymentRecords
        .map((p) => [p.id, p.username, p.purpose, p.methodId, p.phone, p.amount, p.mpesaReceipt, p.status, p.createdAt].map(esc).join(','))
        .join('\n');
    } else if (kind === 'withdrawals') {
      csv = 'ID,Username,FullName,Phone,Amount,Status,CreatedAt,ResolvedAt\n';
      csv += db.requests
        .filter((r) => r.type === 'withdraw')
        .map((r) => [r.id, r.username, r.fullName, r.meta.mpesaPhone, r.amount, r.status, r.createdAt, r.resolvedAt].map(esc).join(','))
        .join('\n');
    } else if (kind === 'bulk-payout') {
      csv = 'PhoneNumber,Amount,Reason,RecipientName,RequestID\n';
      csv += db.requests
        .filter((r) => r.type === 'withdraw' && (r.status === 'approved' || r.status === 'pending'))
        .map((r) =>
          [
            r.meta.mpesaPhone || '',
            r.amount,
            `BACHAT Payout (${r.status.toUpperCase()})`,
            r.fullName,
            r.id,
          ]
            .map(esc)
            .join(',')
        )
        .join('\n');
    } else {
      const deps = db.requests.filter((r) => r.type === 'deposit' && r.status === 'approved').reduce((s, r) => s + r.amount, 0);
      const wds = db.requests.filter((r) => r.type === 'withdraw' && r.status === 'approved').reduce((s, r) => s + r.amount, 0);
      const rwd = db.transactions.filter((t) => t.amount > 0 && ['Game Payout', 'Jobs', 'Check-In', 'Bonus', 'Promo Bonus', 'Referral'].includes(t.category)).reduce((s, t) => s + t.amount, 0);
      csv = 'Metric,AmountKES\n';
      csv += [
        ['Total Approved Deposits', deps],
        ['Total Approved Withdrawals', wds],
        ['Total Rewards Paid', rwd],
        ['Estimated Net Profit', deps - wds - rwd],
      ]
        .map((row) => row.map(esc).join(','))
        .join('\n');
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="bachat-${kind}-${getNairobiDateKey()}.csv"`);
    res.send(csv);
  });

  // --- EXTENDED ADMIN OPERATIONS (BATCH, HOLD, BLACKLIST, VAULTS/CHAMAS, CIRCUIT BREAKER, RE-ENGAGE, STAFF) ---

  app.post('/api/admin/requests/batch-decide', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const decision = req.body?.decision === 'approve' ? 'approved' : 'rejected';
    const rejectionReason = String(req.body?.reason || '').trim();
    if (!ids.length) return res.status(400).json({ error: 'Select at least one request.' });

    let processed = 0;
    for (const id of ids) {
      const request = db.requests.find((r) => r.id === id);
      if (!request || (request.status !== 'pending' && request.status !== 'on_hold')) continue;
      const user =
        db.users.find((u) => u.id === request.userId) ||
        db.users.find((u) => u.username.toLowerCase() === request.username.toLowerCase());
      request.status = decision;
      request.rejectionReason = decision === 'rejected' ? rejectionReason || 'Batch declined by Admin' : undefined;
      request.resolvedAt = new Date().toISOString();

      const linkedTx = db.transactions.find((t) => t.reference === request.id);
      if (linkedTx) {
        linkedTx.status = decision;
        if (decision === 'rejected' && rejectionReason) linkedTx.note = rejectionReason;
      }

      if (user) {
        if (request.type === 'deposit' && decision === 'approved') {
          user.balance += request.amount;
        } else if (request.type === 'withdraw' && decision === 'rejected') {
          user.balance += request.amount;
        } else if (request.type === 'level') {
          if (decision === 'approved' && request.meta.targetLevel) {
            user.level = Math.max(user.level, request.meta.targetLevel);
          } else if (decision === 'rejected' && request.meta.mpesaCode === 'MAIN_BAL') {
            user.balance += request.amount;
          }
        } else if (request.type === 'unlock') {
          if (decision === 'approved' && request.meta.gameId) {
            user.unlockedByAdmin[request.meta.gameId] = true;
            user.cooldownUntil[request.meta.gameId] = 0;
          } else if (decision === 'rejected' && request.meta.mpesaCode === 'MAIN_BAL') {
            user.balance += request.amount;
          }
        } else if (request.type === 'job_unlock') {
          if (decision === 'approved' && request.meta.jobId) {
            user.unlockedJobs[request.meta.jobId] = true;
          } else if (decision === 'rejected' && request.meta.mpesaCode === 'MAIN_BAL') {
            user.balance += request.amount;
          }
        } else if (request.type === 'referral' && decision === 'approved') {
          user.balance += request.amount;
        }
        evaluateBalanceMilestones(db, user);
      }
      processed += 1;
    }

    logAudit(db, session.email, `Batch ${decision.toUpperCase()} (${processed} requests)`, rejectionReason || undefined, session.ip);
    writeDb(db);
    res.json({ ok: true, processed });
  });

  app.post('/api/admin/requests/:id/hold', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const request = db.requests.find((r) => r.id === req.params.id);
    if (!request) return res.status(404).json({ error: 'Request not found.' });
    if (request.status === 'approved' || request.status === 'rejected') {
      return res.status(400).json({ error: 'Cannot hold an already settled request.' });
    }

    const hold = req.body?.hold !== false;
    const holdNote = String(req.body?.holdNote || 'Held for verification').trim();
    request.status = hold ? 'on_hold' : 'pending';
    request.meta = {
      ...request.meta,
      holdNote: hold ? holdNote : undefined,
      heldBy: hold ? session.email : undefined,
      heldAt: hold ? new Date().toISOString() : undefined,
    };

    logAudit(db, session.email, hold ? 'Placed Request On Hold' : 'Released Request Hold', `${request.id} (${holdNote})`, session.ip);
    writeDb(db);
    res.json({ ok: true, request });
  });

  app.post('/api/admin/circuit-breaker/reset', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const prev = db.appSettings.payoutCircuitBreaker || DEFAULT_PAYOUT_CIRCUIT_BREAKER;
    db.appSettings.payoutCircuitBreaker = {
      ...prev,
      enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : prev.enabled,
      hourlyLimitKes: typeof req.body?.hourlyLimitKes === 'number' ? Math.max(0, req.body.hourlyLimitKes) : prev.hourlyLimitKes,
      dailyLimitKes: typeof req.body?.dailyLimitKes === 'number' ? Math.max(0, req.body.dailyLimitKes) : prev.dailyLimitKes,
      tripped: Boolean(req.body?.reset ? false : prev.tripped),
      trippedAt: req.body?.reset ? undefined : prev.trippedAt,
      trippedReason: req.body?.reset ? undefined : prev.trippedReason,
    };
    logAudit(db, session.email, req.body?.reset ? 'Reset Payout Circuit Breaker' : 'Updated Payout Circuit Breaker', undefined, session.ip);
    writeDb(db);
    res.json({ ok: true, payoutCircuitBreaker: db.appSettings.payoutCircuitBreaker });
  });

  app.post('/api/admin/blacklist', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const kind = (['phone', 'device', 'ip'].includes(String(req.body?.kind)) ? req.body.kind : 'phone') as BlacklistEntry['kind'];
    const rawVal = String(req.body?.value || '').trim();
    const reason = String(req.body?.reason || 'Blocked by Admin Fraud Shield').trim();
    if (!rawVal) return res.status(400).json({ error: 'Enter a phone, device ID, or IP address.' });

    const value = kind === 'phone' ? normalizeKenyanPhone(rawVal) || rawVal : rawVal;
    if (!db.blacklist) db.blacklist = [];
    if (!db.blacklist.some((b) => b.kind === kind && b.value === value)) {
      db.blacklist.unshift({
        id: genId('blk'),
        kind,
        value,
        reason,
        blockedBy: session.email,
        createdAt: new Date().toISOString(),
      });
    }
    logAudit(db, session.email, `Blacklisted ${kind.toUpperCase()}`, `${value}: ${reason}`, session.ip);
    writeDb(db);
    res.json({ ok: true, blacklist: db.blacklist });
  });

  app.delete('/api/admin/blacklist/:id', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    db.blacklist = (db.blacklist || []).filter((b) => b.id !== req.params.id);
    logAudit(db, session.email, 'Removed Blacklist Entry', req.params.id, session.ip);
    writeDb(db);
    res.json({ ok: true, blacklist: db.blacklist });
  });

  app.post('/api/admin/vaults/:id/action', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const vault = db.vaults.find((v) => v.id === req.params.id);
    if (!vault) return res.status(404).json({ error: 'Savings Vault not found.' });
    if (vault.status !== 'locked') return res.status(400).json({ error: 'Vault is already settled.' });

    const action = req.body?.action === 'refund' ? 'refund' : 'force_mature';
    const user = db.users.find((u) => u.id === vault.userId);
    const bonusAmt = Number(((vault.principal * (vault.bonusRatePct || 0)) / 100).toFixed(2));
    const creditAmt = action === 'force_mature' ? Number((vault.principal + bonusAmt).toFixed(2)) : vault.principal;

    vault.status = action === 'force_mature' ? 'claimed' : 'broken';
    vault.claimedAt = new Date().toISOString();

    if (user) {
      const beforeBal = user.balance;
      user.balance = Number((user.balance + creditAmt).toFixed(2));
      logBalanceLedger(db, session.email, user, beforeBal, user.balance, `Vault ${action} (${vault.title})`);
      db.transactions.unshift({
        id: genId('tx'),
        userId: user.id,
        title: action === 'force_mature' ? `Vault Matured by Admin (${vault.title})` : `Vault Principal Refunded (${vault.title})`,
        category: 'Vault',
        amount: creditAmt,
        status: 'completed',
        reference: makeRef('VLT'),
        createdAt: new Date().toISOString(),
      });
    }
    logAudit(db, session.email, `Vault ${action}`, `${vault.title} · KES ${creditAmt}`, session.ip);
    writeDb(db);
    res.json({ ok: true, vault });
  });

  app.post('/api/admin/chamas/:id/action', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const chama = db.chamas.find((c) => c.id === req.params.id);
    if (!chama) return res.status(404).json({ error: 'Chama circle not found.' });

    db.chamas = db.chamas.filter((c) => c.id !== req.params.id);
    logAudit(db, session.email, 'Disbanded Chama Circle', `${chama.name} (${chama.inviteCode})`, session.ip);
    writeDb(db);
    res.json({ ok: true });
  });

  app.post('/api/admin/reengage-inactive', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;

    const inactiveDays = Math.max(1, Number(req.body?.inactiveDays) || 7);
    const bonusAmount = Math.max(0, Number(req.body?.bonusAmount) || 0);
    const title = String(req.body?.title || 'We Miss You on BACHAT!').trim();
    const message = String(req.body?.message || 'Come back today and claim your bonus + daily free trials!').trim();

    const cutoff = Date.now() - inactiveDays * 24 * 60 * 60 * 1000;
    const targets = db.users.filter((u) => u.status === 'active' && (u.lastSeenAt || 0) < cutoff);

    for (const u of targets) {
      if (bonusAmount > 0) {
        const beforeBal = u.balance;
        u.balance = Number((u.balance + bonusAmount).toFixed(2));
        logBalanceLedger(db, session.email, u, beforeBal, u.balance, `Re-engagement bonus (${inactiveDays}d+ inactive)`);
        db.transactions.unshift({
          id: genId('tx'),
          userId: u.id,
          title: 'Comeback Bonus',
          category: 'Bonus',
          amount: bonusAmount,
          status: 'completed',
          reference: makeRef('RMB'),
          createdAt: new Date().toISOString(),
        });
      }
      db.notifications.unshift({
        id: genId('ntf'),
        target: 'user',
        targetValue: u.id,
        category: 'broadcast',
        title,
        message: bonusAmount > 0 ? `${message} (+KES ${bonusAmount} credited!)` : message,
        createdAt: new Date().toISOString(),
      });
    }
    db.notifications = db.notifications.slice(0, 120);
    logAudit(db, session.email, 'Re-Engaged Inactive Users', `${targets.length} users (${inactiveDays}d+, +KES ${bonusAmount})`, session.ip);
    writeDb(db);
    res.json({ ok: true, count: targets.length });
  });

  app.post('/api/admin/staff', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;
    if (session.role && session.role !== 'owner') {
      return res.status(403).json({ error: 'Only the primary Admin Owner can manage staff accounts.' });
    }

    const { id, email, name, role, password, enabled } = req.body || {};
    if (!db.staffAdmins) db.staffAdmins = [];

    if (id) {
      const existing = db.staffAdmins.find((s) => s.id === id);
      if (!existing) return res.status(404).json({ error: 'Staff account not found.' });
      if (typeof enabled === 'boolean') existing.enabled = enabled;
      if (role && ['moderator', 'finance', 'support', 'readonly'].includes(role)) existing.role = role;
      if (typeof name === 'string' && name.trim()) existing.name = name.trim();
      if (typeof password === 'string' && password.trim()) existing.passwordHash = hashAdminPassword(password.trim());
      logAudit(db, session.email, 'Updated Staff Account', `${existing.email} (${existing.role})`, session.ip);
      writeDb(db);
      return res.json({ ok: true, staffAdmins: db.staffAdmins.map(({ passwordHash: _p, ...r }) => r) });
    }

    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanName = String(name || 'Staff Member').trim();
    const cleanRole = (['moderator', 'finance', 'support', 'readonly'].includes(String(role)) ? role : 'support') as StaffAdminAccount['role'];
    const rawPass = String(password || '').trim();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Valid staff email is required.' });
    }
    if (rawPass.length < 6) {
      return res.status(400).json({ error: 'Staff password must be at least 6 characters.' });
    }
    if (db.staffAdmins.some((s) => s.email.toLowerCase() === cleanEmail)) {
      return res.status(409).json({ error: 'Staff email already exists.' });
    }

    const staff: StoredAdminStaff = {
      id: genId('stf'),
      email: cleanEmail,
      name: cleanName,
      role: cleanRole,
      permissions: [],
      enabled: true,
      passwordHash: hashAdminPassword(rawPass),
      createdAt: new Date().toISOString(),
    };
    db.staffAdmins.unshift(staff);
    logAudit(db, session.email, 'Added Staff Account', `${staff.email} (${staff.role})`, session.ip);
    writeDb(db);
    res.json({ ok: true, staffAdmins: db.staffAdmins.map(({ passwordHash: _p, ...r }) => r) });
  });

  app.delete('/api/admin/staff/:id', (req, res) => {
    const db = readDb();
    const session = requireAdmin(req, res, db);
    if (!session) return;
    if (session.role && session.role !== 'owner') {
      return res.status(403).json({ error: 'Only the primary Admin Owner can delete staff accounts.' });
    }
    db.staffAdmins = (db.staffAdmins || []).filter((s) => s.id !== req.params.id);
    logAudit(db, session.email, 'Removed Staff Account', req.params.id, session.ip);
    writeDb(db);
    res.json({ ok: true, staffAdmins: (db.staffAdmins || []).map(({ passwordHash: _p, ...r }) => r) });
  });

  // --- VITE / STATIC SERVING ---

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false, allowedHosts: true, cors: true },
      appType: 'spa',
    });
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result?.code) return next();
        // Replace Vite WS transport with a connected no-op transport so neither WebSocket nor SendBeforeConnectError occurs
        const safeCode = result.code.replace(
          /const transport = normalizeModuleRunnerTransport\(\(\(\) => \{[\s\S]*?\}\)\(\)\);/,
          'const transport = normalizeModuleRunnerTransport({ connect() {}, disconnect() {}, send() {} });'
        );
        res.status(200).set({ 'Content-Type': 'application/javascript' }).send(safeCode);
      } catch (err) {
        next(err);
      }
    });
    app.get(['/bachat-admin', '/bachat-admin/*', '/bachat-admin.html', '/admin', '/admin/*'], async (req, res, next) => {
      try {
        const templatePath = path.resolve(process.cwd(), 'bachat-admin.html');
        const template = fs.readFileSync(templatePath, 'utf-8');
        const transformed = await vite.transformIndexHtml(req.originalUrl, template);
        const html = transformed.replace(/<link\s+rel="manifest"\s+href="\/manifest\.webmanifest"\s*\/?>/gi, '');
        res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get(['/bachat-admin', '/bachat-admin/*', '/bachat-admin.html', '/admin', '/admin/*'], (_req, res) => {
      res.sendFile(path.join(distPath, 'bachat-admin.html'));
    });
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  try {
    getGeminiClient();
  } catch {
    // GEMINI_API_KEY optional at boot
  }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`BACHAT server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
