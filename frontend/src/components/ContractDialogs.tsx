import { useState } from 'react';
import { api, ApiError } from '../lib/api';
import { useDirectory } from '../lib/auth';
import { fmtDate, ROLE_LABEL } from '../lib/format';
import type { ContractResponse } from '../lib/types';
import { Dialog, Field } from './ui';
import { DropZone, validatePdf } from './UploadDialog';

type Close = () => void;
type Done = (message: string) => void;

function useAction(onDone: Done) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onDone(message);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

export function DecisionDialog({ id, kind, onClose, onDone }: { id: number; kind: 'approve' | 'negotiate' | 'reject' | null; onClose: Close; onDone: Done }) {
  const [comment, setComment] = useState('');
  const a = useAction(onDone);
  const copy = {
    approve: { title: 'Approve this contract', button: 'Approve', desc: 'Your approval is recorded against your name. Once every required approval is in, the contract becomes Ready to sign.', label: 'Note (optional)' },
    negotiate: { title: 'Send back for negotiation', button: 'Send back', desc: 'The owner is emailed your comment, uploads a revised version and submits it again.', label: 'What needs to change?' },
    reject: { title: 'Reject this contract', button: 'Reject', desc: 'Rejection is final. The owner is emailed your reason.', label: 'Reason' },
  };
  const c = kind ? copy[kind] : copy.approve;
  return (
    <Dialog
      open={!!kind}
      onClose={() => { setComment(''); onClose(); }}
      title={c.title}
      description={c.desc}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button
            className={`btn ${kind === 'reject' ? 'danger' : 'primary'}`}
            disabled={a.busy || (kind !== 'approve' && !comment.trim())}
            onClick={() => a.run(() => api.post(`/contracts/${id}/decision`, { decision: kind, comment: comment.trim() || undefined }), kind === 'approve' ? 'Approved' : kind === 'reject' ? 'Rejected' : 'Sent back for negotiation')}
          >
            {c.button}
          </button>
        </>
      }
    >
      <Field label={c.label}>
        <textarea className="textarea" value={comment} onChange={(e) => setComment(e.target.value)} maxLength={5000} autoFocus />
      </Field>
      {a.error && <p className="error-text">{a.error}</p>}
    </Dialog>
  );
}

export function SignDialog({ data, open, onClose, onDone }: { data: ContractResponse; open: boolean; onClose: Close; onDone: Done }) {
  const c = data.contract;
  const [date, setDate] = useState(c.today);
  const [revealed, setRevealed] = useState<{ signatory_name: string | null; signatory_id: string | null } | null>(null);
  const a = useAction(onDone);
  const reveal = () =>
    api
      .post<{ signatory_name: string | null; signatory_id: string | null }>(`/counterparties/${c.counterparty!.id}/signatory-id/reveal`, { contract_id: c.id })
      .then(setRevealed)
      .catch((err) => a.setError(err instanceof ApiError ? err.message : 'Could not load the ID number'));
  return (
    <Dialog
      open={open}
      onClose={() => { setRevealed(null); onClose(); }}
      title="Record signing"
      description="Marks the contract as signed and Active. Check the signatory's identity first if this contract requires it."
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={a.busy || !date} onClick={() => a.run(() => api.post(`/contracts/${c.id}/sign`, { signed_date: date }), 'Signing recorded; the contract is now Active')}>
            Record signing
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="callout">
          <div className="row between">
            <div>
              <div className="eyebrow" style={{ marginBottom: 6 }}>Signatory for {c.counterparty?.name}</div>
              {revealed ? (
                <div>
                  <div>{revealed.signatory_name ?? 'No signatory name on file'}</div>
                  <div className="mono" style={{ fontSize: 15, marginTop: 4 }}>{revealed.signatory_id ?? 'No ID number on file'}</div>
                </div>
              ) : (
                <div className="muted small">The government ID number is hidden. Viewing it is recorded in the audit history.</div>
              )}
            </div>
            {!revealed && <button className="btn sm" onClick={reveal}>Show ID number</button>}
          </div>
        </div>
        <Field label="Signing date" hint={`Cannot be later than today (${fmtDate(c.today)} in ${data.organisation.timezone}).`}>
          <input className="input" type="date" value={date} max={c.today} onChange={(e) => setDate(e.target.value)} />
        </Field>
        {a.error && <p className="error-text">{a.error}</p>}
      </div>
    </Dialog>
  );
}

export function ConfirmDialog({ open, onClose, title, description, button, danger, action, onDone, doneMessage }: { open: boolean; onClose: Close; title: string; description: React.ReactNode; button: string; danger?: boolean; action: () => Promise<unknown>; onDone: Done; doneMessage: string }) {
  const a = useAction(onDone);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={a.busy} onClick={() => a.run(action, doneMessage)}>
            {button}
          </button>
        </>
      }
    >
      {a.error && <p className="error-text">{a.error}</p>}
    </Dialog>
  );
}

export function RevisionDialog({ id, open, onClose, onDone }: { id: number; open: boolean; onClose: Close; onDone: Done }) {
  const [file, setFile] = useState<File | null>(null);
  const a = useAction(onDone);
  return (
    <Dialog
      open={open}
      onClose={() => { setFile(null); onClose(); }}
      title="Upload a revised version"
      description="The new version is read automatically; values it finds replace the current ones. Check them before submitting again."
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!file || a.busy || !!(file && validatePdf(file))} onClick={() => a.run(() => api.upload(`/contracts/${id}/documents`, file!), 'Revised version uploaded')}>
            Upload
          </button>
        </>
      }
    >
      <DropZone file={file} onFile={(f) => { a.setError(validatePdf(f)); setFile(f); }} />
      {a.error && <p className="error-text">{a.error}</p>}
    </Dialog>
  );
}

export function ReassignDialog({ data, from, open, onClose, onDone }: { data: ContractResponse; from: number | null; open: boolean; onClose: Close; onDone: Done }) {
  const directory = useDirectory();
  const review = data.reviews.find((r) => r.status === 'open');
  const taken = new Set(review?.tasks.filter((t) => t.status === 'pending' || t.status === 'approved').map((t) => t.user_id));
  const candidates = directory.data?.filter((u) => u.role !== 'owner' && !taken.has(u.id) && u.id !== review?.submitted_by) ?? [];
  const [to, setTo] = useState<string>('');
  const a = useAction(onDone);
  const fromName = review?.tasks.find((t) => t.user_id === from)?.user_name;
  return (
    <Dialog
      open={open}
      onClose={() => { setTo(''); onClose(); }}
      title={from ? `Reassign ${fromName}'s approval` : 'Add an approver'}
      description={from ? 'For example when someone is on holiday. The new approver is emailed.' : 'Use this when the rule’s group has too few people to give the approvals it requires.'}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!to || a.busy} onClick={() => a.run(() => api.post(`/contracts/${data.contract.id}/reassign`, { to_user_id: Number(to), from_user_id: from ?? undefined }), 'Approval reassigned')}>
            {from ? 'Reassign' : 'Add approver'}
          </button>
        </>
      }
    >
      <Field label="New approver">
        <select className="select" value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Choose a person…</option>
          {candidates.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name} · {ROLE_LABEL[u.role]}
            </option>
          ))}
        </select>
      </Field>
      {a.error && <p className="error-text">{a.error}</p>}
    </Dialog>
  );
}
