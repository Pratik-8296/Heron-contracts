import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../lib/api';
import { Field } from '../components/ui';

const DEMO = [
  { email: 'admin@kestrel.example', label: 'Kestrel · Admin' },
  { email: 'owner@kestrel.example', label: 'Kestrel · Contract owner' },
  { email: 'legal@kestrel.example', label: 'Kestrel · Legal reviewer' },
  { email: 'admin@marlowpike.example', label: 'Marlow & Pike · Admin' },
];

export function LoginPage() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/login', { email, password });
      await qc.invalidateQueries({ queryKey: ['me'] });
      nav('/contracts', { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not sign in.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login-form">
        <div className="wordmark" style={{ padding: 0, marginBottom: 40 }}>
          <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden>
            <rect width="32" height="32" rx="6" fill="#1f4a3f" />
            <path d="M10 25V9.5c0-.8.9-1.3 1.6-.8l3.4 2.4M10 17h8.5c2.5 0 4.5 2 4.5 4.5V25" fill="none" stroke="#f6f4ef" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <b>Heron Contracts</b>
        </div>
        <form onSubmit={submit} className="stack">
          <div>
            <h1>Sign in</h1>
            <p className="ink-2" style={{ margin: '8px 0 6px' }}>
              Use your work email and password.
            </p>
          </div>
          <Field label="Email">
            <input className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
          </Field>
          <Field label="Password">
            <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
          {error && <div className="callout brick">{error}</div>}
          <button className="btn primary" style={{ width: '100%', height: 38 }} disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <div className="demo-accounts">
          <div className="eyebrow" style={{ marginBottom: 8 }}>
            Demo accounts · password Heron-demo-2026
          </div>
          {DEMO.map((d) => (
            <button
              key={d.email}
              type="button"
              onClick={() => {
                setEmail(d.email);
                setPassword('Heron-demo-2026');
              }}
            >
              <span>{d.label}</span>
              <span className="mono muted">{d.email}</span>
            </button>
          ))}
        </div>
      </div>
      <aside className="login-art" aria-hidden>
        <div className="lines" />
        <div className="eyebrow" style={{ color: '#a9c6ba' }}>
          Contract lifecycle
        </div>
        <blockquote>Every renewal date, every notice period, every approval, on the record.</blockquote>
        <div style={{ fontSize: 13, color: '#a9c6ba', maxWidth: '44ch' }}>
          Upload a contract and Heron reads its key terms, routes it to the right people in legal, and makes sure the date to renew or end it is never missed.
        </div>
      </aside>
    </div>
  );
}
