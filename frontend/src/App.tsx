import { useQuery, useQueryClient } from '@tanstack/react-query';
import { NavLink, Navigate, Route, Routes, Link } from 'react-router-dom';
import { AuthProvider, logout, useMe, useRole } from './lib/auth';
import { api } from './lib/api';
import { ROLE_LABEL } from './lib/format';
import { useConnected, useSocketEvent } from './lib/socket';
import { useToast } from './components/ui';
import { LoginPage } from './pages/Login';
import { ContractsPage } from './pages/Contracts';
import { ContractPage } from './pages/Contract';
import { CounterpartiesPage } from './pages/Counterparties';
import { RulesPage } from './pages/Rules';
import { ReportsPage } from './pages/Reports';
import { SettingsPage } from './pages/Settings';
import { AuditPage } from './pages/Audit';
import { ToolsPage } from './pages/Tools';
import { ExportsPage } from './pages/Exports';

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="*"
        element={
          <AuthProvider fallback={<Navigate to="/login" replace />}>
            <Shell />
          </AuthProvider>
        }
      />
    </Routes>
  );
}

function Shell() {
  const { user, organisation } = useMe();
  const { isAdmin, isReviewer, isOwner } = useRole();
  const qc = useQueryClient();
  const toast = useToast();
  const connected = useConnected();
  const waiting = useQuery({
    queryKey: ['contracts', 'waiting-count'],
    queryFn: () => api.get<{ total: number }>('/contracts?waiting_for_me=true&page_size=1').then((r) => r.total),
    enabled: !isOwner,
  });

  // Any change in the org refreshes lists and counts; the contract page handles its own.
  useSocketEvent('contract:changed', () => {
    qc.invalidateQueries({ queryKey: ['contracts'] });
  });
  useSocketEvent('contracts:bulk_changed', () => {
    qc.invalidateQueries({ queryKey: ['contracts'] });
    qc.invalidateQueries({ queryKey: ['contract'] });
  });
  useSocketEvent<{ id: number; status: string; rows?: number }>('export:updated', (e) => {
    qc.invalidateQueries({ queryKey: ['exports'] });
    if (e.status === 'done')
      toast(
        <>
          Your export is ready ({e.rows?.toLocaleString()} rows). <a href={`/api/reports/exports/${e.id}/download`}>Download CSV</a>
        </>,
      );
    if (e.status === 'failed') toast('An export failed. Try again from the Exports page.', 'error');
  });

  return (
    <div className="shell">
      <nav className="nav" aria-label="Main">
        <Link to="/contracts" className="wordmark">
          <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden>
            <rect width="32" height="32" rx="6" fill="#1f4a3f" />
            <path d="M10 25V9.5c0-.8.9-1.3 1.6-.8l3.4 2.4M10 17h8.5c2.5 0 4.5 2 4.5 4.5V25" fill="none" stroke="#f6f4ef" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>
            <b>Heron</b>
            <small>{organisation.name}</small>
          </span>
        </Link>

        <div className="nav-section">
          <span className="eyebrow">Work</span>
          <NavLink to="/contracts" end className="nav-link">
            Contracts
          </NavLink>
          {(isReviewer || isAdmin) && (
            <NavLink to="/approvals" className="nav-link">
              Waiting for me {waiting.data ? <span className="count">{waiting.data}</span> : null}
            </NavLink>
          )}
          {!isReviewer && (
            <NavLink to="/counterparties" className="nav-link">
              Counterparties
            </NavLink>
          )}
          <NavLink to="/exports" className="nav-link">
            Exports
          </NavLink>
        </div>

        {isAdmin && (
          <div className="nav-section">
            <span className="eyebrow">Organisation</span>
            <NavLink to="/reports" className="nav-link">
              Reports
            </NavLink>
            <NavLink to="/rules" className="nav-link">
              Approval rules
            </NavLink>
            <NavLink to="/audit" className="nav-link">
              Audit history
            </NavLink>
            <NavLink to="/settings" className="nav-link">
              Settings
            </NavLink>
            <NavLink to="/tools" className="nav-link">
              Daily check & tools
            </NavLink>
          </div>
        )}

        <div className="nav-foot">
          <div className="who">{user.name}</div>
          <div className="role">
            {ROLE_LABEL[user.role]} · {user.timezone}
          </div>
          <div className="row small muted" style={{ marginTop: 8 }} title={connected ? 'Live updates connected' : 'Reconnecting…'}>
            <span className="live-dot" style={connected ? undefined : { background: '#c9a24a', boxShadow: 'none' }} />
            {connected ? 'Live' : 'Reconnecting…'}
          </div>
          <div className="row" style={{ alignItems: 'center', gap: 4, marginTop: 6, marginLeft: -10 }}>
            {!isAdmin && (
              <NavLink to="/settings" className="btn sm ghost">
                Profile
              </NavLink>
            )}
            <button className="btn sm ghost" onClick={() => logout(qc)}>
              Sign out
            </button>
          </div>
        </div>
      </nav>

      <main className="main">
        <Routes>
          <Route path="/" element={<Navigate to="/contracts" replace />} />
          <Route path="/contracts" element={<ContractsPage />} />
          <Route path="/approvals" element={<ContractsPage waitingForMe />} />
          <Route path="/contracts/:id" element={<ContractPage />} />
          <Route path="/counterparties" element={<CounterpartiesPage />} />
          <Route path="/exports" element={<ExportsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          {isAdmin && (
            <>
              <Route path="/rules" element={<RulesPage />} />
              <Route path="/reports" element={<ReportsPage />} />
              <Route path="/audit" element={<AuditPage />} />
              <Route path="/tools" element={<ToolsPage />} />
            </>
          )}
          <Route path="*" element={<div className="page"><h1>Not found</h1><p className="muted">That page does not exist.</p></div>} />
        </Routes>
      </main>
    </div>
  );
}
