import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { useMe } from '../lib/auth';
import { ChangeList, Empty, Field, PageHead, Spinner, useDebounced } from '../components/ui';

interface AuditEvent {
  id: number;
  entity_type: string;
  entity_id: number;
  action: string;
  actor_type: 'user' | 'api_key' | 'system';
  actor_label: string;
  changes: Record<string, unknown> | string | null;
  created_at: string;
}

const ENTITY_LABEL: Record<string, string> = {
  contract: 'Contract',
  approval_rule: 'Approval rule',
  api_key: 'API key',
  counterparty: 'Counterparty',
  webhook: 'Webhook',
  organisation: 'Organisation',
  user: 'User',
};

const ACTOR_LABEL = { user: 'Person', api_key: 'API key', system: 'System' } as const;

function entityLink(e: AuditEvent) {
  if (e.entity_type === 'contract') return <Link to={`/contracts/${e.entity_id}`}>Contract #{e.entity_id}</Link>;
  if (e.entity_type === 'approval_rule') return <Link to="/rules">Rule #{e.entity_id}</Link>;
  if (e.entity_type === 'counterparty') return <Link to="/counterparties">Counterparty #{e.entity_id}</Link>;
  return <span>{ENTITY_LABEL[e.entity_type] ?? e.entity_type} #{e.entity_id}</span>;
}

export function AuditPage() {
  const { user } = useMe();
  const [params, setParams] = useSearchParams();
  const filters = {
    entity_type: params.get('entity_type') ?? '',
    entity_id: params.get('entity_id') ?? '',
    actor_type: params.get('actor_type') ?? '',
    action: params.get('action') ?? '',
  };
  const action = useDebounced(filters.action);
  const set = (k: keyof typeof filters, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const q = useInfiniteQuery({
    queryKey: ['audit', { ...filters, action }],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) =>
      api.get<{ events: AuditEvent[]; next_before_id: number | null }>(
        `/admin/audit${qs({ ...filters, action, before_id: pageParam, page_size: 50 })}`,
      ),
    getNextPageParam: (last) => last.next_before_id ?? undefined,
  });
  const events = q.data?.pages.flatMap((p) => p.events) ?? [];
  const filtered = Object.values(filters).some(Boolean);

  return (
    <div className="page">
      <PageHead title="Audit history">
        Every change, who or what made it, and when. Times are in your timezone ({user.timezone}).
      </PageHead>
      <div className="filters row wrap" style={{ alignItems: 'flex-end', marginBottom: 16 }}>
        <Field label="Record">
          <select className="select" value={filters.entity_type} onChange={(e) => set('entity_type', e.target.value)}>
            <option value="">All records</option>
            {Object.entries(ENTITY_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        {filters.entity_type && (
          <Field label="ID">
            <input className="input num" style={{ width: 100 }} inputMode="numeric" value={filters.entity_id} onChange={(e) => set('entity_id', e.target.value.replace(/\D/g, ''))} />
          </Field>
        )}
        <Field label="Done by">
          <select className="select" value={filters.actor_type} onChange={(e) => set('actor_type', e.target.value)}>
            <option value="">Anyone</option>
            {Object.entries(ACTOR_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <Field label="Action starts with">
          <input className="input mono" placeholder="contract.sign" value={filters.action} onChange={(e) => set('action', e.target.value)} />
        </Field>
        {filtered && <button className="btn ghost sm" style={{ marginBottom: 3 }} onClick={() => setParams({}, { replace: true })}>Clear</button>}
      </div>

      <section className="panel">
        {q.isLoading ? (
          <div className="empty"><Spinner /></div>
        ) : !events.length ? (
          <Empty title={filtered ? 'Nothing matches these filters' : 'No history yet'} />
        ) : (
          <table className="ledger">
            <thead>
              <tr><th style={{ width: 150 }}>When</th><th style={{ width: 130 }}>Record</th><th style={{ width: 170 }}>Action</th><th style={{ width: 210 }}>By</th><th>Changes</th></tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td className="num small">{fmtDateTime(e.created_at, user.timezone)}</td>
                  <td>{entityLink(e)}</td>
                  <td className="mono small">{e.action}</td>
                  <td>
                    {e.actor_label}
                    {e.actor_type !== 'user' && <span className={`tag ${e.actor_type === 'system' ? '' : 'ochre'}`} style={{ marginLeft: 6 }}>{ACTOR_LABEL[e.actor_type]}</span>}
                  </td>
                  <td><ChangeList changes={typeof e.changes === 'string' ? JSON.parse(e.changes) : e.changes} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {q.hasNextPage && (
        <div style={{ textAlign: 'center', marginTop: 16 }}>
          <button className="btn" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
            {q.isFetchingNextPage ? 'Loading…' : 'Show older'}
          </button>
        </div>
      )}
    </div>
  );
}
