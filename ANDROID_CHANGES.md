# Android app changes required for the backend contract

## Connection and pairing

- Use `https://api.messagelab.tech` as the production API base URL. Do not use the design prototype's other server address.
- Pairing is initiated from the signed-in web account, not by logging into the Android app. The user creates a pairing code/QR in the dashboard. The app scans the QR or accepts the 6-digit code and calls `POST /api/v1/device-agent/pair` without a user Bearer token.
- Send `pairingCode`, a persistent `clientDeviceId` (8–128 characters), `deviceName`, and optional `deviceModel`, `androidVersion`, `appVersion`, and `idempotencyKey`. Keep the returned `deviceToken` in Android secure storage and send it as `Authorization: DeviceToken <deviceToken>`.
- Handle pairing error codes `PAIRING_CODE_INVALID`, `PAIRING_CODE_EXPIRED`, and `DEVICE_LIMIT_REACHED` distinctly. Preserve existing per-IP brute-force handling; do not loop/retry wrong codes automatically.
- Save and display the returned stable `deviceId`. Copy/share the ID without exposing the device token.

## Heartbeat, home, and gateway

- Continue REST polling; no WebSocket is required. Poll `GET /api/v1/device-agent/dashboard` for gateway state, server status, device name, heartbeat, today's counts, queue count, SIM list, and server time. The server uses the user's saved timezone or Asia/Dhaka for "today". The phone decides whether to show online/connecting, latency, battery, and background-running warnings.
- Send `POST /api/v1/device-agent/heartbeat` with supported optional fields: `batteryLevel`, `isCharging`, `networkType`, `hasSim`, `smsPermissionGranted`, `isSmsCapable`, `appVersion`, `backgroundAllowed`, and `sims`.
- `sims` is optional for old app compatibility. When sent, each item is `{ slot, subscriptionId, carrier, phoneNumber, networkType, signalLevel }`; `phoneNumber` may be `null`. Use stable Android subscription IDs, not SIM slot as the subscription ID.
- Use `PATCH /api/v1/device-agent/gateway` with `{ "enabled": true|false }` to pause/resume sending. Heartbeat must not turn sending back on. While paused, continue heartbeats and polling; `/sms/next` returns no job and queued messages remain queued.
- Rename with `PATCH /api/v1/device-agent/device` and `{ "deviceName": "..." }`.

## SIM selection

- Read settings from `GET /api/v1/device-agent/sims`. Update with `PATCH /api/v1/device-agent/sims`, for example:

  ```json
  {
    "defaultSubscriptionId": "123",
    "sims": [{ "subscriptionId": "123", "enabled": true }]
  }
  ```

- Send the selected `simSubscriptionId` when creating a bulk/single/OTP send. A job also includes `simSubscriptionId`; use it for the Android SMS API. Report the SIM actually used as `simSubscriptionId` in `POST /api/v1/device-agent/sms/report`.
- If no SIM is enabled/available, show the API error and do not silently select a disabled SIM.

## Job delivery and de-duplication

- Keep polling `GET /api/v1/device-agent/sms/next`; report each attempt to `POST /api/v1/device-agent/sms/report` with `jobId`, `status: "sent"|"failed"`, optional `failureReason`, and the actual `simSubscriptionId`.
- Persist a local unique record keyed by `jobId` before calling Android's SMS send API. Atomically move local state from `received` to `sending`, and then to `sent` or `failed` when the platform result is known. If a job ID is seen again, do not send it again when it is already `sending`, `sent`, or otherwise has an uncertain prior send. Report a stored `sent`/`failed` result; keep an uncertain `sending` job for reconciliation instead of blindly resending.
- Retain this de-duplication record across app restarts and device reboots. Do not blindly resend uncertain sends: a crash can happen after carrier submission but before the report reaches the server, so exactly-once delivery cannot be guaranteed by HTTP retries alone.
- For OTP jobs, check `otpExpiresAt` immediately before sending. If expired, do not send and report a failure. Never retry an OTP from the message log; use the existing OTP resend flow.
- Handle `503` by keeping local job state safe and retrying the API later with backoff. Do not bypass authentication, OTP, or rate-limit errors.

## Inbound SMS and consent

- Forwarding is opt-in and off by default. The app can read its own consent with `GET /api/v1/device-agent/incoming-sms-consent` and change it with `PATCH /api/v1/device-agent/incoming-sms-consent` using DeviceToken auth and `{ "enabled": true|false }`. The existing authenticated web route `PATCH /api/v1/devices/:deviceId/incoming-sms-consent` remains available. Explain that received message text is stored encrypted and automatically deleted after 30 days. Disabling consent stops future uploads but does not delete prior messages.
- For reliable uploads, persist incoming messages locally until accepted and post batches to `POST /api/v1/device-agent/sms/inbound`:

  ```json
  {
    "messages": [
      {
        "clientMessageId": "persistent-local-uuid",
        "sender": "+8801712345678",
        "body": "Message text",
        "receivedAt": "2026-09-07T19:00:00.000Z",
        "simSubscriptionId": "123"
      }
    ]
  }
  ```

- Send 1–100 messages per batch. Reuse the same `clientMessageId` on retries; do not generate a new ID when retrying an upload. On success, the response data is `{ "accepted": ["persistent-local-uuid"], "rejected": [{ "clientMessageId": "bad-item", "reason": "INVALID_MESSAGE" }] }`. Remove only IDs listed in `accepted`; keep rejected items for correction or user resolution. Existing stored IDs are accepted again without creating a second record. A duplicate ID repeated within a batch is rejected as `DUPLICATE_CLIENT_MESSAGE_ID`.
- Handle `403` as consent not enabled and `503` as encryption unavailable; pause uploads and preserve local unsent items. Do not include message bodies or OTPs in application logs, analytics, crash reports, or notification previews sent to the backend.

## Message log and retry

- Use `GET /api/v1/device-agent/messages?filter=all&limit=30` and follow `nextCursor` for pagination. Supported filters are `all`, `sent`, `received`, and `failed`; optional `search` matches phone number or message text.
- Each item uses `address`, `preview`, `sim`, and `type` (as well as `id`, `direction`, `status`, `failureReason`, `timestamp`, and `canRetry`). Display the server-provided `preview`; never reconstruct full text from a job payload or infer OTP status from text. OTP previews are hidden and digit sequences are redacted. `sim` is the actual SIM subscription ID or `null`. "All" includes queued, processing, sending, unknown, and other job statuses.
- Show Retry only when `canRetry` is true. Call `POST /api/v1/device-agent/messages/:id/retry`; an optional `Idempotency-Key` may be sent. A repeated tap must keep the same job ID and must not trigger a second SMS. OTP jobs, cancelled jobs, and non-failed jobs cannot be retried.
- The owner web inbox is `GET /api/v1/sms/inbox`; deletion uses `DELETE /api/v1/sms/inbox/:id`. The Android upload endpoint is device-token authenticated and remains scoped to the paired device and its owner.

## App-only behavior

Appearance, torch, local notification permission, and Android background-service warnings remain app-only. Continue showing local permission status and prompting the user as needed; do not send permission secrets or message text in telemetry.
