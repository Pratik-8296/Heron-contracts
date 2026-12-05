import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { useMe } from '../lib/auth';
import { fmtDate, fmtDateTime, fmtRelative } from '../lib/format';
import type { ContractListItem } from '../lib/types';
import { Empty, Field, PageHead, Spinner, useToast } from '../components/ui';

interface Stats { renewed: number; ended: number; reminders: number; errors: number }
interface Run { id: number; run_date: string; triggered_by: string; stats: Stats | string | null; started_at: string; finished_at: string | null }

const parseStats = (s: Run['stats']): Stats | null => (typeof s === 'string' ? JSON.parse(s) : s);

function todayIn(tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function ToolsPage() {
  return (
    <div className="page">
      <PageHead title="Operations">Run the daily check by hand and deal with documents that could not be read.</PageHead>
      <div className="stack">
        <DailyCheck />
        <Failures />
      </div>
    </div>
  );
}

function DailyCheck() {
  const { organisation } = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const [date, setDate] = useState(() => todayIn(organisation.timezone));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<(Stats & { date: string }) | null>(null);
  const runs = useQuery({ queryKey: ['daily-runs'], queryFn: () => api.get<{ runs: Run[] }>('/admin/daily-check/runs').then((r) => r.runs) });

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ stats: Stats }>('/admin/daily-check', { date });
      setResult({ ...r.stats, date });
      toast('Daily check finished');
      qc.invalidateQueries({ queryKey: ['daily-runs'] });
      qc.invalidateQueries({ queryKey: ['contracts'] });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The check failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Daily check</h2>
          <div className="small muted">
            Runs on its own once a day, within an hour after midnight in {organisation.timezone}. It renews contracts whose notice deadline has passed, ends those past
            their end date, and emails owners 30 days before a deadline. Running it for a date treats that date as “today”; running it twice is safe.
          </div>
        </div>
      </div>
      <div className="panel-body">
        <div className="row wrap" style={{ alignItems: 'flex-end' }}>
          <Field label="Run as if today were">
            <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
          </Field>
          <button className="btn primary" style={{ marginBottom: 1 }} disabled={busy || !date} onClick={run}>
            {busy ? 'Running…' : 'Run daily check'}
          </button>
        </div>
        {error && <p className="error-text">{error}</p>}
        {result && (
          <div className="callout" style={{ marginTop: 14 }}>
            For <strong>{fmtDate(result.date)}</strong>: {result.renewed} renewed, {result.ended} ended, {result.reminders} reminder{result.reminders === 1 ? '' : 's'} sent
            {result.errors > 0 && <span style={{ color: 'var(--brick)' }}>, {result.errors} failed (see the worker log)</span>}.
          </div>
        )}
      </div>
      <h3 className="eyebrow" style={{ padding: '0 20px' }}>Recent runs</h3>
      {runs.isLoading ? <div className="empty"><Spinner /></div> : !runs.data?.length ? <div className="panel-body small muted">No runs yet.</div> : (
        <table className="ledger">
          <thead><tr><th>For date</th><th>Started</th><th>Triggered by</th><th className="r">Renewed</th><th className="r">Ended</th><th className="r">Reminders</th><th className="r">Errors</th></tr></thead>
          <tbody>
            {runs.data.map((r) => {
              const s = parseStats(r.stats);
              return (
                <tr key={r.id}>
                  <td className="num">{fmtDate(r.run_date)}</td>
                  <td className="small ink-2" title={fmtDateTime(r.started_at)}>{fmtRelative(r.started_at)}{!r.finished_at && <span className="tag ochre" style={{ marginLeft: 6 }}>Unfinished</span>}</td>
                  <td className="small">{r.triggered_by === 'schedule' ? 'Schedule' : r.triggered_by.replace(/^manual:?/, 'By hand ').trim()}</td>
                  <td className="r num">{s?.renewed ?? '-'}</td>
                  <td className="r num">{s?.ended ?? '-'}</td>
                  <td className="r num">{s?.reminders ?? '-'}</td>
                  <td className="r num" style={{ color: s?.errors ? 'var(--brick)' : undefined }}>{s?.errors ?? '-'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Failures() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({
    queryKey: ['contracts', 'processing-failed'],
    queryFn: () => api.get<{ items: ContractListItem[]; total: number }>('/contracts?processing=failed&page_size=50'),
  });
  return (
    <section className="panel">
      <div className="panel-head">
        <div><h2>Documents that could not be read</h2><div className="small muted">Usually a scanned PDF with no text layer, or a damaged file. Retry after a fix, or open the contract and fill the terms in by hand.</div></div>
      </div>
      {q.isLoading ? <div className="empty"><Spinner /></div> : !q.data?.items.length ? <Empty title="Nothing failed">Every uploaded document was read.</Empty> : (
        <table className="ledger">
          <thead><tr><th>Contract</th><th>Owner</th><th>Updated</th><th /></tr></thead>
          <tbody>
            {q.data.items.map((c) => (
              <tr key={c.id}>
                <td><Link to={`/contracts/${c.id}`}>{c.title || `Contract #${c.id}`}</Link></td>
                <td>{c.owner.name}</td>
                <td className="small ink-2">{fmtRelative(c.updated_at)}</td>
                <td className="r">
                  <button className="btn sm" onClick={() => api.post(`/contracts/${c.id}/retry-processing`).then(
                    () => { toast('Queued for another read'); qc.invalidateQueries({ queryKey: ['contracts'] }); },
                    (e) => toast(e instanceof ApiError ? e.message : 'Could not retry', 'error'),
                  )}>Retry</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
