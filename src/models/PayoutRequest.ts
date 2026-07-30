import mongoose, { Schema } from 'mongoose';

export type PayoutRequestStatus = 'Pending' | 'Processed';

export interface IPayoutRequest {
  ownerId: mongoose.Types.ObjectId;
  amount: number;
  status: PayoutRequestStatus;
  referenceNote?: string | null;
  requestedAt: Date;
  processedAt?: Date | null;
  processedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const PayoutRequestSchema = new Schema<IPayoutRequest>(
  {
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    amount: { type: Number, required: true, min: 1 },
    status: {
      type: String,
      enum: ['Pending', 'Processed'],
      default: 'Pending',
      index: true,
    },
    referenceNote: { type: String, default: null, trim: true },
    requestedAt: { type: Date, default: Date.now },
    processedAt: { type: Date, default: null },
    processedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

PayoutRequestSchema.index({ ownerId: 1, createdAt: -1 });
PayoutRequestSchema.index({ status: 1, createdAt: -1 });

export const PayoutRequest = mongoose.model<IPayoutRequest>('PayoutRequest', PayoutRequestSchema);
export default PayoutRequest;
