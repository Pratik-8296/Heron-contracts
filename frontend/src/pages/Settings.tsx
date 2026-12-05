import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { useMe, useRole } from '../lib/auth';
import { fmtDateTime, fmtRelative, ROLE_LABEL } from '../lib/format';
import type { Role } from '../lib/types';
import { Dialog, Empty, Field, PageHead, Spinner, useToast } from '../components/ui';

const TIMEZONES: string[] = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? ['UTC', 'Australia/Sydney', 'Europe/London'];

type Tab = 'profile' | 'organisation' | 'users' | 'api-keys' | 'webhooks';

export function SettingsPage() {
  const { isAdmin } = useRole();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || (isAdmin ? 'organisation' : 'profile');
  const tabs: [Tab, string][] = isAdmin
    ? [['organisation', 'Organisation'], ['users', 'Users'], ['api-keys', 'API keys'], ['webhooks', 'Webhooks'], ['profile', 'My profile']]
    : [['profile', 'My profile']];
  return (
    <div className="page">
      <PageHead title={isAdmin ? 'Settings' : 'Profile'} />
      <div className="tabs" role="tablist">
        {tabs.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`tab ${tab === k ? 'on' : ''}`} onClick={() => setParams({ tab: k })}>{l}</button>
        ))}
      </div>
      {tab === 'profile' && <Profile />}
      {isAdmin && tab === 'organisation' && <Organisation />}
      {isAdmin && tab === 'users' && <Users />}
      {isAdmin && tab === 'api-keys' && <ApiKeys />}
      {isAdmin && tab === 'webhooks' && <Webhooks />}
    </div>
  );
}

function useSaver() {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      toast(ok);
      return true;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, run, setError };
}

function Profile() {
  const { user } = useMe();
  const qc = useQueryClient();
  const s = useSaver();
  const [name, setName] = useState(user.name);
  const [tz, setTz] = useState(user.timezone);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  return (
    <form className="panel" style={{ maxWidth: 640 }} onSubmit={async (e) => {
      e.preventDefault();
      if (await s.run(() => api.patch('/me', { name, timezone: tz, ...(next ? { current_password: current, new_password: next } : {}) }), 'Profile saved')) {
        setCurrent(''); setNext('');
        qc.invalidateQueries({ queryKey: ['me'] });
      }
    }}>
      <div className="panel-head"><h2>{user.email}</h2><span className="tag">{ROLE_LABEL[user.role]}</span></div>
      <div className="panel-body form-grid">
        <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} required /></Field>
        <Field label="Your timezone" hint="Times like approvals and history are shown in it. Contract dates are calendar dates and never shift.">
          <select className="select" value={tz} onChange={(e) => setTz(e.target.value)}>{TIMEZONES.map((t) => <option key={t}>{t}</option>)}</select>
        </Field>
        <Field label="Current password"><input className="input" type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" /></Field>
        <Field label="New password" hint="At least 10 characters. Leave empty to keep it."><input className="input" type="password" value={next} onChange={(e) => setNext(e.target.value)} minLength={10} autoComplete="new-password" /></Field>
        {s.error && <p className="error-text span-2">{s.error}</p>}
        <div className="span-2"><button className="btn primary" disabled={s.busy}>Save</button></div>
      </div>
    </form>
  );
}

function Organisation() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['settings'], queryFn: () => api.get<{ organisation: { name: string; timezone: string; default_notice_months: number; version: number } }>('/settings').then((r) => r.organisation) });
  if (!q.data) return <Spinner />;
  return <OrgForm key={q.data.version} org={q.data} onSaved={() => { qc.invalidateQueries({ queryKey: ['settings'] }); qc.invalidateQueries({ queryKey: ['me'] }); }} />;
}

