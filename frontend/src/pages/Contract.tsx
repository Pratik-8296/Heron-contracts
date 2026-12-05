import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { useDirectory, useMe } from '../lib/auth';
import {
  bytes,
  CATEGORIES,
  CATEGORY_LABEL,
  daysBetween,
  fmtDate,
  fmtDateTime,
  fmtMoney,
  inDays,
  PRIORITY_LABEL,
  ROLE_LABEL,
} from '../lib/format';
import { usePresence, useSocketEvent, type ContractChanged } from '../lib/socket';
import type { AuditEvent, ContractResponse, Counterparty, Review } from '../lib/types';
import { Avatar, ChangeList, Confidence, Empty, Field, Spinner, StatusPill, useToast } from '../components/ui';
import { ConfirmDialog, DecisionDialog, ReassignDialog, RevisionDialog, SignDialog } from '../components/ContractDialogs';

type DialogKind = 'approve' | 'negotiate' | 'reject' | 'sign' | 'notice' | 'renew' | 'revision' | 'reassign' | 'submit' | null;

export function ContractPage() {
  const id = Number(useParams().id);
  const { user } = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [reassignFrom, setReassignFrom] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [staleBy, setStaleBy] = useState<string | null>(null);
  const [tab, setTab] = useState<'history' | 'documents' | 'comments'>('documents');

  const q = useQuery({ queryKey: ['contract', id], queryFn: () => api.get<ContractResponse>(`/contracts/${id}`), retry: false });
  const viewers = usePresence(id).filter((v) => v.userId !== user.id);

  useSocketEvent<ContractChanged>('contract:changed', (e) => {
    if (e.contractId !== id) return;
    if (e.kind === 'comment') {
      qc.invalidateQueries({ queryKey: ['contract', id, 'comments'] });
      return;
    }
    qc.invalidateQueries({ queryKey: ['contract', id, 'history'] });
    if (editing && q.data && e.version > q.data.contract.version) {
      // Don't yank the form away from someone typing; tell them instead.
      setStaleBy(e.by);
    } else {
      qc.invalidateQueries({ queryKey: ['contract', id] });
    }
  });

  const refresh = () => {
    setStaleBy(null);
    qc.invalidateQueries({ queryKey: ['contract', id] });
    qc.invalidateQueries({ queryKey: ['contracts'] });
  };
  const done = (msg: string) => {
    setDialog(null);
    toast(msg);
    refresh();
  };

  if (q.isLoading) return <div className="page"><Spinner /></div>;
  if (q.error || !q.data) {
    return (
      <div className="page">
        <Empty title="Contract not found">It may not exist, or you may not have access to it. <Link to="/contracts">Back to contracts</Link></Empty>
      </div>
    );
  }
  const data = q.data;
  const c = data.contract;
  const p = data.permissions;
  const reading = c.processing_status === 'pending' || c.processing_status === 'processing';

  async function submit() {
    try {
      const r = await api.post<{ status: string }>(`/contracts/${id}/submit`, { version: c.version });
      toast(r.status === 'rejected' ? 'An approval rule rejected this contract automatically.' : 'Submitted for legal review');
      refresh();
    } catch (err) {
      if (err instanceof ApiError && err.isStale) setStaleBy('someone else');
      else toast(err instanceof ApiError ? err.message : 'Could not submit', 'error');
    }
  }

  return (
    <div className="page">
      <header className="detail-head">
        <div>
          <div className="crumbs">
            <Link to="/contracts">Contracts</Link> / <span className="mono">#{c.id}</span>
            {c.external_ref && <span className="mono"> · ref {c.external_ref}</span>}
          </div>
          <h1>{c.title ?? <span className="muted">Untitled contract</span>}</h1>
          <div className="meta">
            <StatusPill status={c.status} large />
            <span>{c.counterparty?.name ?? <span className="muted">No counterparty linked</span>}</span>
            <span className="sep" />
            <span>Owner: {data.owner.id === user.id ? 'you' : data.owner.name}</span>
            {c.category && (
              <>
                <span className="sep" />
                <span>{CATEGORY_LABEL[c.category]}</span>
              </>
            )}
          </div>
        </div>
        <div className="stack-sm" style={{ textAlign: 'right' }}>
          <Actions data={data} onSubmit={submit} open={setDialog} editing={editing} />
          {viewers.length > 0 && (
            <div className="viewers" style={{ justifyContent: 'flex-end' }}>
              <span className="live-dot" />
              <span className="stack">{viewers.map((v) => <Avatar key={v.userId} id={v.userId} name={v.name} small />)}</span>
              <span>{viewers.length === 1 ? `${viewers[0]!.name} is` : `${viewers.length} others are`} also viewing</span>
            </div>
          )}
        </div>
      </header>

      {staleBy && (
        <div className="banner" role="alert">
          <span><b>{staleBy}</b> changed this contract after you opened it. Your unsaved edits were not applied. Reload to see the latest version.</span>
          <button className="btn sm" onClick={() => { setEditing(false); refresh(); }}>Reload</button>
        </div>
      )}

      <StatusCallouts data={data} reading={reading} onRetry={async () => { await api.post(`/contracts/${id}/retry-processing`); refresh(); }} />

      <div className="detail-grid">
        <div className="stack">
          <TermsPanel data={data} editing={editing} setEditing={setEditing} onSaved={() => { toast('Changes saved'); refresh(); }} onStale={(who) => setStaleBy(who)} />

          <section className="panel">
            <div className="tabs" style={{ padding: '0 10px', marginBottom: 0 }} role="tablist">
              {(['documents', 'history', 'comments'] as const).map((t) => (
                <button key={t} role="tab" aria-selected={tab === t} className={`tab ${tab === t ? 'on' : ''}`} onClick={() => setTab(t)}>
                  {t === 'documents' ? `Documents (${data.documents.length})` : t === 'history' ? 'History' : 'Comments'}
                </button>
              ))}
            </div>
            {tab === 'documents' && <Documents data={data} />}
            {tab === 'history' && <History id={id} />}
            {tab === 'comments' && <Comments id={id} ownerId={data.owner.id} />}
          </section>
        </div>

        <aside className="rail">
          <KeyDates data={data} />
          <Approvals data={data} onReassign={(from) => { setReassignFrom(from); setDialog('reassign'); }} />
          {data.renewals.length > 0 && <Renewals data={data} />}
        </aside>
      </div>

      <DecisionDialog id={id} kind={dialog === 'approve' || dialog === 'negotiate' || dialog === 'reject' ? dialog : null} onClose={() => setDialog(null)} onDone={done} />
      {p.sign && <SignDialog data={data} open={dialog === 'sign'} onClose={() => setDialog(null)} onDone={done} />}
      <RevisionDialog id={id} open={dialog === 'revision'} onClose={() => setDialog(null)} onDone={done} />
      {p.reassign && <ReassignDialog data={data} from={reassignFrom} open={dialog === 'reassign'} onClose={() => setDialog(null)} onDone={done} />}
      <ConfirmDialog
        open={dialog === 'notice'}
        onClose={() => setDialog(null)}
        title="Give notice to end this contract"
        description={<>The contract stays in force until its end date, <b>{fmtDate(c.end_date)}</b>, and then ends. {c.auto_renew ? 'It will not renew automatically.' : ''} This cannot be undone here.</>}
        button="Give notice"
        danger
        action={() => api.post(`/contracts/${id}/notice`)}
        onDone={done}
        doneMessage="Notice given"
      />
      <ConfirmDialog
        open={dialog === 'renew'}
        onClose={() => setDialog(null)}
        title="Renew this contract"
        description={<>The end date moves from <b>{fmtDate(c.end_date)}</b> forward by {c.renewal_term_months ?? c.term_months} months, and the notice deadline moves with it.</>}
        button="Renew"
        action={() => api.post(`/contracts/${id}/renew`)}
        onDone={done}
        doneMessage="Contract renewed"
      />
    </div>
  );
}

