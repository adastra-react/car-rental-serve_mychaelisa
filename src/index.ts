import path from 'path';
import http from 'http';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { connectDB, getDBStatus, registerDBEventLogging } from './config/db';
import { configureCloudinary, shouldUseCloudinary } from './config/cloudinary';
import authRoutes from './routes/auth';
import bookingRoutes from './routes/bookings';
import damageClaimRoutes from './routes/damageClaims';
import notificationRoutes from './routes/notifications';
import payoutRoutes from './routes/payouts';
import pickupPointRoutes from './routes/pickupPoints';
import { initializeSocketServer } from './services/socketServer';
import vehicleRoutes from './routes/vehicles';

dotenv.config();

const app = express();
const server = http.createServer(app);
app.use(cors());
app.use(express.json());
registerDBEventLogging();

// Configure Cloudinary only when explicitly enabled; otherwise use local uploads for MVP.
if (shouldUseCloudinary()) {
  configureCloudinary(process.env.CLOUDINARY_CLOUD_NAME, process.env.CLOUDINARY_API_KEY, process.env.CLOUDINARY_API_SECRET);
}

app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));
app.use('/auth', authRoutes);
app.use('/bookings', bookingRoutes);
app.use('/damage-claims', damageClaimRoutes);
app.use('/notifications', notificationRoutes);
app.use('/payouts', payoutRoutes);
app.use('/pickup-points', pickupPointRoutes);
app.use('/vehicles', vehicleRoutes);

app.get('/health', (_req, res) => {
  res.json({
    status: getDBStatus() === 'connected' ? 'ok' : 'degraded',
    uptime: process.uptime(),
    database: getDBStatus(),
  });
});

// Basic error handler
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(err.status || 500).json({ message: err.message || 'Internal Server Error' });
});

const port = Number(process.env.PORT) || 5001;

async function startServer() {
  const mongoUri = process.env.MONGODB_URI;

  try {
    await connectDB(mongoUri!);
    initializeSocketServer(server);

    server.listen(port, () => {
      console.log(`Server listening on port ${port}`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

void startServer();
