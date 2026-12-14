import crypto from "crypto";
import { env } from "../config/env";
import { ApiError } from "./ApiError";

export interface EncryptedIncomingMessage {
  encryptedBody: string;
  encryptionIv: string;
  encryptionAuthTag: string;
}

function getEncryptionKey(): Buffer {
  const configuredKey = env.INCOMING_SMS_ENCRYPTION_KEY;
  if (!configuredKey) {
    throw ApiError.serviceUnavailable(
      "Incoming SMS encryption is not configured"
    );
  }

  return Buffer.from(configuredKey, "hex");
}

export function isIncomingSmsEncryptionConfigured(): boolean {
  return env.INCOMING_SMS_ENCRYPTION_KEY !== undefined;
}

export function encryptIncomingSmsBody(
  messageBody: string
): EncryptedIncomingMessage {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encryptedBody = Buffer.concat([
    cipher.update(messageBody, "utf8"),
    cipher.final(),
  ]);

  return {
    encryptedBody: encryptedBody.toString("base64"),
    encryptionIv: iv.toString("base64"),
    encryptionAuthTag: cipher.getAuthTag().toString("base64"),
  };
}

export function decryptIncomingSmsBody(message: {
  messageBody?: string | null;
  encryptedBody?: string | null;
  encryptionIv?: string | null;
  encryptionAuthTag?: string | null;
}): string {
  if (message.messageBody !== undefined && message.messageBody !== null) {
    return message.messageBody;
  }
  if (
    !message.encryptedBody ||
    !message.encryptionIv ||
    !message.encryptionAuthTag
  ) {
    throw ApiError.internal("Incoming SMS data is unreadable");
  }

  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      getEncryptionKey(),
      Buffer.from(message.encryptionIv, "base64")
    );
    decipher.setAuthTag(Buffer.from(message.encryptionAuthTag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(message.encryptedBody, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw ApiError.serviceUnavailable(
      "Incoming SMS encryption key is unavailable or invalid"
    );
  }
}
