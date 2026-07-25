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
    // useNewUrlParser and useUnifiedTopology are default in recent mongoose versions
  });
  console.log('Connected to MongoDB');
}

export function getDBStatus() {
  const states = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  return states[mongoose.connection.readyState] ?? 'unknown';
}
