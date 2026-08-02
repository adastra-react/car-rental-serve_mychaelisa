import { Server as HttpServer } from 'http';
import jwt from 'jsonwebtoken';
import { Server, Socket } from 'socket.io';

type SocketAuthPayload = {
  id: string;
};

let io: Server | null = null;

function getSocketRoom(userId: string) {
  return `user:${userId}`;
}

export function initializeSocketServer(server: HttpServer) {
  io = new Server(server, {
    cors: {
      origin: '*',
    },
  });

  io.use((socket: Socket, next) => {
    const token =
      typeof socket.handshake.auth?.token === 'string'
        ? socket.handshake.auth.token
        : '';
    const secret = process.env.JWT_SECRET;

    if (!token || !secret) {
      next(new Error('Unauthorized'));
      return;
    }

    try {
      const payload = jwt.verify(token, secret) as SocketAuthPayload;
      socket.data.userId = payload.id;
      next();
    } catch (_error) {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    const userId =
      typeof socket.data.userId === 'string' ? socket.data.userId : null;

    if (!userId) {
      socket.disconnect(true);
      return;
    }

    socket.join(getSocketRoom(userId));
  });

  return io;
}

export function emitToUser(
  userId: string,
  eventName:
    | 'bookings:changed'
    | 'notifications:changed'
    | 'claims:changed'
    | 'reviews:changed'
    | 'payouts:changed'
    | 'user:changed',
  payload: Record<string, unknown> = {},
) {
  io?.to(getSocketRoom(userId)).emit(eventName, payload);
}

export function emitToUsers(
  userIds: string[],
  eventName:
    | 'bookings:changed'
    | 'notifications:changed'
    | 'claims:changed'
    | 'reviews:changed'
    | 'payouts:changed'
    | 'user:changed',
  payload: Record<string, unknown> = {},
) {
  Array.from(new Set(userIds.filter(Boolean))).forEach((userId) => {
    emitToUser(userId, eventName, payload);
  });
}
