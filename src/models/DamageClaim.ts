import mongoose, { Schema } from 'mongoose';

export type DamageClaimStatus =
  | 'Submitted'
  | 'Disputed'
  | 'Approved'
  | 'Rejected';

export type DamageChargeStatus = 'NotTriggered' | 'Triggered';

export interface IDamageClaimPhoto {
  url: string;
  public_id: string;
}

export interface IDamageClaim {
  bookingId: mongoose.Types.ObjectId;
  vehicleId: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  renterId: mongoose.Types.ObjectId;
  description: string;
  claimedAmount: number;
  photos: IDamageClaimPhoto[];
  status: DamageClaimStatus;
  disputeWindowEndsAt: Date;
  disputeReason?: string | null;
  disputedAt?: Date | null;
  adminReviewNote?: string | null;
  reviewedBy?: mongoose.Types.ObjectId | null;
  reviewedAt?: Date | null;
  chargeStatus: DamageChargeStatus;
  chargeNote?: string | null;
  chargeTriggeredBy?: mongoose.Types.ObjectId | null;
  chargeTriggeredAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const DamageClaimPhotoSchema = new Schema<IDamageClaimPhoto>(
  {
    url: { type: String, required: true, trim: true },
    public_id: { type: String, required: true, trim: true },
  },
  { _id: false },
);

const DamageClaimSchema = new Schema<IDamageClaim>(
  {
    bookingId: {
      type: Schema.Types.ObjectId,
      ref: 'Booking',
      required: true,
      unique: true,
      index: true,
    },
    vehicleId: {
      type: Schema.Types.ObjectId,
      ref: 'Vehicle',
      required: true,
      index: true,
    },
    ownerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    renterId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    description: { type: String, required: true, trim: true },
    claimedAmount: { type: Number, required: true, min: 0 },
    photos: {
      type: [DamageClaimPhotoSchema],
      default: [],
    },
    status: {
      type: String,
      enum: ['Submitted', 'Disputed', 'Approved', 'Rejected'],
      default: 'Submitted',
      index: true,
    },
    disputeWindowEndsAt: { type: Date, required: true },
    disputeReason: { type: String, default: null, trim: true },
    disputedAt: { type: Date, default: null },
    adminReviewNote: { type: String, default: null, trim: true },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    chargeStatus: {
      type: String,
      enum: ['NotTriggered', 'Triggered'],
      default: 'NotTriggered',
    },
    chargeNote: { type: String, default: null, trim: true },
    chargeTriggeredBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    chargeTriggeredAt: { type: Date, default: null },
  },
  { timestamps: true },
);

DamageClaimSchema.index({ ownerId: 1, createdAt: -1 });
DamageClaimSchema.index({ renterId: 1, createdAt: -1 });
DamageClaimSchema.index({ status: 1, createdAt: -1 });

export const DamageClaim = mongoose.model<IDamageClaim>('DamageClaim', DamageClaimSchema);
export default DamageClaim;
