export type Role = 'owner' | 'member' | 'viewer';

export interface Profile {
  id: string;
  email: string;
  display_name: string;
}

export interface Household {
  id: string;
  name: string;
  created_at: string;
  /** First day of the household's first month (YYYY-MM-01). Nothing exists before it. */
  start_month: string;
}

export interface Member {
  id: string;
  user_id: string;
  role: Role;
  joined_at: string;
  removed_at: string | null;
  profile: { display_name: string; email: string } | null;
}

export interface Category {
  id: string;
  name: string;
  sort_order: number;
  /** Owner-set monthly budget in rupees, or null. */
  monthly_budget: number | string | null;
}

/** An uneven split as stored on an expense (null on the expense = equal split). */
export interface StoredSplit {
  mode: 'percent' | 'amount';
  /** What was entered: percentages or rupee amounts per user id. */
  shares: Record<string, number>;
  /** Exact share per user id in paise, worked out by the database. */
  paise?: Record<string, number>;
}

export interface Expense {
  id: string;
  household_id: string;
  amount: string | number;
  description: string;
  category_id: string;
  expense_date: string;
  paid_by: string;
  logged_by: string;
  note: string | null;
  split: StoredSplit | null;
  created_at: string;
  updated_at: string;
}

export interface HistoryEntry {
  id: string;
  action: 'created' | 'updated' | 'deleted';
  changed_by: string | null;
  changed_at: string;
  changes: Record<string, { from: unknown; to: unknown }>;
}

/** The expense as it was right after a log entry (for a delete: as it was when deleted). */
export interface ExpenseSnapshot {
  amount: number | string;
  description: string;
  category_id: string;
  expense_date: string;
  paid_by: string;
  note: string | null;
  split?: StoredSplit | null;
}

/** One row of the household activity log (an expense added, edited or deleted). */
export interface ActivityEntry extends HistoryEntry {
  seq: number;
  expense_id: string;
  snapshot: ExpenseSnapshot | null;
}

export interface Person {
  user_id: string;
  display_name: string;
  paid_paise: number;
  share_paise: number;
  /** Still owed after payments made during the month: + gets back, − owes. */
  balance_paise: number;
  is_participant: boolean;
  /** Paid to / received from others during the month (interim settlements). Missing before 0010. */
  sent_paise?: number;
  received_paise?: number;
}

/** A payment between two people recorded during a month, before it is closed. */
export interface InterimPayment {
  id: string;
  from: string;
  to: string;
  amount_paise: number;
  paid_on: string;
  note: string | null;
  recorded_by: string;
  recorded_at: string;
}

export interface Transfer {
  from: string;
  to: string;
  amount_paise: number;
}

export interface Payment extends Transfer {
  id: string;
  paid_amount_paise: number | null;
  paid_on: string | null;
  marked_by: string | null;
  marked_at: string | null;
}

export interface MonthSummary {
  year: number;
  month: number;
  status: 'open' | 'closed' | 'reopened';
  is_past: boolean;
  is_current: boolean;
  total_paise: number;
  /** Part of the total shared equally (the rest is in uneven splits). Missing in months closed before 0009. */
  equal_split_paise?: number;
  participant_count: number;
  people: Person[];
  /** What is still to pay, after interim payments. */
  transfers: Transfer[];
  interim_payments?: InterimPayment[];
  payments: Payment[];
  computed_at: string;
  closed_at?: string;
  closed_by?: string | null;
  reopened_at?: string | null;
}

export interface Invite {
  id: string;
  token: string;
  label: string | null;
  role: Exclude<Role, 'owner'>;
  created_at: string;
  expires_at: string;
}

export interface InviteInfo {
  household_name: string;
  role: Exclude<Role, 'owner'>;
  invited_by_name: string;
  state: 'valid' | 'expired' | 'accepted' | 'cancelled';
}

export const ROLE_LABEL: Record<Role, string> = { owner: 'Owner', member: 'Member', viewer: 'Viewer' };

/** A Member's request to change or delete an expense; the Owner approves (applies it) or rejects. */
export interface ChangeRequest {
  id: string;
  household_id: string;
  expense_id: string;
  kind: 'edit' | 'delete';
  changes: Partial<ExpenseSnapshot>;
  expense_snapshot: ExpenseSnapshot;
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  requested_by: string;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
}

export interface InsightContent {
  category: string;
  headline: string;
  tips: string[];
  funny: string;
  benchmark_note: string;
  sources: { title: string; url: string }[];
}

export interface AiInsight {
  id: string;
  year: number;
  month: number;
  content: InsightContent;
  created_by: string;
  created_at: string;
}

/** What the receipt-scan Edge Function returns: suggested rows, nothing saved yet. Mirrors supabase/functions/receipt-scan/receipt.ts. */
export interface ScanResult {
  merchant: string | null;
  date: string | null;
  total_paid_paise: number | null;
  rows_total_paise: number;
  item_count: number;
  /** date: this row's own date (a chat can have several), else null and the receipt's date applies. */
  rows: { category_id: string; date?: string | null; amount: string; description: string; note: string; items: number }[];
  warnings: string[];
}
