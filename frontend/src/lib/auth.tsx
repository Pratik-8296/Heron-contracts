import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { api } from './api';
import { closeSocket } from './socket';
import type { DirectoryUser, Me } from './types';

const AuthContext = createContext<Me | null>(null);

export function useMe(): Me {
  const me = useContext(AuthContext);
  if (!me) throw new Error('useMe outside AuthProvider');
  return me;
}

export function useRole() {
  const { user } = useMe();
  return { isAdmin: user.role === 'admin', isOwner: user.role === 'owner', isReviewer: user.role === 'reviewer', role: user.role };
}

export function AuthProvider({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/me'), retry: false, staleTime: 60_000 });
  useEffect(() => {
    const onUnauthorized = () => {
      closeSocket();
      qc.setQueryData(['me'], null);
    };
    window.addEventListener('heron:unauthorized', onUnauthorized);
    return () => window.removeEventListener('heron:unauthorized', onUnauthorized);
  }, [qc]);
  if (isLoading) return null;
  if (error || !data) return <>{fallback}</>;
  return <AuthContext.Provider value={data}>{children}</AuthContext.Provider>;
}

export function useDirectory() {
  return useQuery({ queryKey: ['directory'], queryFn: () => api.get<{ users: DirectoryUser[] }>('/directory').then((r) => r.users), staleTime: 5 * 60_000 });
}

export async function logout(qc: ReturnType<typeof useQueryClient>) {
  await api.post('/auth/logout').catch(() => undefined);
  closeSocket();
  qc.clear();
  location.href = '/login';
}
