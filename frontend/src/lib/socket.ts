import { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';

export interface ContractChanged {
  contractId: number;
  version: number;
  status: string;
  by: string;
  kind: string;
}

let socket: Socket | null = null;

/** One websocket per tab. Websocket-only, so it works behind a round-robin load balancer. */
export function getSocket(): Socket {
  if (!socket) {
    socket = io({ path: '/socket.io', transports: ['websocket'], withCredentials: true });
  }
  return socket;
}

export function closeSocket() {
  socket?.disconnect();
  socket = null;
}

export function useSocketEvent<T>(event: string, handler: (payload: T) => void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const s = getSocket();
    const fn = (p: T) => ref.current(p);
    s.on(event, fn);
    return () => {
      s.off(event, fn);
    };
  }, [event]);
}

export function useConnected(): boolean {
  const [connected, setConnected] = useState(() => getSocket().connected);
  useEffect(() => {
    const s = getSocket();
    const on = () => setConnected(true);
    const off = () => setConnected(false);
    s.on('connect', on);
    s.on('disconnect', off);
    return () => {
      s.off('connect', on);
      s.off('disconnect', off);
    };
  }, []);
  return connected;
}

export interface Viewer {
  userId: number;
  name: string;
  role: string;
}

/** Joins a contract's room, keeps presence alive and returns who else is viewing. */
export function usePresence(contractId: number): Viewer[] {
  const [viewers, setViewers] = useState<Viewer[]>([]);
  useEffect(() => {
    const s = getSocket();
    const join = () => s.emit('contract:watch', contractId);
    const onPresence = (p: { contractId: number; viewers: Viewer[] }) => {
      if (p.contractId === contractId) setViewers(p.viewers);
    };
    s.on('presence', onPresence);
    s.on('connect', join);
    if (s.connected) join();
    const ping = setInterval(() => s.emit('presence:ping'), 30_000);
    return () => {
      clearInterval(ping);
      s.off('presence', onPresence);
      s.off('connect', join);
      s.emit('contract:unwatch', contractId);
    };
  }, [contractId]);
  return viewers;
}
