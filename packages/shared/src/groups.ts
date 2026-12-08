import type { Role } from './types.js';

/** Groups of HDR staff that sheets and workspaces can be shared with. */
export type GroupRole = 'member' | 'admin';

export interface GroupSummary {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  /** The caller's role in the group, or null when they are not in it. */
  myRole: GroupRole | null;
  createdBy: string;
  createdAt: string;
}

export interface GroupMember {
  email: string;
  displayName: string;
  role: GroupRole;
  addedAt: string;
}

export interface GroupDetail extends GroupSummary {
  members: GroupMember[];
  /** Whether the caller may change the group's name and description (a group admin or a system administrator). */
  canManage: boolean;
  /** Whether the caller may add, remove or change the roles of members (the group owner or a system administrator). */
  canManageMembers: boolean;
}

export interface GroupShare {
  id: string;
  scope: 'sheet' | 'workspace';
  groupId: string;
  groupName: string;
  memberCount: number;
  role: Role;
  invitedBy: string;
  createdAt: string;
  expiresAt: string | null;
  /** True when it comes from the workspace the sheet is in. */
  inherited: boolean;
}

/** A group can be given at most this role: ownership stays with named people. */
export const GROUP_SHARE_MAX_ROLE: Role = 'admin';
export const MAX_GROUP_MEMBERS = 2000;
export const GROUP_NAME_MAX = 100;
