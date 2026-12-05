import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, qs } from '../lib/api';
import { CATEGORY_LABEL, fmtCompact, fmtDate, fmtMoney, fmtMonth } from '../lib/format';
import type { Category } from '../lib/types';
import { Field, PageHead, Spinner } from '../components/ui';

type Range = {
  from: string;
  to: string;
}

function RangeInputs({ value, onChange, hint }: { value: Range; onChange: (r: Range) => void; hint: string }) {
  return (
    <div className="row wrap" style={{ alignItems: 'flex-end' }}>
      <Field label="From"><input className="input" type="date" value={value.from} onChange={(e) => onChange({ ...value, from: e.target.value })} /></Field>
      <Field label="To"><input className="input" type="date" value={value.to} onChange={(e) => onChange({ ...value, to: e.target.value })} /></Field>
      {(value.from || value.to) && <button className="btn ghost sm" style={{ marginBottom: 3 }} onClick={() => onChange({ from: '', to: '' })}>Reset</button>}
      <span className="small muted" style={{ marginBottom: 8 }}>{hint}</span>
    </div>
  );
}

export function ReportsPage() {
  return (
    <div className="page">
      <PageHead title="Reports">Where the organisation's commitments sit, and how long legal review takes. Values are in your organisation's currency.</PageHead>
      <div className="stack">
        <Deadlines />
        <div className="grid-2" style={{ gridTemplateColumns: '1.3fr 1fr', alignItems: 'start' }}>
          <ByCategory />
          <ApprovalTime />
        </div>
      </div>
    </div>
  );
}

function Deadlines() {
  const [range, setRange] = useState<Range>({ from: '', to: '' });
  const q = useQuery({
    queryKey: ['report', 'deadlines', range],
    queryFn: () => api.get<{ from: string; to: string; months: { month: string; count: number; total_value: number }[] }>(`/reports/notice-deadlines${qs(range)}`),
  });
  const max = Math.max(1, ...(q.data?.months.map((m) => m.count) ?? [1]));
  const total = q.data?.months.reduce((s, m) => s + m.count, 0) ?? 0;
  const value = q.data?.months.reduce((s, m) => s + m.total_value, 0) ?? 0;
  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Upcoming notice deadlines</h2>
          <div className="small muted">Active contracts by the month their notice deadline falls in</div>
        </div>
        <div className="row" style={{ gap: 28 }}>
          <div className="stat" style={{ padding: 0, textAlign: 'right' }}><div className="big" style={{ fontSize: 28 }}>{total.toLocaleString()}</div><div className="lab">contracts</div></div>
          <div className="stat" style={{ padding: 0, textAlign: 'right' }}><div className="big" style={{ fontSize: 28 }}>{fmtCompact(value)}</div><div className="lab">total value</div></div>
        </div>
      </div>
      <div className="panel-body">
        <RangeInputs value={range} onChange={setRange} hint={q.data ? `Showing ${fmtDate(q.data.from)} to ${fmtDate(q.data.to)}` : 'Default: the next 12 months'} />
        {q.isLoading ? <Spinner /> : (
          <div className="bars" role="img" aria-label="Notice deadlines per month">
            {q.data?.months.map((m) => (
              <div key={m.month} className="bar-col" title={`${fmtMonth(m.month)}: ${m.count} contracts, ${fmtMoney(m.total_value)}`}>
                <span className="val">{m.count || ''}</span>
                <Link
                  to={`/contracts?status=active&deadline_from=${m.month}-01&deadline_to=${m.month}-31`}
                  className={`bar ${m.count ? '' : 'zero'}`}
                  style={{ height: `${(m.count / max) * 100}%` }}
                  aria-label={`${fmtMonth(m.month)}: ${m.count}`}
                />
                <span className="lbl">{fmtMonth(m.month)}</span>
                <span className="lbl" style={{ color: 'var(--ink-2)' }}>{m.total_value ? fmtCompact(m.total_value) : '-'}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function ByCategory() {
  const [range, setRange] = useState<Range>({ from: '', to: '' });
  const q = useQuery({
    queryKey: ['report', 'category', range],
    queryFn: () => api.get<{ categories: { category: Category | 'uncategorised'; count: number; total_value: number }[] }>(`/reports/value-by-category${qs(range)}`),
  });
  const max = Math.max(1, ...(q.data?.categories.map((c) => c.total_value) ?? [1]));
  return (
    <section className="panel">
      <div className="panel-head"><div><h2>Active contract value by category</h2><div className="small muted">With a range: contracts in force at any point during it</div></div></div>
      <div className="panel-body">
        <RangeInputs value={range} onChange={setRange} hint="" />
        <div style={{ marginTop: 10 }}>
          {q.isLoading ? <Spinner /> : q.data?.categories.map((c) => (
            <div key={c.category} className="hbar">
              <span>{c.category === 'uncategorised' ? 'Not set' : CATEGORY_LABEL[c.category]}<span className="muted small"> · {c.count.toLocaleString()}</span></span>
              <span className="track"><span className="fill" style={{ display: 'block', width: `${(c.total_value / max) * 100}%` }} /></span>
              <span className="num" style={{ textAlign: 'right' }}>{fmtMoney(c.total_value)}</span>
            </div>
          ))}
          {q.data && !q.data.categories.length && <div className="muted small">No Active contracts in this range.</div>}
        </div>
      </div>
    </section>
  );
}

function ApprovalTime() {
  const [range, setRange] = useState<Range>({ from: '', to: '' });
  const q = useQuery({
    queryKey: ['report', 'approval-time', range],
    queryFn: () => api.get<{ from: string; to: string; count: number; average_days: number | null; min_days: number | null; max_days: number | null; months: { month: string; count: number; average_days: number }[] }>(`/reports/approval-time${qs(range)}`),
  });
  const d = q.data;
  const max = Math.max(1, ...(d?.months.map((m) => m.average_days) ?? [1]));
  return (
    <section className="panel">
      <div className="panel-head"><div><h2>Time to approval</h2><div className="small muted">From first submission to Ready to sign</div></div></div>
      <div className="panel-body">
        <RangeInputs value={range} onChange={setRange} hint={d ? `${fmtDate(d.from)} to ${fmtDate(d.to)}` : 'Default: the last 12 months'} />
        {q.isLoading ? <Spinner /> : d && (
          <>
            <div className="row" style={{ gap: 32, margin: '14px 0 6px', alignItems: 'flex-end' }}>
              <div className="stat" style={{ padding: 0 }}>
                <div className="big">{d.average_days ?? '-'}<span style={{ fontSize: 16, marginLeft: 6, color: 'var(--ink-3)' }}>days</span></div>
                <div className="lab">average, across {d.count.toLocaleString()} contracts</div>
              </div>
              {d.count > 0 && <div className="small ink-2">Fastest {d.min_days} d · slowest {d.max_days} d</div>}
            </div>
            {d.months.length > 1 && (
              <div className="bars" style={{ height: 120 }}>
                {d.months.map((m) => (
                  <div key={m.month} className="bar-col" title={`${fmtMonth(m.month)}: ${m.average_days} days over ${m.count} contracts`}>
                    <span className="bar" style={{ height: `${(m.average_days / max) * 100}%`, background: 'var(--slate)' }} />
                    <span className="lbl">{fmtMonth(m.month).split(' ')[0]}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
