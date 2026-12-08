import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApprovalDecision, InboxApproval, NotificationItem, NotificationPreference } from '@gridworks/shared';
import { api } from '../api';
import { startSse } from '../realtime/useSheetRealtime';
import { navigate } from '../router';

function relTime(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const ICON: Record<string, string> = { mention: '@', assignment: '👤', update_request: '✅', automation: '⚡', share: '🔗', approval: '☑' };

/** In-app notification bell: unread badge, list, mark read, preferences. Updates live over SSE. */
export function NotificationBell({ user }: { user: string }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unread, setUnread] = useState(0);
  const [prefs, setPrefs] = useState<NotificationPreference[] | null>(null);
  const [showPrefs, setShowPrefs] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inbox, setInbox] = useState<InboxApproval[]>([]);
  const box = useRef<HTMLDivElement>(null);

  const refreshInbox = useCallback(() => {
    api.approvalInbox().then(setInbox, () => undefined);
  }, []);

  const refresh = useCallback(() => {
    api.notifications().then(
      (l) => {
        setItems(l.items);
        setUnread(l.unread);
        setError(null);
      },
      (e) => setError(e.message),
    );
    refreshInbox();
  }, [refreshInbox]);

  const decide = async (a: InboxApproval, decision: ApprovalDecision) => {
    setInbox((l) => l.filter((x) => x.approvalId !== a.approvalId));
    try {
      await api.decideApproval(a.approvalId, decision);
    } catch (e) {
      setError((e as Error).message);
      refreshInbox();
    }
  };

  useEffect(() => {
    setItems([]);
    setUnread(0);
    refresh();
    return startSse('/api/notifications/stream', {
      onStatus: () => undefined,
      onOpen: (first) => {
        if (!first) refresh();
      },
      onHttpError: (code) => code !== 401 && code !== 403 && code !== 404,
      onMessage: (event, data) => {
        if (event === 'hello') setUnread(data.unread);
        else if (event === 'notification') {
          setUnread(data.unread);
          const n = data.notification as NotificationItem | undefined;
          if (data.type === 'unread') {
            // Read state changed elsewhere (another tab or device); refresh the list.
            refresh();
          } else if (n) setItems((l) => [n, ...l.filter((i) => i.id !== n.id)].slice(0, 100));
        }
      },
    });
  }, [user, refresh]);

  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);

  const go = async (n: NotificationItem) => {
    if (!n.readAt) {
      setItems((l) => l.map((i) => (i.id === n.id ? { ...i, readAt: new Date().toISOString() } : i)));
      api.markNotificationRead(n.id).then((r) => setUnread(r.unread), () => undefined);
    }
    setOpen(false);
    try {
      const u = new URL(n.link, window.location.origin);
      navigate(u.pathname + u.search);
    } catch {
      // not a navigable link
    }
  };

  const togglePrefs = async () => {
    setShowPrefs((v) => !v);
    if (!prefs) api.notificationPreferences().then(setPrefs, (e) => setError(e.message));
  };
  const savePref = async (p: NotificationPreference, patch: { inApp?: boolean; email?: boolean }) => {
    setPrefs((l) => l && l.map((x) => (x.type === p.type ? { ...x, ...patch } : x)));
    api.setNotificationPreferences([{ type: p.type, ...patch }]).then(setPrefs, (e) => setError(e.message));
  };

  return (
    <div className="notif" ref={box}>
      <button
        className="notif-bell"
        aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}
        title="Notifications"
        onClick={() => {
          setOpen((o) => !o);
          if (!open) refresh();
        }}
      >
        🔔
        {unread > 0 && (
          <span className="notif-count" data-testid="notif-count">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div className="notif-panel" role="dialog" aria-label="Notifications">
          <div className="notif-head">
            <b>Notifications</b>
            <span className="spacer" />
            <button className="link" disabled={!unread} onClick={() => api.markAllNotificationsRead().then((r) => (setUnread(r.unread), refresh()), () => undefined)}>
              Mark all read
            </button>
            <button className="link" onClick={togglePrefs}>
              {showPrefs ? 'Back' : 'Settings'}
            </button>
          </div>
          {error && <div className="notif-empty">{error}</div>}
          {showPrefs ? (
            <div className="notif-prefs">
              <div className="notif-pref-row head">
                <span />
                <span>In-app</span>
                <span>Email</span>
              </div>
              {(prefs ?? []).map((p) => (
                <div key={p.type} className="notif-pref-row">
                  <span>{p.label}</span>
                  <input type="checkbox" aria-label={`${p.label}: in-app`} checked={p.inApp} onChange={(e) => savePref(p, { inApp: e.target.checked })} />
                  <input type="checkbox" aria-label={`${p.label}: email`} checked={p.email && p.emailable} disabled={!p.emailable} title={p.emailable ? undefined : 'These already send their own email'} onChange={(e) => savePref(p, { email: e.target.checked })} />
                </div>
              ))}
            </div>
          ) : (
            <>
              {inbox.length > 0 && (
                <div className="notif-inbox" data-testid="approval-inbox">
                  <div className="notif-section">Waiting for your approval</div>
                  <ul className="notif-list">
                    {inbox.map((a) => (
                      <li key={a.approvalId} className="notif-approval">
                        <span className="notif-text">
                          {a.canOpenSheet ? (
                            <span className="notif-title">
                              {a.rowLabel} in “{a.sheetName}”
                            </span>
                          ) : (
                            <span className="notif-title">Approval requested for a sheet you can’t open</span>
                          )}
                          {a.message && <span className="notif-body">{a.message}</span>}
                          <span className="notif-time">
                            from {a.requestedBy} · {relTime(a.createdAt)}
                          </span>
                          {!a.canOpenSheet && <span className="notif-body">Answer from the emailed link.</span>}
                        </span>
                        {a.canOpenSheet && (
                          <span className="notif-actions">
                            <button className="primary" onClick={() => decide(a, 'approved')}>
                              Approve
                            </button>
                            <button onClick={() => decide(a, 'declined')}>Decline</button>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {items.length === 0 && inbox.length === 0 ? (
                <div className="notif-empty">You’re all caught up.</div>
              ) : items.length > 0 ? (
                <ul className="notif-list">
              {items.map((n) => (
                <li key={n.id}>
                  <button className={`notif-item${n.readAt ? '' : ' unread'}`} onClick={() => go(n)}>
                    <span className="notif-icon">{ICON[n.type] ?? '•'}</span>
                    <span className="notif-text">
                      <span className="notif-title">{n.title}</span>
                      {n.body && <span className="notif-body">{n.body}</span>}
                      <span className="notif-time">{relTime(n.createdAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}
