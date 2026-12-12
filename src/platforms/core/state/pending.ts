import type { Platform } from "../types.js";

const SLACK_PENDING_ACCOUNT_KEY_PREFIX = "pending-slack-";
const GMAIL_PENDING_ACCOUNT_KEY_PREFIX = "pending-gmail-";
export function isGeneratedPendingAccountKey(platform: Platform, accountKey: string): boolean {
  if (platform === "gmail") {
    return accountKey.startsWith(GMAIL_PENDING_ACCOUNT_KEY_PREFIX);
  }
  if (platform === "slack") {
    return accountKey.startsWith(SLACK_PENDING_ACCOUNT_KEY_PREFIX);
  }
  return false;
}

export function isHiddenGeneratedPendingIntegrationRow(row: {
  platform: Platform;
  account_key: string;
  auth_state: string;
}): boolean {
  return (
    isGeneratedPendingAccountKey(row.platform, row.account_key) &&
    row.auth_state !== "requested" &&
    row.auth_state !== "in_progress"
  );
}
