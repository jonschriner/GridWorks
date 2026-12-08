import { useEffect, useState } from 'react';
import { DEFAULT_TOKEN_DAYS, MAX_TOKEN_DAYS, type ApiTokenInfo, type NewApiToken, type NewWebhook, type TokenScope, type WebhookDelivery, type WebhookInfo, type Workspace } from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote } from '../components/Modal';
import { relTime } from '../format';

const tokenState = (t: ApiTokenInfo) => (t.revokedAt ? 'revoked' : Date.parse(t.expiresAt) <= Date.now() ? 'expired' : 'active');

/** Personal API tokens, webhooks and the Power Automate connector: how other tools read and react to GridWorks. */
export function ApiAccessPage({ isAdmin }: { isAdmin: boolean }) {
  const [tokens, setTokens] = useState<ApiTokenInfo[] | null>(null);
  const [hooks, setHooks] = useState<WebhookInfo[] | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [all, setAll] = useState<ApiTokenInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<NewApiToken | null>(null);
  const [freshSecret, setFreshSecret] = useState<NewWebhook | null>(null);
  const [name, setName] = useState('');
  const [scope, setScope] = useState<TokenScope>('read');
  const [days, setDays] = useState(String(DEFAULT_TOKEN_DAYS));
  const [hookSheet, setHookSheet] = useState('');
  const [hookUrl, setHookUrl] = useState('');
  const [hookName, setHookName] = useState('');
  const [log, setLog] = useState<{ id: string; items: WebhookDelivery[] } | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = () => {
    api.tokens().then(setTokens, (e) => setError(e.message));
    api.myWebhooks().then(setHooks, (e) => setError(e.message));
    if (isAdmin) api.adminTokens().then(setAll, () => undefined);
  };
  useEffect(() => {
    load();
    api.workspaces().then(setWorkspaces, () => undefined);
  }, []);

  const guard = async (fn: () => Promise<unknown>) => {
    setError(null);
    setNote(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const sheets = workspaces.flatMap((w) => w.sheets.map((s) => ({ id: s.id, label: `${w.name} / ${s.name}` })));
  const connectorUrl = `${window.location.origin}/api/public/connector/swagger.json`;

  return (
    <div className="home api-access">
      <div className="home-head">
        <h1>API access</h1>
      </div>
      <p className="muted">
        Use these to let scripts and Power Automate read and change sheets as you, or to be told when a sheet changes. Everything you can do through them is limited to what you can already do here.
      </p>
      <ErrorNote error={error} />
      {note && <div className="ok-note">{note}</div>}

      <section>
        <h2>Personal API tokens</h2>
        {fresh && (
          <div className="ok-note token-once" role="alert">
            <strong>Copy your token now. It is shown only once.</strong>
            <code className="token-value">{fresh.token}</code>
            <button
              onClick={() => {
                void navigator.clipboard?.writeText(fresh.token);
                setNote('Token copied.');
              }}
            >
              Copy
            </button>
            <button className="link" onClick={() => setFresh(null)}>
              I have saved it
            </button>
            <div className="muted">
              Send it as <code>Authorization: Bearer {fresh.prefix}…</code>
            </div>
          </div>
        )}
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void guard(async () => {
              setFresh(await api.createToken({ name: name.trim(), scope, expiresInDays: Number(days) }));
              setName('');
            });
          }}
        >
          <input placeholder="What is it for? (e.g. Power Automate)" value={name} onChange={(e) => setName(e.target.value)} aria-label="Token name" maxLength={100} />
          <select value={scope} onChange={(e) => setScope(e.target.value as TokenScope)} aria-label="Token access">
            <option value="read">Read only</option>
            <option value="write">Read and write</option>
          </select>
          <label className="inline">
            Lasts <input className="days" type="number" min={1} max={MAX_TOKEN_DAYS} value={days} onChange={(e) => setDays(e.target.value)} aria-label="Token lifetime in days" /> days
          </label>
          <button className="primary" type="submit" disabled={!name.trim()}>
            Create token
          </button>
        </form>
        <table className="plain">
          <thead>
            <tr>
              <th>Name</th>
              <th>Starts with</th>
              <th>Access</th>
              <th>Expires</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tokens?.map((t) => (
              <tr key={t.id} className={tokenState(t) === 'active' ? '' : 'muted'}>
                <td>{t.name}</td>
                <td>
                  <code>{t.prefix}…</code>
                </td>
                <td>{t.scope === 'write' ? 'Read and write' : 'Read only'}</td>
                <td>{tokenState(t) === 'active' ? new Date(t.expiresAt).toLocaleDateString() : tokenState(t)}</td>
                <td>{t.lastUsedAt ? relTime(t.lastUsedAt) : 'never'}</td>
                <td>
                  {tokenState(t) === 'active' && (
                    <button
                      className="danger"
                      onClick={() => {
                        if (confirm(`Revoke "${t.name}"? Anything using it stops working immediately.`)) void guard(() => api.revokeToken(t.id));
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {tokens?.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  No tokens yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>

      <section>
        <h2>Webhooks</h2>
        <p className="muted">A webhook tells another system that a sheet changed. It sends what changed and who changed it, never the cell values, and is signed so the receiver can check it came from here.</p>
        {freshSecret && (
          <div className="ok-note token-once" role="alert">
            <strong>Signing secret for “{freshSecret.name}”. It is shown only once.</strong>
            <code className="token-value">{freshSecret.secret}</code>
            <button className="link" onClick={() => setFreshSecret(null)}>
              I have saved it
            </button>
          </div>
        )}
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void guard(async () => {
              setFreshSecret(await api.createWebhook(hookSheet, { name: hookName.trim() || undefined, callbackUrl: hookUrl.trim() }));
              setHookUrl('');
              setHookName('');
            });
          }}
        >
          <select value={hookSheet} onChange={(e) => setHookSheet(e.target.value)} aria-label="Webhook sheet">
            <option value="">Choose a sheet…</option>
            {sheets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
          <input placeholder="https://example.com/hook" value={hookUrl} onChange={(e) => setHookUrl(e.target.value)} aria-label="Webhook URL" />
          <input placeholder="Name (optional)" value={hookName} onChange={(e) => setHookName(e.target.value)} aria-label="Webhook name" maxLength={100} />
          <button className="primary" type="submit" disabled={!hookSheet || !hookUrl.trim()}>
            Add webhook
          </button>
        </form>
        <table className="plain">
          <thead>
            <tr>
              <th>Sheet</th>
              <th>Sends to</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {hooks?.map((h) => (
              <tr key={h.id}>
                <td>{h.sheetName ?? h.sheetId}</td>
                <td title={h.callbackUrl}>
                  {h.name}
                  <div className="muted small">{h.callbackUrl}</div>
                </td>
                <td>
                  {h.enabled ? (h.failureStreak ? `Working, ${h.failureStreak} recent failure${h.failureStreak === 1 ? '' : 's'}` : 'Working') : `Off: ${h.disabledReason ?? ''}`}
                  {h.lastSuccessAt && <div className="muted small">Last delivered {relTime(h.lastSuccessAt)}</div>}
                </td>
                <td className="actions">
                  <button
                    onClick={() =>
                      void guard(async () => {
                        const r = await api.testWebhook(h.id);
                        setNote(r.ok ? `The receiver answered ${r.statusCode}.` : `The test failed: ${r.error ?? 'no answer'}`);
                      })
                    }
                  >
                    Send test
                  </button>
                  <button onClick={() => void guard(async () => setLog({ id: h.id, items: await api.webhookDeliveries(h.id) }))}>Log</button>
                  <button onClick={() => void guard(() => api.updateWebhook(h.id, { enabled: !h.enabled }))}>{h.enabled ? 'Turn off' : 'Turn on'}</button>
                  <button
                    onClick={() => {
                      if (confirm('Make a new signing secret? The old one stops working.')) void guard(async () => setFreshSecret(await api.rotateWebhookSecret(h.id)));
                    }}
                  >
                    New secret
                  </button>
                  <button
                    className="danger"
                    onClick={() => {
                      if (confirm(`Delete the webhook "${h.name}"?`)) void guard(() => api.deleteWebhook(h.id));
                    }}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
            {hooks?.length === 0 && (
              <tr>
                <td colSpan={4} className="muted">
                  No webhooks yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {log && (
          <div className="delivery-log">
            <h3>
              Recent deliveries <button className="link" onClick={() => setLog(null)}>close</button>
            </h3>
            <ul>
              {log.items.map((d) => (
                <li key={d.id} className={d.ok ? '' : 'bad'}>
                  {relTime(d.createdAt)} · {d.ok ? 'delivered' : 'failed'}
                  {d.statusCode ? ` (${d.statusCode})` : ''} · attempt {d.attempt} · {d.eventCount} event{d.eventCount === 1 ? '' : 's'}
                  {d.error ? ` · ${d.error}` : ''}
                </li>
              ))}
              {log.items.length === 0 && <li className="muted">Nothing sent yet.</li>}
            </ul>
          </div>
        )}
      </section>

      <section>
        <h2>Power Automate</h2>
        <ol>
          <li>In Power Automate choose Data → Custom connectors → New → Import an OpenAPI file, and enter this address:</li>
        </ol>
        <p>
          <code className="token-value">{connectorUrl}</code>
        </p>
        <ol start={2}>
          <li>
            Choose API key authentication and give it the header name <code>Authorization</code>.
          </li>
          <li>
            When you make a connection, enter <code>Bearer </code> followed by a token from above (a read and write token if flows will change sheets).
          </li>
        </ol>
        <p className="muted">
          The connector can list sheets and columns, list, add, change and delete rows using column names, and start a flow when a sheet changes.
        </p>
      </section>

      {isAdmin && (
        <section>
          <h2>All tokens (administrators)</h2>
          <table className="plain">
            <thead>
              <tr>
                <th>Person</th>
                <th>Name</th>
                <th>Access</th>
                <th>Last used</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {all?.map((t) => (
                <tr key={t.id} className={tokenState(t) === 'active' ? '' : 'muted'}>
                  <td>{t.email}</td>
                  <td>
                    {t.name} <code>{t.prefix}…</code>
                  </td>
                  <td>{t.scope}</td>
                  <td>{t.lastUsedAt ? relTime(t.lastUsedAt) : 'never'}</td>
                  <td>
                    {tokenState(t) === 'active' && (
                      <button
                        className="danger"
                        onClick={() => {
                          if (confirm(`Revoke ${t.email}'s token "${t.name}"?`)) void guard(() => api.adminRevokeToken(t.id));
                        }}
                      >
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