function Actions({ data, onSubmit, open, editing }: { data: ContractResponse; onSubmit: () => void; open: (k: DialogKind) => void; editing: boolean }) {
  const p = data.permissions;
  const c = data.contract;
  const buttons = [];
  if (p.decide) {
    buttons.push(
      <button key="neg" className="btn" onClick={() => open('negotiate')}>Send back</button>,
      <button key="rej" className="btn danger" onClick={() => open('reject')}>Reject</button>,
      <button key="app" className="btn primary" onClick={() => open('approve')}>Approve</button>,
    );
  }
  if (p.upload_version && c.status === 'negotiation') buttons.push(<button key="rev" className="btn" onClick={() => open('revision')}>Upload revised version</button>);
  if (p.submit && !editing) buttons.push(<button key="sub" className="btn primary" onClick={onSubmit}>{c.status === 'negotiation' ? 'Submit again' : 'Submit for legal review'}</button>);
  if (p.sign) buttons.push(<button key="sign" className="btn primary" onClick={() => open('sign')}>Record signing</button>);
  if (p.renew) buttons.push(<button key="renew" className="btn" onClick={() => open('renew')}>Renew</button>);
  if (p.give_notice) buttons.push(<button key="notice" className="btn danger" onClick={() => open('notice')}>Give notice</button>);
  if (!buttons.length) return null;
  return <div className="row" style={{ justifyContent: 'flex-end' }}>{buttons}</div>;
}

