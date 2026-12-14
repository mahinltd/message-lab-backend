import mongoose, { Document, Schema } from "mongoose";

export interface IIncomingSms extends Document {
  userId: mongoose.Types.ObjectId;
  deviceId: mongoose.Types.ObjectId;
  clientMessageId?: string | null;
  senderNumber: string;
  messageBody?: string;
  encryptedBody?: string;
  encryptionIv?: string;
  encryptionAuthTag?: string;
  simSubscriptionId?: string | null;
  receivedAt: Date;
  retentionExpiresAt?: Date | null;
  isRead: boolean;
  createdAt: Date;
}

const incomingSmsSchema = new Schema<IIncomingSms>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    deviceId: { type: Schema.Types.ObjectId, ref: "Device", required: true },
    clientMessageId: { type: String, trim: true, default: null },
    senderNumber: { type: String, required: true },
    messageBody: { type: String, maxlength: 2000 },
    encryptedBody: { type: String, select: false },
    encryptionIv: { type: String, select: false },
    encryptionAuthTag: { type: String, select: false },
    simSubscriptionId: { type: String, default: null },
    receivedAt: { type: Date, default: Date.now },
    retentionExpiresAt: { type: Date, default: null },
    isRead: { type: Boolean, default: false },
  },
  { timestamps: true }
);

incomingSmsSchema.index({ userId: 1, receivedAt: -1 });
incomingSmsSchema.index({ userId: 1, deviceId: 1, receivedAt: 1 });
incomingSmsSchema.index(
  { userId: 1, deviceId: 1, receivedAt: -1, _id: -1 },
  { name: "incoming_sms_device_cursor" }
);
incomingSmsSchema.index(
  { deviceId: 1, clientMessageId: 1 },
  {
    name: "device_client_message_unique",
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: "string" } },
  }
);
incomingSmsSchema.index(
  { retentionExpiresAt: 1 },
  { name: "incoming_sms_retention_ttl", expireAfterSeconds: 0 }
);

export const IncomingSms = mongoose.model<IIncomingSms>("IncomingSms", incomingSmsSchema);