export function maskMessageText(text: string): string {
  return text.replace(/\d+/g, "[redacted]");
}

export function messagePreview(
  text: string,
  type: "otp" | "campaign" | "received"
): string {
  return type === "otp" ? "[OTP message hidden]" : maskMessageText(text);
}
