import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { avatarColour, initials, STATUS_LABEL } from '../lib/format';
import type { Status } from '../lib/types';

// ---------- toasts ----------

interface Toast {
  id: number;
  text: ReactNode;
  tone: 'info' | 'error';
}
const ToastContext = createContext<(text: ReactNode, tone?: Toast['tone']) => void>(() => undefined);
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: ReactNode, tone: Toast['tone'] = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'error' ? 8000 : 5000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone === 'error' ? 'error' : ''}`}>
            <div>{t.text}</div>
            <button aria-label="Dismiss" onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}>
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

// ---------- dialog ----------

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className={`dlg ${wide ? 'wide' : ''}`} onClose={onClose} onCancel={onClose}>
      {open && (
        <>
          <div className="dlg-head">
            <h2>{title}</h2>
            {description && <p>{description}</p>}
          </div>
          {children && <div className="dlg-body">{children}</div>}
          {footer && <div className="dlg-foot">{footer}</div>}
        </>
      )}
    </dialog>
  );
}

// ---------- small pieces ----------

export function StatusPill({ status, large }: { status: Status; large?: boolean }) {
  return <span className={`status ${status} ${large ? 'lg' : ''}`}>{large ? <span>{STATUS_LABEL[status]}</span> : STATUS_LABEL[status]}</span>;
}

export function Avatar({ id, name, small }: { id: number; name: string; small?: boolean }) {
  return (
    <span className={`avatar ${small ? 'sm' : ''}`} style={{ background: avatarColour(id) }} title={name} aria-label={name}>
      {initials(name)}
    </span>
  );
}

/** Three-segment confidence marker for values read from the PDF. */
export function Confidence({ value, source }: { value: number; source?: string | null }) {
  const level = value >= 0.85 ? 3 : value >= 0.6 ? 2 : value > 0 ? 1 : 0;
  const label = level === 3 ? 'High confidence' : level === 2 ? 'Medium confidence, worth a check' : level === 1 ? 'Low confidence, please check' : 'Not found in the document';
  return (
    <span className={`conf c${level}`} title={`${label} (${Math.round(value * 100)}%)${source ? `\nRead from: "${source.slice(0, 160)}"` : ''}`}>
      <i />
      <i />
      <i />
      <span className="sr-only">{label}</span>
    </span>
  );
}

export function Spinner() {
  return <span className="spinner" aria-label="Loading" />;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children && <div>{children}</div>}
    </div>
  );
}

export function Field({ label, hint, error, children, className }: { label: string; hint?: ReactNode; error?: string; children: ReactNode; className?: string }) {
  return (
    <label className={`field ${className ?? ''}`}>
      <span>{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
      {error && <span className="error-text">{error}</span>}
    </label>
  );
}

export function PageHead({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {children && <p>{children}</p>}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </header>
  );
}

export function ChangeList({ changes }: { changes: Record<string, unknown> | null }) {
  if (!changes) return null;
  const entries = Object.entries(changes);
  if (!entries.length) return null;
  const show = (v: unknown) => (v === null || v === undefined || v === '' ? '(empty)' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return (
    <ul className="changes">
      {entries.map(([k, v]) => {
        const label = k.replace(/_/g, ' ');
        if (v && typeof v === 'object' && 'from' in (v as object) && 'to' in (v as object)) {
          const c = v as { from: unknown; to: unknown };
          return (
            <li key={k}>
              {label}: <del>{show(c.from)}</del> → <ins>{show(c.to)}</ins>
            </li>
          );
        }
        return (
          <li key={k}>
            {label}: {show(v)}
          </li>
        );
      })}
    </ul>
  );
}

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