function StatusCallouts({ data, reading, onRetry }: { data: ContractResponse; reading: boolean; onRetry: () => void }) {
  const c = data.contract;
  const open = data.reviews.find((r) => r.status === 'open');
  const out = [];
  if (reading) out.push(<div key="r" className="callout"><span className="processing"><Spinner /> Reading the document. Values will appear here in a moment.</span></div>);
  if (c.processing_status === 'failed')
    out.push(
      <div key="f" className="callout brick">
        <div className="row between">
          <span><b>We couldn't read this PDF.</b> {c.processing_error} You can still fill in the values by hand.</span>
          {data.permissions.retry_processing && <button className="btn sm" onClick={onRetry}>Try again</button>}
        </div>
      </div>,
    );
  if (c.status === 'negotiation' && c.negotiation_comment)
    out.push(<div key="n" className="callout plum"><b>Changes requested:</b> {c.negotiation_comment} <div className="small" style={{ marginTop: 4 }}>Upload a revised version, check the values and submit again.</div></div>);
  if (c.status === 'rejected') out.push(<div key="x" className="callout brick"><b>Rejected.</b> {c.rejection_reason}</div>);
  if (c.status === 'draft' && c.processing_status === 'done' && data.permissions.edit)
    out.push(<div key="d" className="callout green">Check the values read from the document (fields marked with an amber or red bar need a closer look), link the counterparty, then submit for legal review.</div>);
  if (open && open.tasks.filter((t) => t.status === 'pending' || t.status === 'approved').length < open.required_approvals)
    out.push(<div key="s" className="callout ochre"><b>Not enough approvers.</b> This rule needs {open.required_approvals} approvals but fewer people are assigned. An Admin can add an approver.</div>);
  if (!out.length) return null;
  return <div className="stack" style={{ marginBottom: 18 }}>{out}</div>;
}

// ---------------------------------------------------------------------------

interface FormState {
  title: string;
  category: string;
  value: string;
  start_date: string;
  end_mode: 'date' | 'term';
  end_date: string;
  term_months: string;
  notice_months: string;
  auto_renew: '' | 'yes' | 'no';
  renewal_term_months: string;
  counterparty_id: string;
  external_ref: string;
}

