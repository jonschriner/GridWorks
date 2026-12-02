import type { PresenceUser } from '@gridworks/shared';
import type { RealtimeStatus } from '../realtime/useSheetRealtime';

const initials = (s: string) =>
  s
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('');

const LABEL: Record<RealtimeStatus, string> = { connecting: 'Connecting…', live: 'Live', reconnecting: 'Reconnecting…', offline: 'Offline' };

/** Who else is viewing this sheet, plus the live-connection state. */
export function PresenceBar({ users, status }: { users: PresenceUser[]; status: RealtimeStatus }) {
  const byPerson = [...new Map(users.map((u) => [u.email, u])).values()];
  return (
    <span className="presence" data-testid="presence">
      <span className={`live-dot ${status}`} title={LABEL[status]} aria-label={`Real-time: ${LABEL[status]}`} />
      {byPerson.slice(0, 6).map((u) => (
        <span key={u.email} className="presence-avatar" style={{ background: u.color }} title={`${u.displayName} (${u.email}) is viewing this sheet`}>
          {initials(u.displayName || u.email)}
        </span>
      ))}
      {byPerson.length > 6 && <span className="presence-more">+{byPerson.length - 6}</span>}
    </span>
  );
}
