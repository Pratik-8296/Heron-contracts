import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { fmtDate } from '../lib/format';
import type { Counterparty } from '../lib/types';
import { Dialog, Empty, Field, PageHead, Spinner, useDebounced, useToast } from '../components/ui';

export function CounterpartiesPage() {
  const [search, setSearch] = useState('');
  const q = useDebounced(search);
  const [editing, setEditing] = useState<Counterparty | 'new' | null>(null);
  const list = useQuery({ queryKey: ['counterparties', q], queryFn: () => api.get<{ counterparties: Counterparty[] }>(`/counterparties${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((r) => r.counterparties) });

  return (
    <div className="page">
      <PageHead title="Counterparties" actions={<button className="btn primary" onClick={() => setEditing('new')}>Add counterparty</button>}>
        The other parties to your contracts, and who signs for them. Signatory ID numbers can be entered here but are only shown to Admins while they record a signing.
      </PageHead>
      <section className="panel">
        <div className="filters">
          <Field label="Search" className="wide">
            <input className="input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name" />
          </Field>
        </div>
        {list.isLoading ? (
          <div className="empty"><Spinner /></div>
        ) : !list.data?.length ? (
          <Empty title="No counterparties yet">Add the companies you hold contracts with.</Empty>
        ) : (
          <table className="ledger">
            <thead>
              <tr>
                <th>Name</th>
                <th>Signatory</th>
                <th>ID number</th>
                <th className="r">Contracts</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data.map((c) => (
                <tr key={c.id}>
                  <td className="title-cell"><Link to={`/contracts?counterparty=${c.id}`}>{c.name}</Link></td>
                  <td>{c.signatory_name ?? <span className="muted">-</span>}</td>
                  <td>
                    {c.has_signatory_id ? (
                      <span className="tag green" title={c.signatory_id_updated_at ? `Updated ${fmtDate(c.signatory_id_updated_at.slice(0, 10))}` : undefined}>On file</span>
                    ) : (
                      <span className="muted small">Not provided</span>
                    )}
                  </td>
                  <td className="r num">{c.contract_count}</td>
                  <td className="r"><button className="btn sm ghost" onClick={() => setEditing(c)}>Edit</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <CounterpartyDialog key={editing === 'new' ? 'new' : editing?.id ?? 'none'} value={editing} onClose={() => setEditing(null)} />
    </div>
  );
}

function CounterpartyDialog({ value, onClose }: { value: Counterparty | 'new' | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const existing = value && value !== 'new' ? value : null;
  const [name, setName] = useState(existing?.name ?? '');
  const [signatory, setSignatory] = useState(existing?.signatory_name ?? '');
  const [idNumber, setIdNumber] = useState('');
  const [replaceId, setReplaceId] = useState(!existing?.has_signatory_id);
  const [error, setError] = useState<string | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const body: Record<string, unknown> = { name, signatory_name: signatory || null };
      if (replaceId && idNumber.trim()) body.signatory_id = idNumber.trim();
      if (existing) await api.patch(`/counterparties/${existing.id}`, { ...body, version: existing.version });
      else await api.post('/counterparties', body);
      qc.invalidateQueries({ queryKey: ['counterparties'] });
      toast(existing ? 'Counterparty updated' : 'Counterparty added');
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? (err.isStale ? 'Someone else changed this counterparty. Close and reopen it to see their changes.' : err.message) : 'Could not save');
    }
  }

  return (
    <Dialog
      open={!!value}
      onClose={onClose}
      title={existing ? `Edit ${existing.name}` : 'Add a counterparty'}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" form="cp-form" disabled={!name.trim()}>Save</button>
        </>
      }
    >
      <form id="cp-form" onSubmit={save} className="stack">
        <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={255} autoFocus /></Field>
        <Field label="Signatory name" hint="The person who signs for them."><input className="input" value={signatory} onChange={(e) => setSignatory(e.target.value)} maxLength={255} /></Field>
        {replaceId ? (
          <Field label="Signatory's government ID number" hint="Stored encrypted. Once saved you won't be able to see it again; only Admins can, when recording a signing.">
            <input className="input" value={idNumber} onChange={(e) => setIdNumber(e.target.value)} autoComplete="off" spellCheck={false} maxLength={64} />
          </Field>
        ) : (
          <div className="callout row between">
            <span>An ID number is on file.</span>
            <button type="button" className="btn sm" onClick={() => setReplaceId(true)}>Replace it</button>
          </div>
        )}
        {error && <p className="error-text">{error}</p>}
      </form>
    </Dialog>
  );
}
