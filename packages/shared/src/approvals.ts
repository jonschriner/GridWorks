/** Approval requests: ask people to approve or decline a row, by email link or in the app. */
export type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'cancelled';
export type ApproverStatus = 'pending' | 'approved' | 'declined';
export type ApprovalDecision = 'approved' | 'declined';

export const APPROVAL_DECISIONS: ApprovalDecision[] = ['approved', 'declined'];
export const MAX_APPROVERS = 20;
export const MAX_APPROVAL_COMMENT = 2000;
export const DEFAULT_APPROVAL_DAYS = 14;
export const MAX_APPROVAL_DAYS = 60;

/** Written to the optional status column on the row. */
export const APPROVAL_CELL_TEXT = { pending: 'Pending', approved: 'Approved', declined: 'Declined' } as const;

export interface ApproverInfo {
  email: string;
  status: ApproverStatus;
  comment: string | null;
  decidedAt: string | null;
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
  statusColumnId: string | null;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  approvers: ApproverInfo[];
}

export interface NewApproval {
  recipients: string[];
  message?: string;
  statusColumnId?: string;
  expiresInDays?: number;
}

/** What the person opening the emailed link sees. */
export interface PublicApprovalView {
  sheetName: string;
  requestedBy: string;
  message: string | null;
  approverEmail: string;
  /** This person's own answer. */
  myStatus: ApproverStatus;
  myComment: string | null;
  /** The overall state of the request. */
  status: ApprovalStatus;
  expiresAt: string;
  /** The row, as label/value pairs. */
  fields: { name: string; value: string }[];
  /** How many people have answered, out of how many. */
  answered: number;
  total: number;
}
