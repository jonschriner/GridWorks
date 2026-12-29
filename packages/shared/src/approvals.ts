/** Approval requests: ask people to approve or decline a row, by email link or in the app. */
export type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'cancelled';
export type ApproverStatus = 'pending' | 'approved' | 'declined';
export type ApprovalDecision = 'approved' | 'declined';

export const APPROVAL_DECISIONS: ApprovalDecision[] = ['approved', 'declined'];
export const MAX_APPROVERS = 20;
export const MAX_APPROVAL_COMMENT = 2000;
export const DEFAULT_APPROVAL_DAYS = 14;
export const MAX_APPROVAL_DAYS = 60;
/** A reminder goes out this many days after the last mail to someone still waiting, at most MAX_APPROVAL_REMINDERS times. */
export const APPROVAL_REMINDER_DAYS = 3;
export const MAX_APPROVAL_REMINDERS = 3;
/** The requester is told once when a request has been open this long without settling. */
export const APPROVAL_ESCALATE_DAYS = 7;

/** parallel: everyone is asked at once. sequence: each step is asked only after the previous step has approved. */
export type ApprovalOrder = 'parallel' | 'sequence';
export const APPROVAL_ORDERS: ApprovalOrder[] = ['parallel', 'sequence'];

/** Written to the optional status column on the row. */
export const APPROVAL_CELL_TEXT = { pending: 'Pending', approved: 'Approved', declined: 'Declined' } as const;

export interface ApproverInfo {
  email: string;
  status: ApproverStatus;
  comment: string | null;
  decidedAt: string | null;
  /** 0-based position in a sequence; always 0 for a parallel request. */
  step: number;
  notifiedAt: string | null;
}

export interface ApprovalInfo {
  id: string;
  sheetId: string;
  rowId: string;
  message: string | null;
  requestedBy: string;
  /** True when an automation sent it. */
  viaAutomation: boolean;
  status: ApprovalStatus;
  order: ApprovalOrder;
  statusColumnId: string | null;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  escalatedAt: string | null;
  approvers: ApproverInfo[];
}

export interface NewApproval {
  recipients: string[];
  message?: string;
  statusColumnId?: string;
  expiresInDays?: number;
  order?: ApprovalOrder;
}

/** What the person opening the emailed link sees. Sheet name, message and fields are null or empty unless they can view the sheet. */
export interface PublicApprovalView {
  sheetName: string | null;
  requestedBy: string;
  message: string | null;
  approverEmail: string;
  /** This person's own answer. */
  myStatus: ApproverStatus;
  myComment: string | null;
  /** True when this person can answer now (still pending and their step is the current one). */
  myTurn: boolean;
  order: ApprovalOrder;
  /** The overall state of the request. */
  status: ApprovalStatus;
  expiresAt: string;
  /** The row, as label/value pairs. */
  fields: { name: string; value: string }[];
  /** How many people have answered, out of how many. */
  answered: number;
  total: number;
}

/**
 * A request waiting on the signed-in person, for the in-app inbox. When `canOpenSheet` is false the
 * sheet, row and message are withheld (null); answer through the emailed link instead.
 */
export interface InboxApproval {
  approvalId: string;
  canOpenSheet: boolean;
  sheetId: string | null;
  sheetName: string | null;
  rowId: string | null;
  rowLabel: string | null;
  requestedBy: string;
  message: string | null;
  createdAt: string;
  expiresAt: string;
  order: ApprovalOrder;
}
