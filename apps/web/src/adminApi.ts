import type {
  AccessReport,
  AdminAuditPage,
  AdminUser,
  AdminUserList,
  LicenseType,
  OrgPolicies,
  OwnedItem,
  PolicyEnforcementResult,
  TransferResult,
  UsageStats,
} from '@gridworks/shared';
import { ApiError, authHeaders, request } from './api';

export type Params = Record<string, string | number | boolean | undefined | null>;
export type PoliciesView = OrgPolicies & { internalDomains: string[] };

export const qs = (p: Params): string => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : '';
};

const A = '/api/admin';

export const adminApi = {
  users: (p: Params) => request<AdminUserList>('GET', `${A}/users${qs(p)}`),
  user: (id: string) => request<{ user: AdminUser; owned: OwnedItem[] }>('GET', `${A}/users/${id}`),
  updateUser: (id: string, patch: { licenseType?: LicenseType | null; isSystemAdmin?: boolean }) => request<AdminUser>('PATCH', `${A}/users/${id}`, patch),
  deactivate: (id: string, body: { transferTo?: string; sourceAccess?: 'remove' | 'admin' }) =>
    request<{ user: AdminUser; transfer: TransferResult | null }>('POST', `${A}/users/${id}/deactivate`, body),
  reactivate: (id: string) => request<AdminUser>('POST', `${A}/users/${id}/reactivate`, {}),
  transfer: (id: string, body: { toEmail: string; sourceAccess?: 'remove' | 'admin' }) => request<TransferResult>('POST', `${A}/users/${id}/transfer-ownership`, body),
  accessReport: (p: Params) => request<AccessReport>('GET', `${A}/access-report${qs(p)}`),
  stats: (days: number) => request<UsageStats>('GET', `${A}/stats?days=${days}`),
  policies: () => request<PoliciesView>('GET', `${A}/policies`),
  savePolicies: (p: unknown) => request<PoliciesView>('PUT', `${A}/policies`, p),
  enforce: (dryRun: boolean) => request<PolicyEnforcementResult>('POST', `${A}/policies/enforce`, { dryRun }),
  audit: (p: Params) => request<AdminAuditPage>('GET', `${A}/audit${qs(p)}`),
  purge: (dryRun: boolean) => request<{ dryRun: boolean; cutoff: string; retentionDays: number; deleted: { data: number; admin: number } }>('POST', `${A}/audit/purge`, { dryRun }),
};

/** CSV exports need the auth headers, so they are fetched and handed to the browser as a blob. */
export async function downloadCsv(path: string, p: Params): Promise<void> {
  const res = await fetch(`${A}${path}${qs(p)}`, { headers: await authHeaders() });
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'Export failed');
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'export.csv';
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
