import { webcrypto } from 'crypto';
import mongoose from 'mongoose';

if (!globalThis.crypto?.getRandomValues) {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    configurable: true,
  });
}

export async function connectDB(uri: string) {
  if (!uri) throw new Error('MONGODB_URI not provided');
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 30000,
  });
  console.log('Connected to MongoDB');
}

export function getDBStatus() {
  const states = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  return states[mongoose.connection.readyState] ?? 'unknown';
}

export function registerDBEventLogging() {
  mongoose.connection.on('connecting', () => {
    console.log('MongoDB connection: connecting');
  });

  mongoose.connection.on('connected', () => {
    console.log('MongoDB connection: connected');
  });

  mongoose.connection.on('disconnected', () => {
    console.warn('MongoDB connection: disconnected');
  });

  mongoose.connection.on('error', (error) => {
    console.error('MongoDB connection error:', error);
  });
}
