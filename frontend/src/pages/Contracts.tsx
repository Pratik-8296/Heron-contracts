import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError, qs } from '../lib/api';
import { useDirectory, useMe, useRole } from '../lib/auth';
import { daysBetween, fmtDate, fmtMoney, fmtRelative, inDays, PRIORITY_LABEL, STATUS_LABEL, STATUS_ORDER } from '../lib/format';
import { useSocketEvent, type ContractChanged } from '../lib/socket';
import type { ContractListItem, Counterparty, Status } from '../lib/types';
import { Empty, Field, PageHead, Spinner, StatusPill, useDebounced, useToast } from '../components/ui';
import { UploadDialog } from '../components/UploadDialog';

interface ListResponse {
  items: ContractListItem[];
  total: number;
  page: number;
  page_size: number;
  today: string;
}

const SORTABLE: { key: string; label: string; className?: string }[] = [
  { key: 'title', label: 'Contract' },
  { key: 'status', label: 'Status' },
  { key: 'owner', label: 'Owner' },
  { key: 'value', label: 'Value', className: 'r' },
  { key: 'end_date', label: 'Ends' },
  { key: 'notice_deadline', label: 'Notice deadline' },
  { key: 'updated_at', label: 'Updated' },
];

export function ContractsPage({ waitingForMe = false }: { waitingForMe?: boolean }) {
  const { user, organisation } = useMe();
  const { isAdmin, isOwner, isReviewer } = useRole();
  const nav = useNavigate();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [uploadOpen, setUploadOpen] = useState(false);
  const [flash, setFlash] = useState<Set<number>>(new Set());
  const directory = useDirectory();
  const counterparties = useQuery({ queryKey: ['counterparties'], queryFn: () => api.get<{ counterparties: Counterparty[] }>('/counterparties').then((r) => r.counterparties) });

  const get = (k: string) => params.get(k) ?? '';
  const statuses = get('status') ? (get('status').split(',') as Status[]) : [];
  const [search, setSearch] = useState(get('q'));
  const q = useDebounced(search, 300);
  useEffect(() => {
    if (q !== get('q')) update({ q, page: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const filters = {
    status: statuses,
    owner: get('owner'),
    reviewer: get('reviewer'),
    counterparty: get('counterparty'),
    deadline_from: get('deadline_from'),
    deadline_to: get('deadline_to'),
    deadline_soon: get('soon') === '1' ? 'true' : '',
    q: get('q'),
    waiting_for_me: waitingForMe ? 'true' : '',
  };
  const sort = get('sort') || (waitingForMe ? 'updated_at' : 'updated_at');
  const dir = (get('dir') || 'desc') as 'asc' | 'desc';
  const page = Number(get('page') || 1);
  const pageSize = Number(get('size') || 25);

  const list = useQuery({
    queryKey: ['contracts', 'list', filters, sort, dir, page, pageSize],
    queryFn: () => api.get<ListResponse>(`/contracts${qs({ ...filters, sort: sort === 'owner' ? 'updated_at' : sort, dir, page, page_size: pageSize })}`),
    placeholderData: keepPreviousData,
  });

  useSocketEvent<ContractChanged>('contract:changed', (e) => {
    if (!list.data?.items.some((c) => c.id === e.contractId)) return;
    setFlash((s) => new Set(s).add(e.contractId));
    setTimeout(() => setFlash((s) => {
      const n = new Set(s);
      n.delete(e.contractId);
      return n;
    }), 1600);
  });

  function update(changes: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  }
  function toggleStatus(s: Status) {
    const set = new Set(statuses);
    if (set.has(s)) set.delete(s);
    else set.add(s);
    update({ status: [...set].join(','), page: '' });
  }
  function sortBy(key: string) {
    if (key === 'owner') return;
    update({ sort: key, dir: sort === key && dir === 'asc' ? 'desc' : 'asc', page: '' });
  }
  async function exportCsv() {
    try {
      const { waiting_for_me, ...rest } = filters;
      const body = Object.fromEntries(Object.entries({ ...rest, waiting_for_me }).filter(([, v]) => v && (!Array.isArray(v) || v.length)));
      await api.post('/reports/exports', { filters: body });
      toast(<>Export started. We'll let you know when it's ready, or check <Link to="/exports">Exports</Link>.</>);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not start the export', 'error');
    }
  }

  const owners = useMemo(() => directory.data?.filter((u) => u.role !== 'reviewer') ?? [], [directory.data]);
  const reviewers = useMemo(() => directory.data?.filter((u) => u.role !== 'owner') ?? [], [directory.data]);
  const data = list.data;
  const activeFilters = Object.entries(filters).filter(([k, v]) => k !== 'waiting_for_me' && (Array.isArray(v) ? v.length : v)).length;

  const intro = waitingForMe
    ? 'Contracts that need your decision. Approve, send back for negotiation, or reject with a reason.'
    : isOwner
      ? 'The contracts you own. Upload a PDF to start a new one.'
      : isReviewer
        ? 'Contracts waiting for you and the ones you have already decided.'
        : `Every contract in ${organisation.name}.`;

  return (
    <div className="page">
      <PageHead
        title={waitingForMe ? 'Waiting for me' : 'Contracts'}
        actions={
          <>
            <button className="btn" onClick={exportCsv} disabled={!data?.total}>
              Export CSV
            </button>
            {(isOwner || isAdmin) && !waitingForMe && (
              <button className="btn primary" onClick={() => setUploadOpen(true)}>
                Upload contract
              </button>
            )}
          </>
        }
      >
        {intro}
      </PageHead>

      <section className="panel">
        {!waitingForMe && (
          <div className="chips" role="group" aria-label="Filter by state">
            {STATUS_ORDER.map((s) => (
              <button key={s} className={`chip ${statuses.includes(s) ? 'on' : ''}`} onClick={() => toggleStatus(s)} aria-pressed={statuses.includes(s)}>
                {STATUS_LABEL[s]}
              </button>
            ))}
            <button className={`chip ${filters.deadline_soon ? 'on' : ''}`} onClick={() => update({ soon: filters.deadline_soon ? '' : '1', page: '' })} aria-pressed={!!filters.deadline_soon}>
              Notice due within 30 days
            </button>
          </div>
        )}
        <div className="filters">
          <Field label="Search" className="wide">
            <input className="input" placeholder="Title or external reference" value={search} onChange={(e) => setSearch(e.target.value)} />
          </Field>
          {!isOwner && (
            <Field label="Owner">
              <select className="select" value={filters.owner} onChange={(e) => update({ owner: e.target.value, page: '' })}>
                <option value="">Anyone</option>
                {owners.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {isAdmin && (
            <Field label="Reviewer">
              <select className="select" value={filters.reviewer} onChange={(e) => update({ reviewer: e.target.value, page: '' })}>
                <option value="">Anyone</option>
                {reviewers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Counterparty">
            <select className="select" value={filters.counterparty} onChange={(e) => update({ counterparty: e.target.value, page: '' })}>
              <option value="">Any</option>
              {counterparties.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Notice deadline from" className="date">
            <input className="input" type="date" value={filters.deadline_from} onChange={(e) => update({ deadline_from: e.target.value, page: '' })} />
          </Field>
          <Field label="to" className="date">
            <input className="input" type="date" value={filters.deadline_to} onChange={(e) => update({ deadline_to: e.target.value, page: '' })} />
          </Field>
          {activeFilters > 0 && (
            <button className="btn ghost sm" style={{ marginBottom: 3 }} onClick={() => { setSearch(''); setParams({}, { replace: true }); }}>
              Clear filters
            </button>
          )}
        </div>

        {list.isLoading ? (
          <div className="empty"><Spinner /></div>
        ) : !data?.items.length ? (
          <Empty title={waitingForMe ? 'Nothing waiting for you' : 'No contracts match'}>
            {waitingForMe ? 'New approvals will appear here as soon as they are submitted.' : activeFilters ? 'Try removing a filter.' : isOwner ? 'Upload a PDF to create your first contract.' : null}
          </Empty>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="ledger">
              <thead>
                <tr>
                  {SORTABLE.map((c) => (
                    <th key={c.key} className={`${c.key !== 'owner' ? 'sortable' : ''} ${c.className ?? ''}`} onClick={() => sortBy(c.key)} aria-sort={sort === c.key ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}>
                      {c.label}
                      {sort === c.key && <span className="arrow">{dir === 'asc' ? '↑' : '↓'}</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.items.map((c) => (
                  <ContractRow key={c.id} c={c} today={data.today} flash={flash.has(c.id)} onOpen={() => nav(`/contracts/${c.id}`)} isMine={c.owner.id === user.id} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data && data.total > 0 && (
          <div className="table-foot">
            <span>
              <span className="num">{((page - 1) * pageSize + 1).toLocaleString()}</span>–<span className="num">{Math.min(page * pageSize, data.total).toLocaleString()}</span> of{' '}
              <span className="num">{data.total.toLocaleString()}</span> {list.isFetching && <Spinner />}
            </span>
            <div className="pager">
              <select className="select" style={{ width: 90, height: 28 }} value={pageSize} onChange={(e) => update({ size: e.target.value, page: '' })} aria-label="Rows per page">
                {[25, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n} / page
                  </option>
                ))}
              </select>
              <button className="btn sm" disabled={page <= 1} onClick={() => update({ page: String(page - 1) })}>
                Previous
              </button>
              <span className="num">
                {page} / {Math.max(1, Math.ceil(data.total / pageSize)).toLocaleString()}
              </span>
              <button className="btn sm" disabled={page * pageSize >= data.total} onClick={() => update({ page: String(page + 1) })}>
                Next
              </button>
            </div>
          </div>
        )}
      </section>
      <UploadDialog open={uploadOpen} onClose={() => setUploadOpen(false)} />
    </div>
  );
}

function ContractRow({ c, today, flash, onOpen, isMine }: { c: ContractListItem; today: string; flash: boolean; onOpen: () => void; isMine: boolean }) {
  const daysToDeadline = c.notice_deadline ? daysBetween(today, c.notice_deadline) : null;
  return (
    <tr className={`clickable ${flash ? 'flash' : ''}`} onClick={onOpen}>
      <td className="title-cell" style={{ maxWidth: 360 }}>
        <Link to={`/contracts/${c.id}`} onClick={(e) => e.stopPropagation()}>
          {c.title ?? <span className="muted">Untitled contract #{c.id}</span>}
        </Link>
        <div className="sub">
          {c.counterparty?.name ?? 'No counterparty yet'}
          {c.external_ref && <span className="mono"> · {c.external_ref}</span>}
        </div>
      </td>
      <td>
        <div className="stack-sm">
          <StatusPill status={c.status} />
          {c.processing_status === 'pending' || c.processing_status === 'processing' ? (
            <div className="processing small"><Spinner /> Reading PDF</div>
          ) : c.processing_status === 'failed' ? (
            <span className="tag brick">Reading failed</span>
          ) : c.status === 'in_review' && c.review_priority && c.review_priority !== 'normal' ? (
            <span className={`tag ${c.review_priority === 'urgent' || c.review_priority === 'high' ? 'ochre' : ''}`}>{PRIORITY_LABEL[c.review_priority]} priority</span>
          ) : null}
        </div>
      </td>
      <td className="ink-2">{isMine ? 'You' : c.owner.name}</td>
      <td className="r num">{fmtMoney(c.value)}</td>
      <td className="num">{fmtDate(c.end_date)}</td>
      <td>
        {c.notice_deadline ? (
          <>
            <span className={`num ${c.deadline_soon ? 'deadline-soon' : ''}`}>{fmtDate(c.notice_deadline)}</span>
            {c.deadline_soon && daysToDeadline !== null && <div className="small" style={{ color: '#8a560c' }}>{inDays(daysToDeadline)}</div>}
          </>
        ) : (
          <span className="muted">-</span>
        )}
      </td>
      <td className="muted small" title={c.updated_at}>
        {fmtRelative(c.updated_at)}
      </td>
    </tr>
  );
}
