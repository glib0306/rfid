import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { verifyToken } from './auth.js';

/** Event names follow SRS 6.8. */
export type WsEvent =
  | 'student.entry' | 'student.exit'
  | 'access.granted' | 'access.denied'
  | 'gate.status.changed' | 'device.online' | 'device.offline'
  | 'occupancy.updated' | 'crowd.warning' | 'crowd.critical'
  | 'attendance.updated' | 'security.alert' | 'emergency.declared' | 'emergency.closed'
  | 'ai.forecast.updated' | 'passage.recorded' | 'room.event' | 'bus.event' | 'notification';

/** Which permission a client needs to receive each event. */
const eventPermission: Record<WsEvent, string> = {
  'student.entry': 'movement.read', 'student.exit': 'movement.read',
  'access.granted': 'movement.read', 'access.denied': 'security.read',
  'gate.status.changed': 'devices.read', 'device.online': 'devices.read', 'device.offline': 'devices.read',
  'occupancy.updated': 'crowd.read', 'crowd.warning': 'crowd.read', 'crowd.critical': 'crowd.read',
  'attendance.updated': 'attendance.read', 'security.alert': 'security.read',
  'emergency.declared': 'dashboard.read', 'emergency.closed': 'dashboard.read',
  'ai.forecast.updated': 'crowd.read', 'passage.recorded': 'crowd.read',
  'room.event': 'facilities.read', 'bus.event': 'transport.read', 'notification': 'parent.portal',
};

interface Client { ws: WebSocket; userId: number; permissions: Set<string> }
const clients = new Set<Client>();

export function attachWebSocket(server: Server) {
  const wss = new WebSocketServer({ server, path: '/ws/v1' });
  wss.on('connection', async (ws, req) => {
    const url = new URL(req.url ?? '', 'http://localhost');
    const token = url.searchParams.get('token');
    const user = token ? await verifyToken(token).catch(() => null) : null;
    if (!user) {
      ws.close(4401, 'unauthorized');
      return;
    }
    const client: Client = { ws, userId: user.id, permissions: new Set(user.permissions) };
    clients.add(client);
    ws.on('close', () => clients.delete(client));
    ws.send(JSON.stringify({ event: 'hello', data: { user: user.username }, at: new Date().toISOString() }));
  });
  // Keep connections alive through proxies and detect dead clients.
  setInterval(() => {
    for (const c of clients) if (c.ws.readyState === WebSocket.OPEN) c.ws.ping();
  }, 25_000).unref();
}

export function broadcast(event: WsEvent, data: unknown) {
  const msg = JSON.stringify({ event, data, at: new Date().toISOString() });
  const need = eventPermission[event];
  for (const c of clients) {
    if (c.ws.readyState === WebSocket.OPEN && c.permissions.has(need)) c.ws.send(msg);
  }
}

/** Sends an event to every open connection of one user (e.g. a parent's notifications). */
export function sendToUser(userId: number, event: WsEvent, data: unknown) {
  const msg = JSON.stringify({ event, data, at: new Date().toISOString() });
  for (const c of clients) if (c.userId === userId && c.ws.readyState === WebSocket.OPEN) c.ws.send(msg);
}