function OrgForm({ org, onSaved }: { org: { name: string; timezone: string; default_notice_months: number; version: number }; onSaved: () => void }) {
  const s = useSaver();
  const [name, setName] = useState(org.name);
  const [tz, setTz] = useState(org.timezone);
  const [notice, setNotice] = useState(String(org.default_notice_months));
  async function save(e: FormEvent) {
    e.preventDefault();
    const ok = await s.run(() => api.patch('/settings', { version: org.version, name, timezone: tz, default_notice_months: Number(notice) }), 'Organisation settings saved');
    if (ok) onSaved();
  }
  return (
    <form className="panel" style={{ maxWidth: 640 }} onSubmit={save}>
      <div className="panel-head"><h2>Organisation</h2></div>
      <div className="panel-body form-grid">
        <Field label="Name" className="span-2"><input className="input" value={name} onChange={(e) => setName(e.target.value)} required /></Field>
        <Field label="Timezone" hint="Decides “today” for notice deadlines and the daily check.">
          <select className="select" value={tz} onChange={(e) => setTz(e.target.value)}>{TIMEZONES.map((t) => <option key={t}>{t}</option>)}</select>
        </Field>
        <Field label="Default notice period (months)" hint="Used by contracts that don't state their own. Changing it recalculates their notice deadlines.">
          <input className="input num" type="number" min={0} max={36} value={notice} onChange={(e) => setNotice(e.target.value)} required />
        </Field>
        {s.error && <p className="error-text span-2">{s.error}</p>}
        <div className="span-2"><button className="btn primary" disabled={s.busy}>Save</button></div>
      </div>
    </form>
  );
}

interface UserRow { id: number; email: string; name: string; role: Role; timezone: string; active: number; created_at: string }

