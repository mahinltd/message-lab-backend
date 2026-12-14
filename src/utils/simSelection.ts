import { ApiError } from "./ApiError";

interface AvailableSim {
  subscriptionId: string;
  enabled: boolean;
}

export function resolveSimSubscriptionId(
  sims: AvailableSim[],
  defaultSubscriptionId: string | null | undefined,
  requestedSubscriptionId: string | null | undefined
): string | null {
  if (sims.length === 0) {
    if (requestedSubscriptionId) {
      throw ApiError.badRequest("No SIMs are available on this device");
    }
    return null;
  }

  const enabledSims = sims.filter((sim) => sim.enabled);
  if (enabledSims.length === 0) {
    throw ApiError.badRequest("No enabled SIM is available on this device");
  }

  const selectedSubscriptionId =
    requestedSubscriptionId ?? defaultSubscriptionId ?? null;
  if (selectedSubscriptionId === null) {
    throw ApiError.badRequest("No default SIM is configured on this device");
  }

  const selectedSim = enabledSims.find(
    (sim) => sim.subscriptionId === selectedSubscriptionId
  );
  if (!selectedSim) {
    throw ApiError.badRequest("Selected SIM is unavailable or disabled");
  }

  return selectedSim.subscriptionId;
}
