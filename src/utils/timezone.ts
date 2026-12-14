function getZonedParts(
  date: Date,
  timeZone: string
): Record<string, number> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  return Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)])
  );
}

function getTimeZoneOffset(date: Date, timeZone: string): number {
  const parts = getZonedParts(date, timeZone);
  return (
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second
    ) - date.getTime()
  );
}

export function getStartOfDayInTimeZone(
  date: Date,
  timeZone: string
): Date {
  const parts = getZonedParts(date, timeZone);
  const localMidnightAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day);
  let timestamp = localMidnightAsUtc;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const adjusted = localMidnightAsUtc - getTimeZoneOffset(new Date(timestamp), timeZone);
    if (adjusted === timestamp) break;
    timestamp = adjusted;
  }

  return new Date(timestamp);
}