function Users() {
  const qc = useQueryClient();
  const me = useMe().user;
  const q = useQuery({ queryKey: ['users'], queryFn: () => api.get<{ users: UserRow[] }>('/users').then((r) => r.users) });
  const [adding, setAdding] = useState(false);
  const s = useSaver();
  const reload = () => { qc.invalidateQueries({ queryKey: ['users'] }); qc.invalidateQueries({ queryKey: ['directory'] }); };
  return (
    <section className="panel">
      <div className="panel-head"><h2>Users</h2><button className="btn primary sm" onClick={() => setAdding(true)}>Add user</button></div>
      {s.error && <div className="panel-body"><div className="callout brick">{s.error}</div></div>}
      <table className="ledger">
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Timezone</th><th /></tr></thead>
        <tbody>
          {q.data?.map((u) => (
            <tr key={u.id} style={{ opacity: u.active ? 1 : 0.5 }}>
              <td>{u.name}{u.id === me.id && <span className="muted small"> (you)</span>}</td>
              <td className="mono">{u.email}</td>
              <td>
                <select className="select" style={{ height: 28, width: 170 }} value={u.role} disabled={u.id === me.id} onChange={(e) => s.run(() => api.patch(`/users/${u.id}`, { role: e.target.value }), 'Role changed').then(reload)}>
                  {(['owner', 'reviewer', 'admin'] as Role[]).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
                </select>
              </td>
              <td className="small ink-2">{u.timezone}</td>
              <td className="r">
                {u.id !== me.id && <button className="btn sm ghost" onClick={() => s.run(() => api.patch(`/users/${u.id}`, { active: !u.active }), u.active ? 'User deactivated' : 'User reactivated').then(reload)}>{u.active ? 'Deactivate' : 'Reactivate'}</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <AddUser open={adding} onClose={() => setAdding(false)} onDone={() => { setAdding(false); reload(); }} />
    </section>
  );
}

function AddUser({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const s = useSaver();
  const [f, setF] = useState({ name: '', email: '', role: 'owner' as Role, timezone: 'UTC', password: '' });
  return (
    <Dialog open={open} onClose={onClose} title="Add a user" footer={<><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" form="add-user" disabled={s.busy}>Add user</button></>}>
      <form id="add-user" className="form-grid" onSubmit={async (e) => { e.preventDefault(); if (await s.run(() => api.post('/users', f), 'User added')) onDone(); }}>
        <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></Field>
        <Field label="Email"><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required /></Field>
        <Field label="Role"><select className="select" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as Role })}>{(['owner', 'reviewer', 'admin'] as Role[]).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></Field>
        <Field label="Timezone"><select className="select" value={f.timezone} onChange={(e) => setF({ ...f, timezone: e.target.value })}>{TIMEZONES.map((t) => <option key={t}>{t}</option>)}</select></Field>
        <Field label="Initial password" className="span-2" hint="At least 10 characters. Share it securely."><input className="input" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} minLength={10} required /></Field>
        {s.error && <p className="error-text span-2">{s.error}</p>}
      </form>
    </Dialog>
  );
}

interface KeyRow { id: number; name: string; key_prefix: string; access: 'read' | 'read_write'; rate_limit_per_minute: number; created_at: string; last_used_at: string | null; revoked_at: string | null; created_by_name: string }

function ApiKeys() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['api-keys'], queryFn: () => api.get<{ api_keys: KeyRow[]; default_rate_limit_per_minute: number }>('/admin/api-keys') });
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<KeyRow | null>(null);
  const s = useSaver();
  const [f, setF] = useState({ name: '', access: 'read' as 'read' | 'read_write', rate: '' });
  const reload = () => qc.invalidateQueries({ queryKey: ['api-keys'] });
  return (
    <section className="panel">
      <div className="panel-head">
        <div><h2>API keys</h2><div className="small muted">For partner systems such as procurement and e-signing tools. See the <a href="/api/docs" target="_blank" rel="noreferrer">API documentation</a>.</div></div>
        <button className="btn primary sm" onClick={() => { setSecret(null); setCreating(true); }}>Create key</button>
      </div>
      {q.isLoading ? <div className="empty"><Spinner /></div> : !q.data?.api_keys.length ? <Empty title="No API keys" /> : (
        <table className="ledger">
          <thead><tr><th>Name</th><th>Key</th><th>Access</th><th className="r">Limit / min</th><th>Last used</th><th /></tr></thead>
          <tbody>
            {q.data.api_keys.map((k) => (
              <tr key={k.id} style={{ opacity: k.revoked_at ? 0.5 : 1 }}>
                <td>{k.name}<div className="small muted">by {k.created_by_name}, {fmtDateTime(k.created_at)}</div></td>
                <td className="mono">{k.key_prefix}_…</td>
                <td>{k.access === 'read' ? <span className="tag">Read only</span> : <span className="tag ochre">Read & write</span>}</td>
                <td className="r num">{k.rate_limit_per_minute}</td>
                <td className="small ink-2">{k.revoked_at ? `Revoked ${fmtRelative(k.revoked_at)}` : k.last_used_at ? fmtRelative(k.last_used_at) : 'Never'}</td>
                <td className="r">{!k.revoked_at && <button className="btn sm danger" onClick={() => setRevoking(k)}>Revoke</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Dialog
        open={creating}
        onClose={() => { setCreating(false); setSecret(null); setF({ name: '', access: 'read', rate: '' }); }}
        title={secret ? 'Copy your new key' : 'Create an API key'}
        description={secret ? 'This is the only time the key is shown. Store it in the partner system now.' : undefined}
        footer={secret ? <button className="btn primary" onClick={() => { setCreating(false); setSecret(null); }}>Done</button> : <><button className="btn ghost" onClick={() => setCreating(false)}>Cancel</button><button className="btn primary" form="new-key" disabled={s.busy}>Create key</button></>}
      >
        {secret ? (
          <div className="stack">
            <div className="secret">{secret}</div>
            <button className="btn sm" onClick={() => navigator.clipboard?.writeText(secret)}>Copy to clipboard</button>
          </div>
        ) : (
          <form id="new-key" className="form-grid" onSubmit={async (e) => {
            e.preventDefault();
            await s.run(async () => {
              const r = await api.post<{ key: string }>('/admin/api-keys', { name: f.name, access: f.access, rate_limit_per_minute: f.rate ? Number(f.rate) : undefined });
              setSecret(r.key);
              reload();
            }, 'API key created');
          }}>
            <Field label="Name" className="span-2" hint="Which system uses it, e.g. “Procurement (Coupa)”."><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></Field>
            <Field label="Access">
              <select className="select" value={f.access} onChange={(e) => setF({ ...f, access: e.target.value as 'read' | 'read_write' })}>
                <option value="read">Read only</option>
                <option value="read_write">Read & write</option>
              </select>
            </Field>
            <Field label="Requests per minute" hint={`Default ${q.data?.default_rate_limit_per_minute ?? 120}.`}><input className="input num" type="number" min={1} max={10000} value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} /></Field>
            {s.error && <p className="error-text span-2">{s.error}</p>}
          </form>
        )}
      </Dialog>
      <Dialog open={!!revoking} onClose={() => setRevoking(null)} title={`Revoke “${revoking?.name}”?`} description="Requests using this key will be refused immediately. This cannot be undone."
        footer={<><button className="btn ghost" onClick={() => setRevoking(null)}>Cancel</button><button className="btn danger" onClick={() => s.run(() => api.post(`/admin/api-keys/${revoking!.id}/revoke`), 'Key revoked').then(() => { setRevoking(null); reload(); })}>Revoke key</button></>} />
    </section>
  );
}

interface Hook { id: number; url: string; description: string | null; events: string[] | string; enabled: boolean; failed_count: number; last_delivery_at: string | null; secret_hint: string }
interface Delivery { id: number; event: string; status: 'pending' | 'succeeded' | 'failed'; attempts: number; response_status: number | null; last_error: string | null; created_at: string; last_attempt_at: string | null; payload: unknown }

function Webhooks() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['webhooks'], queryFn: () => api.get<{ webhooks: Hook[]; events: string[] }>('/admin/webhooks') });
  const [edit, setEdit] = useState<Hook | 'new' | null>(null);
  const [logFor, setLogFor] = useState<Hook | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const toast = useToast();
  const reload = () => qc.invalidateQueries({ queryKey: ['webhooks'] });
  const events = (h: Hook) => (typeof h.events === 'string' ? (JSON.parse(h.events) as string[]) : h.events);
  return (
    <div className="stack">
      <section className="panel">
        <div className="panel-head">
          <div><h2>Webhooks</h2><div className="small muted">We POST JSON to these URLs, signed with HMAC-SHA256 in the <code>X-Heron-Signature</code> header, and retry failures with backoff.</div></div>
          <button className="btn primary sm" onClick={() => setEdit('new')}>Add webhook</button>
        </div>
        {q.isLoading ? <div className="empty"><Spinner /></div> : !q.data?.webhooks.length ? <Empty title="No webhooks">Add one to notify a procurement system when contracts change.</Empty> : (
          <table className="ledger">
            <thead><tr><th>URL</th><th>Events</th><th>Status</th><th>Last delivery</th><th /></tr></thead>
            <tbody>
              {q.data.webhooks.map((h) => (
                <tr key={h.id}>
                  <td className="mono" style={{ wordBreak: 'break-all', maxWidth: 360 }}>{h.url}{h.description && <div className="small muted" style={{ fontFamily: 'var(--sans)' }}>{h.description}</div>}</td>
                  <td className="small">{events(h).map((e) => <div key={e} className="mono">{e}</div>)}</td>
                  <td>{h.enabled ? <span className="tag green">On</span> : <span className="tag">Off</span>}{h.failed_count > 0 && <div className="small" style={{ color: 'var(--brick)', marginTop: 4 }}>{h.failed_count} failed</div>}</td>
                  <td className="small ink-2">{h.last_delivery_at ? fmtRelative(h.last_delivery_at) : 'Never'}</td>
                  <td className="r">
                    <div className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>
                      <button className="btn sm ghost" onClick={() => api.post(`/admin/webhooks/${h.id}/test`).then(() => { toast('Test delivery queued'); setLogFor(h); }, () => toast('Could not send', 'error'))}>Send test</button>
                      <button className="btn sm ghost" onClick={() => setLogFor(h)}>Deliveries</button>
                      <button className="btn sm" onClick={() => setEdit(h)}>Edit</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {logFor && <DeliveryLog hook={logFor} onClose={() => setLogFor(null)} />}
      {edit && <WebhookDialog key={edit === 'new' ? 'new' : edit.id} hook={edit === 'new' ? null : { ...edit, events: events(edit) }} allEvents={q.data?.events ?? []} onClose={() => setEdit(null)} onSaved={(s) => { setEdit(null); reload(); if (s) setSecret(s); }} />}
      <Dialog open={!!secret} onClose={() => setSecret(null)} title="Signing secret" description="Use it to verify the X-Heron-Signature header. Shown once." footer={<button className="btn primary" onClick={() => setSecret(null)}>Done</button>}>
        <div className="secret">{secret}</div>
      </Dialog>
    </div>
  );
}

function WebhookDialog({ hook, allEvents, onClose, onSaved }: { hook: (Omit<Hook, 'events'> & { events: string[] }) | null; allEvents: string[]; onClose: () => void; onSaved: (secret?: string) => void }) {
  const s = useSaver();
  const [url, setUrl] = useState(hook?.url ?? '');
  const [description, setDescription] = useState(hook?.description ?? '');
  const [events, setEvents] = useState<string[]>(hook?.events ?? [...allEvents]);
  const [enabled, setEnabled] = useState(hook?.enabled ?? true);
  const body = { url, description: description || null, events, enabled };
  return (
    <Dialog open onClose={onClose} title={hook ? 'Edit webhook' : 'Add a webhook'}
      footer={<>
        {hook && <button className="btn ghost" style={{ marginRight: 'auto', color: 'var(--brick)' }} onClick={() => s.run(() => api.del(`/admin/webhooks/${hook.id}`), 'Webhook deleted').then((ok) => ok && onSaved())}>Delete</button>}
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!url || !events.length || s.busy} onClick={async () => {
          if (hook) { if (await s.run(() => api.put(`/admin/webhooks/${hook.id}`, body), 'Webhook saved')) onSaved(); }
          else { let secret = ''; if (await s.run(async () => { secret = (await api.post<{ secret: string }>('/admin/webhooks', body)).secret; }, 'Webhook added')) onSaved(secret); }
        }}>Save</button>
      </>}>
      <div className="stack">
        <Field label="URL"><input className="input" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://procurement.example.com/hooks/heron" required /></Field>
        <Field label="Description (optional)"><input className="input" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
        <div className="stack-sm">
          <span className="eyebrow">Events</span>
          {allEvents.map((e) => (
            <label key={e} className="check"><input type="checkbox" checked={events.includes(e)} onChange={(x) => setEvents(x.target.checked ? [...events, e] : events.filter((y) => y !== e))} /><span className="mono">{e}</span></label>
          ))}
        </div>
        <label className="check"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled</label>
        {s.error && <p className="error-text">{s.error}</p>}
      </div>
    </Dialog>
  );
}

function DeliveryLog({ hook, onClose }: { hook: Hook; onClose: () => void }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['deliveries', hook.id], queryFn: () => api.get<{ deliveries: Delivery[] }>(`/admin/webhooks/${hook.id}/deliveries?page_size=50`).then((r) => r.deliveries), refetchInterval: 3000 });
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section className="panel">
      <div className="panel-head"><div><h3>Deliveries</h3><div className="small muted mono">{hook.url}</div></div><button className="btn sm ghost" onClick={onClose}>Close</button></div>
      {!q.data?.length ? <div className="panel-body small muted">No deliveries yet.</div> : (
        <table className="ledger">
          <thead><tr><th>When</th><th>Event</th><th>Result</th><th className="r">Attempts</th><th /></tr></thead>
          <tbody>
            {q.data.map((d) => (
              <>
                <tr key={d.id}>
                  <td className="num">{fmtDateTime(d.created_at)}</td>
                  <td className="mono">{d.event}</td>
                  <td>
                    {d.status === 'succeeded' ? <span className="tag green">{d.response_status} OK</span> : d.status === 'failed' ? <span className="tag brick">Failed</span> : <span className="tag">Pending</span>}
                    {d.last_error && <div className="small" style={{ color: 'var(--brick)' }}>{d.last_error}</div>}
                  </td>
                  <td className="r num">{d.attempts}</td>
                  <td className="r">
                    <div className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>
                      <button className="btn sm ghost" onClick={() => setOpen(open === d.id ? null : d.id)}>Payload</button>
                      <button className="btn sm" onClick={() => api.post(`/admin/webhook-deliveries/${d.id}/redeliver`).then(() => { toast('Delivery queued again'); q.refetch(); })}>Send again</button>
                    </div>
                  </td>
                </tr>
                {open === d.id && <tr key={`${d.id}-p`}><td colSpan={5}><pre className="code" style={{ maxHeight: 260, margin: 0 }}>{JSON.stringify(typeof d.payload === 'string' ? JSON.parse(d.payload) : d.payload, null, 2)}</pre></td></tr>}
              </>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