function TermsPanel({ data, editing, setEditing, onSaved, onStale }: { data: ContractResponse; editing: boolean; setEditing: (b: boolean) => void; onSaved: () => void; onStale: (by: string) => void }) {
  const c = data.contract;
  const f = c.extraction?.fields;
  const cps = useQuery({ queryKey: ['counterparties'], queryFn: () => api.get<{ counterparties: Counterparty[] }>('/counterparties').then((r) => r.counterparties), enabled: editing });
  const initial = (): FormState => ({
    title: c.title ?? '',
    category: c.category ?? '',
    value: c.value?.toString() ?? '',
    start_date: c.start_date ?? '',
    end_mode: 'date',
    end_date: c.end_date ?? '',
    term_months: c.term_months?.toString() ?? '',
    notice_months: c.notice_months_own?.toString() ?? '',
    auto_renew: c.auto_renew === null ? '' : c.auto_renew ? 'yes' : 'no',
    renewal_term_months: c.renewal_term_months?.toString() ?? '',
    counterparty_id: c.counterparty?.id.toString() ?? '',
    external_ref: c.external_ref ?? '',
  });
  const [form, setForm] = useState<FormState>(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!editing) setForm(initial());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, c.version]);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((s) => ({ ...s, [k]: v }));
  const suggestedCp = f?.counterparty?.value as string | undefined;

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(/,/g, '')));
    try {
      await api.patch(`/contracts/${c.id}`, {
        version: c.version,
        title: form.title.trim() || null,
        category: form.category || null,
        value: num(form.value),
        start_date: form.start_date || null,
        ...(form.end_mode === 'term' ? { term_months: num(form.term_months) } : { end_date: form.end_date || null }),
        notice_months: num(form.notice_months),
        auto_renew: form.auto_renew === '' ? null : form.auto_renew === 'yes',
        renewal_term_months: num(form.renewal_term_months),
        counterparty_id: form.counterparty_id ? Number(form.counterparty_id) : null,
        external_ref: form.external_ref.trim() || null,
      });
      setEditing(false);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.isStale) onStale('Someone else');
      else setError(err instanceof ApiError ? err.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  }

  async function addSuggested() {
    if (!suggestedCp) return;
    try {
      const { id: newId } = await api.post<{ id: number }>('/counterparties', { name: suggestedCp });
      await cps.refetch();
      set('counterparty_id', String(newId));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add counterparty');
    }
  }

  if (editing) {
    return (
      <form className="panel" onSubmit={save}>
        <div className="panel-head">
          <h2>Key terms</h2>
          <div className="row">
            <button type="button" className="btn ghost sm" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn primary sm" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
          </div>
        </div>
        <div className="panel-body form-grid">
          <Field label="Title" className="span-2">
            <input className="input" value={form.title} onChange={(e) => set('title', e.target.value)} maxLength={255} />
          </Field>
          <Field label="Counterparty" hint={suggestedCp && !cps.data?.some((x) => String(x.id) === form.counterparty_id) ? <>Read from the document: “{suggestedCp}”. <button type="button" className="btn link" onClick={addSuggested}>Add it to the list</button></> : undefined}>
            <select className="select" value={form.counterparty_id} onChange={(e) => set('counterparty_id', e.target.value)}>
              <option value="">Choose from your counterparties…</option>
              {cps.data?.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </Field>
          <Field label="Category">
            <select className="select" value={form.category} onChange={(e) => set('category', e.target.value)}>
              <option value="">Not set</option>
              {CATEGORIES.map((k) => <option key={k} value={k}>{CATEGORY_LABEL[k]}</option>)}
            </select>
          </Field>
          <Field label="Contract value" hint="In your organisation's currency. Leave empty if the contract has none.">
            <input className="input num" inputMode="decimal" value={form.value} onChange={(e) => set('value', e.target.value)} />
          </Field>
          <Field label="Start date">
            <input className="input" type="date" value={form.start_date} onChange={(e) => set('start_date', e.target.value)} />
          </Field>
          <Field label={form.end_mode === 'date' ? 'End date' : 'Term in months'} hint={<button type="button" className="btn link" onClick={() => set('end_mode', form.end_mode === 'date' ? 'term' : 'date')}>{form.end_mode === 'date' ? 'Enter a term instead' : 'Enter an end date instead'}</button>}>
            {form.end_mode === 'date' ? (
              <input className="input" type="date" value={form.end_date} onChange={(e) => set('end_date', e.target.value)} />
            ) : (
              <input className="input num" inputMode="numeric" value={form.term_months} onChange={(e) => set('term_months', e.target.value)} placeholder="e.g. 24" />
            )}
          </Field>
          <Field label="Notice period (months)" hint={`Empty uses the organisation default (${data.organisation.default_notice_months}).`}>
            <input className="input num" inputMode="numeric" value={form.notice_months} onChange={(e) => set('notice_months', e.target.value)} />
          </Field>
          <Field label="Renews automatically">
            <select className="select" value={form.auto_renew} onChange={(e) => set('auto_renew', e.target.value as FormState['auto_renew'])}>
              <option value="">Not stated (treated as no)</option>
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </select>
          </Field>
          <Field label="Renewal term (months)">
            <input className="input num" inputMode="numeric" value={form.renewal_term_months} onChange={(e) => set('renewal_term_months', e.target.value)} />
          </Field>
          <Field label="External reference">
            <input className="input" value={form.external_ref} onChange={(e) => set('external_ref', e.target.value)} maxLength={255} />
          </Field>
          {error && <p className="error-text span-2">{error}</p>}
        </div>
      </form>
    );
  }

  const rows: { label: string; key?: string; value: React.ReactNode; empty?: boolean }[] = [
    { label: 'Counterparty', key: 'counterparty', value: c.counterparty?.name ?? (suggestedCp ? <span className="muted">Read as “{suggestedCp}”, not linked yet</span> : null), empty: !c.counterparty && !suggestedCp },
    { label: 'Category', key: 'category', value: c.category ? CATEGORY_LABEL[c.category] : null },
    { label: 'Contract value', key: 'value', value: c.value !== null ? <span className="num" style={{ fontSize: 15 }}>{fmtMoney(c.value)}</span> : null },
    { label: 'Term', key: 'term_months', value: c.term_months !== null ? `${c.term_months} months` : null },
    { label: 'Start date', key: 'start_date', value: c.start_date ? fmtDate(c.start_date) : null },
    { label: c.extraction?.end_date_from_term ? 'End date (from term)' : 'End date', key: 'end_date', value: c.end_date ? fmtDate(c.end_date) : null },
    { label: 'Notice period', key: 'notice_months', value: c.notice_months_own !== null ? `${c.notice_months_own} months` : `${data.organisation.default_notice_months} months (organisation default)` },
    { label: 'Renews automatically', key: 'auto_renew', value: c.auto_renew === null ? 'Not stated' : c.auto_renew ? `Yes${c.renewal_term_months ? `, for ${c.renewal_term_months} months` : ''}` : 'No' },
  ];
  if (!c.auto_renew) rows.push({ label: 'Renewal term', key: 'renewal_term_months', value: c.renewal_term_months ? `${c.renewal_term_months} months` : null });
  if (c.decided_rule) rows.push({ label: 'Approvals decided by', value: c.decided_rule.name });

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Key terms</h2>
        <div className="row">
          {c.extraction && <span className="small muted">Read from the PDF · hover a marker for details</span>}
          {data.permissions.edit && <button className="btn sm" onClick={() => setEditing(true)}>Edit values</button>}
        </div>
      </div>
      <dl className="terms" style={{ margin: 0 }}>
        {rows.map((r) => {
          const ex = r.key ? f?.[r.key] : undefined;
          const editable = data.permissions.edit;
          const low = editable && ex && ex.confidence > 0 && ex.confidence < 0.6;
          return (
            <div key={r.label} className={`term ${low ? 'check-me' : ''}`}>
              <dt>
                {r.label}
                {ex && editable && <Confidence value={ex.confidence} source={ex.source} />}
              </dt>
              <dd className={r.value === null || r.empty ? 'missing' : ''}>{r.value ?? 'Not found'}</dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

function KeyDates({ data }: { data: ContractResponse }) {
  const c = data.contract;
  const showDeadline = c.notice_deadline && ['active', 'ready_to_sign', 'draft', 'in_review', 'negotiation'].includes(c.status);
  const days = c.notice_deadline ? daysBetween(c.today, c.notice_deadline) : null;
  return (
    <section className="panel">
      <div className="panel-head"><h3>Dates</h3><span className="small muted">{data.organisation.timezone}</span></div>
      <div className="panel-body">
        {showDeadline && days !== null && c.status === 'active' && (
          <div style={{ marginBottom: 14 }}>
            <div className="eyebrow" style={{ marginBottom: 8 }}>Notice deadline</div>
            <div className="countdown" style={{ color: c.deadline_soon ? '#8a560c' : days < 0 ? 'var(--ink-3)' : undefined }}>
              {days >= 0 ? days : 'Passed'}
              <small>{days >= 0 ? (days === 1 ? 'day left' : 'days left') : ''}</small>
            </div>
            <div className="small ink-2" style={{ marginTop: 6 }}>
              {days >= 0
                ? c.auto_renew
                  ? `Give notice by ${fmtDate(c.notice_deadline)} or it renews on ${fmtDate(addDay(c.notice_deadline!))}.`
                  : `Last day to give notice: ${fmtDate(c.notice_deadline)}.`
                : 'Notice can no longer be given for this term.'}
            </div>
          </div>
        )}
        <div className="keydates">
          <KD k="Start" v={fmtDate(c.start_date)} />
          <KD k="End" v={fmtDate(c.end_date)} />
          <KD k="Notice deadline" v={c.notice_deadline ? `${fmtDate(c.notice_deadline)}${days !== null && c.status === 'active' ? ` (${inDays(days)})` : ''}` : '-'} />
          {c.signed_date && <KD k="Signed" v={fmtDate(c.signed_date)} />}
          {c.notice_given_at && <KD k="Notice given" v={fmtDateTime(c.notice_given_at)} />}
          {c.first_submitted_at && <KD k="First submitted" v={fmtDateTime(c.first_submitted_at)} />}
          {c.ready_to_sign_at && <KD k="Approved" v={fmtDateTime(c.ready_to_sign_at)} />}
        </div>
      </div>
    </section>
  );
}
const KD = ({ k, v }: { k: string; v: string }) => (
  <div className="keydate"><span className="k">{k}</span><span className="num">{v}</span></div>
);
function addDay(iso: string) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

const TASK_LABEL: Record<string, { text: string; cls: string }> = {
  pending: { text: 'Waiting', cls: '' },
  approved: { text: 'Approved', cls: 'green' },
  rejected: { text: 'Rejected', cls: 'brick' },
  negotiation: { text: 'Sent back', cls: 'ochre' },
  cancelled: { text: 'Not needed', cls: '' },
  reassigned: { text: 'Reassigned', cls: '' },
};

function Approvals({ data, onReassign }: { data: ContractResponse; onReassign: (from: number | null) => void }) {
  if (!data.reviews.length) {
    return (
      <section className="panel">
        <div className="panel-head"><h3>Approvals</h3></div>
        <div className="panel-body small muted">The approval rules are checked when the contract is submitted for legal review.</div>
      </section>
    );
  }
  return (
    <section className="panel">
      <div className="panel-head"><h3>Approvals</h3>{data.permissions.reassign && <button className="btn sm ghost" onClick={() => onReassign(null)}>Add approver</button>}</div>
      {data.reviews.map((r) => <Round key={r.id} r={r} canReassign={data.permissions.reassign && r.status === 'open'} onReassign={onReassign} />)}
    </section>
  );
}

function Round({ r, canReassign, onReassign }: { r: Review; canReassign: boolean; onReassign: (from: number) => void }) {
  const visible = r.tasks.filter((t) => t.status !== 'cancelled' || r.status === 'open');
  return (
    <div className="round">
      <div className="round-head">
        <span>
          Round {r.round_no} · <b style={{ fontWeight: 500, color: 'var(--ink)' }}>{r.rule_name}</b>
        </span>
        {r.outcome_type === 'require_approval' && <span className="num">{r.approved_count}/{r.required_approvals}</span>}
      </div>
      {r.outcome_type === 'auto_reject' ? (
        <div className="small ink-2">Rejected automatically on submission.</div>
      ) : (
        <>
          <div className="small muted" style={{ marginBottom: 6 }}>
            Needs {r.required_approvals} approval{r.required_approvals > 1 ? 's' : ''} from {r.approver_group === 'admins' ? 'Admins' : r.approver_group === 'users' ? 'named people' : 'Legal reviewers'}
            {r.priority && ` · ${PRIORITY_LABEL[r.priority]} priority`}
            {r.submitted_by_name && ` · submitted by ${r.submitted_by_name}`}
          </div>
          {visible.map((t) => (
            <div key={t.id}>
              <div className="approver">
                <span className="who">
                  <Avatar id={t.user_id} name={t.user_name} small />
                  <span>
                    {t.user_name}
                    <span className="small muted"> · {ROLE_LABEL[t.user_role]}</span>
                  </span>
                </span>
                <span className="row">
                  {canReassign && t.status === 'pending' && <button className="btn link small" onClick={() => onReassign(t.user_id)}>Reassign</button>}
                  <span className={`tag ${TASK_LABEL[t.status]!.cls}`}>{TASK_LABEL[t.status]!.text}</span>
                </span>
              </div>
              {t.comment && <div className="small ink-2" style={{ margin: '0 0 6px 31px' }}>“{t.comment}”</div>}
            </div>
          ))}
          {!visible.length && <div className="small muted">No one could be assigned.</div>}
        </>
      )}
    </div>
  );
}

function Renewals({ data }: { data: ContractResponse }) {
  return (
    <section className="panel">
      <div className="panel-head"><h3>Renewals</h3></div>
      <ul className="docs">
        {data.renewals.map((r) => (
          <li key={r.id}>
            <div>
              <div>{r.kind === 'automatic' ? 'Renewed automatically' : 'Renewed by hand'}</div>
              <div className="small muted num">{fmtDate(r.previous_end_date)} → {fmtDate(r.new_end_date)}</div>
            </div>
            <span className="small muted num">{fmtDate(r.effective_date)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Documents({ data }: { data: ContractResponse }) {
  const [textFor, setTextFor] = useState<number | null>(null);
  const text = useQuery({ queryKey: ['doc-text', textFor], queryFn: () => api.get<{ text: string | null }>(`/contracts/${data.contract.id}/documents/${textFor}/text`), enabled: !!textFor });
  return (
    <>
      <ul className="docs">
        {data.documents.map((d, i) => (
          <li key={d.id}>
            <div className="row">
              <span className="doc-icon" />
              <div>
                <a href={`/api/contracts/${data.contract.id}/documents/${d.id}/file`} target="_blank" rel="noreferrer">{d.filename}</a>
                <div className="small muted">
                  Version {d.version_no}{i === 0 && ' (current)'} · {bytes(d.size_bytes)}{d.page_count ? ` · ${d.page_count} page${d.page_count > 1 ? 's' : ''}` : ''} · {d.uploaded_by_name ?? (d.uploaded_by_key_name ? `API key "${d.uploaded_by_key_name}"` : 'system')} · {fmtDateTime(d.created_at)}
                </div>
              </div>
            </div>
            <div className="row">
              <button className="btn sm ghost" onClick={() => setTextFor(textFor === d.id ? null : d.id)}>{textFor === d.id ? 'Hide text' : 'Extracted text'}</button>
              <a className="btn sm" href={`/api/contracts/${data.contract.id}/documents/${d.id}/file?download=1`}>Download</a>
            </div>
          </li>
        ))}
      </ul>
      {textFor && <div style={{ padding: '0 18px 18px' }}><pre className="code" style={{ maxHeight: 320 }}>{text.isLoading ? 'Loading…' : text.data?.text ?? 'No text was extracted from this version.'}</pre></div>}
    </>
  );
}

const ACTION_LABEL: Record<string, string> = {
  'contract.created': 'Uploaded the contract',
  'contract.read': 'Read the document',
  'contract.updated': 'Changed values',
  'document.uploaded': 'Uploaded a new version',
  'contract.submitted': 'Submitted for legal review',
  'contract.auto_rejected': 'Rejected by an approval rule',
  'review.approved': 'Approved',
  'review.rejected': 'Rejected',
  'review.negotiation': 'Sent back for negotiation',
  'approval.reassigned': 'Reassigned an approval',
  'approval.assigned': 'Added an approver',
  'contract.signed': 'Recorded the signing',
  'contract.notice_given': 'Gave notice',
  'contract.renewed': 'Renewed the contract',
  'contract.auto_renewed': 'Renewed automatically',
  'contract.ended': 'Ended the contract',
};

function History({ id }: { id: number }) {
  const q = useQuery({ queryKey: ['contract', id, 'history'], queryFn: () => api.get<{ events: AuditEvent[] }>(`/contracts/${id}/history`) });
  if (q.isLoading) return <div className="panel-body"><Spinner /></div>;
  return (
    <ol className="timeline">
      {q.data?.events.map((e) => (
        <li key={e.id}>
          <span className="when">{fmtDateTime(e.created_at)}</span>
          <div>
            <div className="what">{ACTION_LABEL[e.action] ?? e.action}</div>
            <div className="by">
              {e.actor_type === 'api_key' ? 'via ' : e.actor_type === 'system' ? 'by ' : ''}
              {e.actor_label}
            </div>
            <ChangeList changes={typeof e.changes === 'string' ? JSON.parse(e.changes) : e.changes} />
          </div>
        </li>
      ))}
    </ol>
  );
}

interface Comment {
  id: number;
  body: string;
  user_id: number;
  user_name: string;
  created_at: string;
}

function Comments({ id, ownerId }: { id: number; ownerId: number }) {
  const qc = useQueryClient();
  const toast = useToast();
  const directory = useDirectory();
  const q = useQuery({ queryKey: ['contract', id, 'comments'], queryFn: () => api.get<{ comments: Comment[] }>(`/contracts/${id}/comments`) });
  const [body, setBody] = useState('');
  const mentionable = useMemo(() => (directory.data ?? []).filter((u) => u.role !== 'owner' || u.id === ownerId), [directory.data, ownerId]);
  const at = /@([\w.-]*)$/.exec(body);
  const suggestions = at ? mentionable.filter((u) => u.name.toLowerCase().replace(/\s+/g, '.').startsWith(at[1]!.toLowerCase())).slice(0, 5) : [];

  async function post(e: FormEvent) {
    e.preventDefault();
    const mentions = mentionable.filter((u) => body.includes(`@${u.name.replace(/\s+/g, '.')}`)).map((u) => u.id);
    try {
      await api.post(`/contracts/${id}/comments`, { body, mentions });
      setBody('');
      qc.invalidateQueries({ queryKey: ['contract', id, 'comments'] });
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not post', 'error');
    }
  }

  return (
    <div className="panel-body stack">
      {q.data?.comments.length ? (
        q.data.comments.map((c) => (
          <div key={c.id} className="row" style={{ alignItems: 'flex-start' }}>
            <Avatar id={c.user_id} name={c.user_name} small />
            <div>
              <div className="small"><b style={{ fontWeight: 500 }}>{c.user_name}</b> <span className="muted">{fmtDateTime(c.created_at)}</span></div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{c.body.split(/(@[\w.-]+)/g).map((part, i) => (part.startsWith('@') ? <b key={i} style={{ color: 'var(--heron)', fontWeight: 500 }}>{part}</b> : part))}</div>
            </div>
          </div>
        ))
      ) : (
        <div className="small muted">No comments yet. Type @ to mention someone; they'll be emailed.</div>
      )}
      <form onSubmit={post} className="stack-sm" style={{ position: 'relative' }}>
        <textarea className="textarea" placeholder="Add a comment… use @ to mention" value={body} onChange={(e) => setBody(e.target.value)} maxLength={5000} />
        {suggestions.length > 0 && (
          <div className="panel" style={{ position: 'absolute', top: 80, left: 0, zIndex: 5, minWidth: 220 }}>
            {suggestions.map((u) => (
              <button key={u.id} type="button" className="btn ghost sm" style={{ width: '100%', justifyContent: 'flex-start' }} onClick={() => setBody(body.replace(/@[\w.-]*$/, `@${u.name.replace(/\s+/g, '.')} `))}>
                {u.name} <span className="muted small">{ROLE_LABEL[u.role]}</span>
              </button>
            ))}
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn sm primary" disabled={!body.trim()}>Comment</button>
        </div>
      </form>
    </div>
  );
}
