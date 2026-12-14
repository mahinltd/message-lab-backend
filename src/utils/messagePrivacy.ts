interface CampaignMessage {
  campaignName?: string | null;
  messageBody?: string;
}

const LEGACY_OTP_CAMPAIGN_NAME = "OTP Verification";

export function redactOtpCampaign<T extends CampaignMessage>(campaign: T): T {
  if (campaign.campaignName !== LEGACY_OTP_CAMPAIGN_NAME) {
    return campaign;
  }

  return {
    ...campaign,
    messageBody: "[OTP message hidden]",
  };
}
