import express from 'express';
import bcrypt from 'bcrypt';
import multer from 'multer';
import { deleteStoredFile, getUploadStorage, storeUploadedFile } from '../config/cloudinary';
import { AccountStatus, Role, User } from '../models/User';
import { signJwt } from '../utils/jwt';
import { authenticateJWT, AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/roles';
import { createStoredNotification } from '../services/pushNotifications';
import { emitToUser } from '../services/socketServer';

const router = express.Router();
const PUBLIC_ROLES: Role[] = ['Owner', 'Renter'];
const LICENSE_STATUSES = ['pending', 'verified', 'rejected'] as const;
const ACCOUNT_STATUSES: AccountStatus[] = ['active', 'suspended', 'banned'];
const uploadSingle = (fieldName: string) => (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  multer({ storage: getUploadStorage() }).single(fieldName)(req, res, next);
};

const serializeLicense = (license: any) => {
  if (!license?.url || !license?.public_id) {
    return null;
  }

  return {
    url: license.url,
    public_id: license.public_id,
    status: license.status ?? 'pending',
    rejectionReason: license.rejectionReason ?? undefined,
    reviewedAt: license.reviewedAt ?? undefined,
  };
};

const serializeUser = (user: any) => ({
  id: String(user._id),
  email: user.email,
  role: user.role,
  accountStatus: user.accountStatus ?? 'active',
  name: user.name ?? '',
  phone: user.phone ?? '',
  bio: user.bio ?? '',
  license: serializeLicense(user.license),
  documents: user.documents ?? [],
  notificationPreferences: {
    bookingUpdates: user.notificationPreferences?.bookingUpdates ?? true,
    chatMessages: user.notificationPreferences?.chatMessages ?? true,
    paymentAndClaims: user.notificationPreferences?.paymentAndClaims ?? true,
  },
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

router.post('/register', async (req, res, next) => {
  try {
    const { email, password, role, name, phone, bio } = req.body;
    if (!email || !password) return res.status(400).json({ message: 'Email and password required' });
    const existing = await User.findOne({ email });
    if (existing) return res.status(409).json({ message: 'Email already registered' });
    if (password.length < 8) return res.status(400).json({ message: 'Password must be at least 8 characters' });
    const normalizedRole: Role = PUBLIC_ROLES.includes(role) ? role : 'Renter';
    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash(password, salt);
    const user = new User({
      email,
      passwordHash: hash,
      role: normalizedRole,
      name,
      phone,
      bio,
    });
    await user.save();
    const token = signJwt({ id: user._id });
    res.status(201).json({ token, user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ message: 'Email and password required' });
    const user = await User.findOne({ email });
    if (!user) return res.status(401).json({ message: 'Invalid credentials' });
    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) return res.status(401).json({ message: 'Invalid credentials' });
    if (user.accountStatus === 'banned') {
      return res.status(403).json({ message: 'This account has been banned' });
    }
    if (user.accountStatus === 'suspended') {
      return res.status(403).json({ message: 'This account is currently suspended' });
    }
    const token = signJwt({ id: user._id });
    res.json({ token, user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.get('/me', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const user = await User.findById(req.userId).select('-passwordHash');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.put('/me', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const updates = {
      name: req.body.name,
      phone: req.body.phone,
      bio: req.body.bio,
    };
    const user = await User.findByIdAndUpdate(req.userId, updates, { returnDocument: 'after' }).select('-passwordHash');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

// Upload driver license image
router.post('/upload-license', authenticateJWT, uploadSingle('license'), async (req: AuthRequest, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });
    const existingUser = await User.findById(req.userId).select('license');
    if (!existingUser) return res.status(404).json({ message: 'User not found' });

    const { url, public_id } = await storeUploadedFile(req.file, req);
    if (!url || !public_id) return res.status(500).json({ message: 'Upload succeeded but response missing data' });

    if (existingUser.license?.public_id) {
      await deleteStoredFile(existingUser.license.public_id, existingUser.license.url).catch((error) => {
        console.error('Failed to delete previous license asset:', error);
      });
    }

    const user = await User.findByIdAndUpdate(
      req.userId,
      {
        license: {
          url,
          public_id,
          status: 'pending',
          rejectionReason: null,
          reviewedAt: null,
        },
      },
      { returnDocument: 'after' },
    ).select('-passwordHash');
    res.json({ user: user ? serializeUser(user) : null });
  } catch (err) {
    next(err);
  }
});

router.patch('/license-status/:userId', authenticateJWT, requireRole(['Admin']), async (req, res, next) => {
  try {
    const status = typeof req.body.status === 'string' ? req.body.status.trim().toLowerCase() : '';
    const rejectionReason = typeof req.body.rejectionReason === 'string'
      ? req.body.rejectionReason.trim()
      : '';

    if (!LICENSE_STATUSES.includes(status as typeof LICENSE_STATUSES[number])) {
      return res.status(400).json({ message: 'A valid license status is required' });
    }

    const update = {
      'license.status': status,
      'license.rejectionReason': status === 'rejected' ? rejectionReason || 'License did not pass manual review' : null,
      'license.reviewedAt': new Date(),
    };

    const user = await User.findOneAndUpdate(
      { _id: req.params.userId, 'license.url': { $exists: true } },
      update,
      { returnDocument: 'after' },
    ).select('-passwordHash');

    if (!user) return res.status(404).json({ message: 'User or uploaded license not found' });

    if (status === 'verified' || status === 'rejected') {
      createStoredNotification({
        recipientId: String(user._id),
        title: 'License review update',
        body:
          status === 'verified'
            ? "Your driver's license has been verified."
            : `Your driver's license was not approved: ${update['license.rejectionReason']}`,
        type: 'account',
      }).catch((error) => {
        console.error('Failed to notify user of license decision:', error);
      });
    }

    emitToUser(String(user._id), 'user:changed', {
      reason: 'license-status',
      user: serializeUser(user),
    });

    res.json({ user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/upload-document', authenticateJWT, uploadSingle('document'), async (req: AuthRequest, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    const { url, public_id } = await storeUploadedFile(req.file, req);
    const label = typeof req.body.label === 'string' ? req.body.label.trim() : '';

    if (!url || !public_id) return res.status(500).json({ message: 'Upload succeeded but response missing data' });

    const user = await User.findByIdAndUpdate(
      req.userId,
      {
        $push: {
          documents: {
            url,
            public_id,
            label: label || 'Supporting document',
          },
        },
      },
      { returnDocument: 'after' },
    ).select('-passwordHash');

    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.delete('/documents/:documentId', authenticateJWT, async (req: AuthRequest, res, next) => {
  try {
    const existingUser = await User.findById(req.userId).select('documents');
    if (!existingUser) return res.status(404).json({ message: 'User not found' });

    const document = existingUser.documents?.find((item: any) => String(item._id) === req.params.documentId);
    if (document?.public_id) {
      await deleteStoredFile(document.public_id, document.url).catch((error) => {
        console.error('Failed to delete supporting document asset:', error);
      });
    }

    const user = await User.findByIdAndUpdate(
      req.userId,
      {
        $pull: {
          documents: { _id: req.params.documentId },
        },
      },
      { returnDocument: 'after' },
    ).select('-passwordHash');

    res.json({ user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.get('/users', authenticateJWT, requireRole(['Admin']), async (_req, res, next) => {
  try {
    const users = await User.find().select('-passwordHash').sort({ createdAt: -1 });
    res.json({ users: users.map(serializeUser) });
  } catch (err) {
    next(err);
  }
});

router.patch(
  '/users/:userId/status',
  authenticateJWT,
  requireRole(['Admin']),
  async (req: AuthRequest, res, next) => {
    try {
      const { userId } = req.params;
      const accountStatus =
        typeof req.body.accountStatus === 'string' ? req.body.accountStatus : '';

      if (!ACCOUNT_STATUSES.includes(accountStatus as AccountStatus)) {
        return res.status(400).json({ message: 'A valid account status is required' });
      }

      const user = await User.findByIdAndUpdate(
        userId,
        { accountStatus },
        { returnDocument: 'after' },
      ).select('-passwordHash');

      if (!user) return res.status(404).json({ message: 'User not found' });
      res.json({ user: serializeUser(user) });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
