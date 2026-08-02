import mongoose, { Schema, Document } from 'mongoose';

export type Role = 'Owner' | 'Renter' | 'Admin';
export type LicenseStatus = 'pending' | 'verified' | 'rejected';
export type AccountStatus = 'active' | 'suspended' | 'banned';

export interface IUser extends Document {
  email: string;
  passwordHash: string;
  role: Role;
  accountStatus: AccountStatus;
  name?: string;
  phone?: string;
  bio?: string;
  license?: {
    url: string;
    public_id: string;
    status: LicenseStatus;
    rejectionReason?: string | null;
    reviewedAt?: Date | null;
  } | null;
  documents?: Array<{
    url: string;
    public_id: string;
    label?: string;
  }>;
  pushTokens?: string[];
  notificationPreferences?: {
    bookingUpdates: boolean;
    chatMessages: boolean;
    paymentAndClaims: boolean;
  };
  averageRating?: number;
  reviewCount?: number;
  createdAt: Date;
  updatedAt: Date;
}

const UserSchema: Schema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['Owner', 'Renter', 'Admin'], default: 'Renter' },
    accountStatus: {
      type: String,
      enum: ['active', 'suspended', 'banned'],
      default: 'active',
    },
    name: { type: String },
    phone: { type: String },
    bio: { type: String },
    license: {
      url: String,
      public_id: String,
      status: {
        type: String,
        enum: ['pending', 'verified', 'rejected'],
        default: 'pending',
      },
      rejectionReason: { type: String, default: null },
      reviewedAt: { type: Date, default: null },
    },
    documents: [
      {
        url: String,
        public_id: String,
        label: String,
      },
    ],
    pushTokens: {
      type: [String],
      default: [],
    },
    notificationPreferences: {
      bookingUpdates: { type: Boolean, default: true },
      chatMessages: { type: Boolean, default: true },
      paymentAndClaims: { type: Boolean, default: true },
    },
    averageRating: { type: Number, default: 0, min: 0, max: 5 },
    reviewCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);

export const User = mongoose.model<IUser>('User', UserSchema);
export default User;
