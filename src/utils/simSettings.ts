import { IDeviceSim, IReportedSim } from "../models/Device";
import { ApiError } from "./ApiError";

export interface SimSettingUpdate {
  defaultSubscriptionId?: string | null;
  sims?: Array<{ subscriptionId: string; enabled: boolean }>;
}

export function mergeReportedSims(
  currentSims: IDeviceSim[],
  currentDefaultSubscriptionId: string | null | undefined,
  reportedSims: IReportedSim[]
): { sims: IDeviceSim[]; defaultSubscriptionId: string | null } {
  const sims = reportedSims.map((reportedSim) => {
    const previous = currentSims.find(
      (sim) => sim.subscriptionId === reportedSim.subscriptionId
    );
    return { ...reportedSim, enabled: previous?.enabled ?? true };
  });
  const currentDefault = currentDefaultSubscriptionId ?? null;
  const retainsDefault = sims.some(
    (sim) => sim.subscriptionId === currentDefault && sim.enabled
  );
  const defaultSubscriptionId = retainsDefault
    ? currentDefault
    : currentDefault !== null || currentSims.length === 0
      ? sims.find((sim) => sim.enabled)?.subscriptionId ?? null
      : null;

  return { sims, defaultSubscriptionId };
}

export function applySimSettings(
  currentSims: IDeviceSim[],
  currentDefaultSubscriptionId: string | null | undefined,
  input: SimSettingUpdate
): { sims: IDeviceSim[]; defaultSubscriptionId: string | null } {
  const sims = currentSims.map((sim) => ({ ...sim }));

  for (const setting of input.sims || []) {
    const sim = sims.find(
      (candidate) => candidate.subscriptionId === setting.subscriptionId
    );
    if (!sim) {
      throw ApiError.badRequest("SIM subscriptionId is not available on this device");
    }
    sim.enabled = setting.enabled;
  }

  let defaultSubscriptionId =
    input.defaultSubscriptionId === undefined
      ? currentDefaultSubscriptionId ?? null
      : input.defaultSubscriptionId;

  if (defaultSubscriptionId !== null) {
    const selectedDefault = sims.find(
      (sim) => sim.subscriptionId === defaultSubscriptionId
    );
    if (!selectedDefault || !selectedDefault.enabled) {
      if (input.defaultSubscriptionId !== undefined) {
        throw ApiError.badRequest("Default SIM must be enabled and available");
      }
      defaultSubscriptionId =
        sims.find((sim) => sim.enabled)?.subscriptionId ?? null;
    }
  }

  return { sims, defaultSubscriptionId };
}
