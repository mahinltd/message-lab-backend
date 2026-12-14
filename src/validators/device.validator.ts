import { z } from "zod";

export const simSubscriptionIdSchema = z
  .union([
    z.string().trim().min(1).max(128),
    z.number().int().nonnegative().safe(),
  ])
  .transform(String);

export const reportedSimSchema = z.object({
  slot: z.number().int().min(0).max(16),
  subscriptionId: simSubscriptionIdSchema,
  carrier: z.string().max(100),
  phoneNumber: z.string().max(20).nullable(),
  networkType: z.string().max(50),
  signalLevel: z.number().int().min(0).max(4),
});

export const reportedSimsSchema = z
  .array(reportedSimSchema)
  .max(16)
  .superRefine((sims, context) => {
    const subscriptions = new Set<string>();
    const slots = new Set<number>();
    sims.forEach((sim, index) => {
      if (subscriptions.has(sim.subscriptionId)) {
        context.addIssue({
          code: "custom",
          message: "Duplicate SIM subscriptionId",
          path: [index, "subscriptionId"],
        });
      }
      if (slots.has(sim.slot)) {
        context.addIssue({
          code: "custom",
          message: "Duplicate SIM slot",
          path: [index, "slot"],
        });
      }
      subscriptions.add(sim.subscriptionId);
      slots.add(sim.slot);
    });
  });

export const generatePairingCodeSchema = z.object({
  deviceName: z
    .string()
    .min(2, "Device name must be at least 2 characters")
    .max(100, "Device name must not exceed 100 characters")
    .trim(),
});

export const pairDeviceSchema = z.object({
  pairingCode: z
    .string()
    .length(6, "Pairing code must be exactly 6 digits")
    .regex(/^[0-9]{6}$/, "Pairing code must contain only digits"),
  clientDeviceId: z
    .string()
    .min(8, "Client device ID must be at least 8 characters")
    .max(128, "Client device ID must not exceed 128 characters")
    .trim(),
  deviceName: z
    .string()
    .min(2, "Device name must be at least 2 characters")
    .max(100)
    .trim(),
  deviceModel: z.string().max(100).optional().or(z.literal("")),
  androidVersion: z.string().max(50).optional().or(z.literal("")),
  appVersion: z.string().max(50).optional().or(z.literal("")),
  idempotencyKey: z.string().min(8).max(64).optional(),
});

export const heartbeatSchema = z.object({
  batteryLevel: z.number().min(0).max(100).optional(),
  isCharging: z.boolean().optional(),
  networkType: z.string().max(50).optional(),
  hasSim: z.boolean().optional(),
  smsPermissionGranted: z.boolean().optional(),
  isSmsCapable: z.boolean().optional(),
  appVersion: z.string().max(50).optional(),
  backgroundAllowed: z.boolean().optional(),
  sims: reportedSimsSchema.optional(),
});

export const deviceGatewaySchema = z.object({
  enabled: z.boolean(),
});

export const renameDeviceSchema = z.object({
  deviceName: z.string().trim().min(2).max(100),
});

export const incomingSmsConsentSchema = z.object({
  enabled: z.boolean(),
});

export const updateDeviceSimsSchema = z.object({
  defaultSubscriptionId: simSubscriptionIdSchema.nullable().optional(),
  sims: z
    .array(
      z.object({
        subscriptionId: simSubscriptionIdSchema,
        enabled: z.boolean(),
      })
    )
    .max(16)
    .superRefine((sims, context) => {
      const subscriptionIds = new Set<string>();
      sims.forEach((sim, index) => {
        if (subscriptionIds.has(sim.subscriptionId)) {
          context.addIssue({
            code: "custom",
            message: "Duplicate SIM subscriptionId",
            path: [index, "subscriptionId"],
          });
        }
        subscriptionIds.add(sim.subscriptionId);
      });
    })
    .optional(),
});

export type GeneratePairingCodeInput = z.infer<typeof generatePairingCodeSchema>;
export type PairDeviceInput = z.infer<typeof pairDeviceSchema>;
export type HeartbeatInput = z.infer<typeof heartbeatSchema>;