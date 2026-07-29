import mongoose, { Schema } from 'mongoose';

export type BookingStatus =
  | 'Pending'
  | 'Confirmed'
  | 'Active'
  | 'Completed'
  | 'Cancelled';
export type BookingMessageSenderRole = 'system' | 'owner' | 'renter';
export type BookingMessageKind = 'standard' | 'status' | 'blocked-contact';

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface IBookingMessage {
  senderRole: BookingMessageSenderRole;
  kind: BookingMessageKind;
  body: string;
  createdAt: Date;
}

export interface IBookingModeration {
  blockedContactAttempts: number;
  lastBlockedContactAt?: Date | null;
  flaggedForReview: boolean;
  flaggedForReviewAt?: Date | null;
}

export interface IBooking {
  vehicleId: mongoose.Types.ObjectId;
  ownerId: mongoose.Types.ObjectId;
  renterId: mongoose.Types.ObjectId;
  status: BookingStatus;
  startDate: string;
  endDate: string;
  totalDays: number;
  totalAmount: number;
  ownerPayout: number;
  pickupPointId: string;
  dropoffPointId: string;
  vehicleTitleSnapshot: string;
  vehicleLocationSnapshot: string;
  ownerNameSnapshot: string;
  renterNameSnapshot: string;
  notes: string;
  messages: IBookingMessage[];
  moderation: IBookingModeration;
  createdAt: Date;
  updatedAt: Date;
}

const BookingMessageSchema = new Schema<IBookingMessage>(
  {
    senderRole: {
      type: String,
      enum: ['system', 'owner', 'renter'],
      required: true,
    },
    kind: {
      type: String,
      enum: ['standard', 'status', 'blocked-contact'],
      default: 'standard',
      required: true,
    },
    body: { type: String, required: true, trim: true },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const BookingModerationSchema = new Schema<IBookingModeration>(
  {
    blockedContactAttempts: { type: Number, default: 0, min: 0 },
    lastBlockedContactAt: { type: Date, default: null },
    flaggedForReview: { type: Boolean, default: false },
    flaggedForReviewAt: { type: Date, default: null },
  },
  { _id: false },
);

const BookingSchema = new Schema<IBooking>(
  {
    vehicleId: { type: Schema.Types.ObjectId, ref: 'Vehicle', required: true, index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    renterId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    status: {
      type: String,
      enum: ['Pending', 'Confirmed', 'Active', 'Completed', 'Cancelled'],
      default: 'Pending',
      index: true,
    },
    startDate: {
      type: String,
      required: true,
      validate: {
        validator: (value: string) => ISO_DATE_PATTERN.test(value),
        message: 'Start date must use the YYYY-MM-DD format',
      },
    },
    endDate: {
      type: String,
      required: true,
      validate: {
        validator: (value: string) => ISO_DATE_PATTERN.test(value),
        message: 'End date must use the YYYY-MM-DD format',
      },
    },
    totalDays: { type: Number, required: true, min: 1 },
    totalAmount: { type: Number, required: true, min: 0 },
    ownerPayout: { type: Number, required: true, min: 0 },
    pickupPointId: { type: String, required: true, trim: true },
    dropoffPointId: { type: String, required: true, trim: true },
    vehicleTitleSnapshot: { type: String, required: true, trim: true },
    vehicleLocationSnapshot: { type: String, required: true, trim: true },
    ownerNameSnapshot: { type: String, required: true, trim: true },
    renterNameSnapshot: { type: String, required: true, trim: true },
    notes: { type: String, default: '', trim: true },
    messages: {
      type: [BookingMessageSchema],
      default: [],
    },
    moderation: {
      type: BookingModerationSchema,
      default: () => ({
        blockedContactAttempts: 0,
        lastBlockedContactAt: null,
        flaggedForReview: false,
        flaggedForReviewAt: null,
      }),
    },
  },
  { timestamps: true },
);

BookingSchema.index({ vehicleId: 1, startDate: 1, endDate: 1 });

export const Booking = mongoose.model<IBooking>('Booking', BookingSchema);
export default Booking;
