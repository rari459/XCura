import type { EligibleProvider } from "@/lib/config";

import { ProviderUnavailableError } from "./types";

export interface RealProviderVerificationRecord {
  provider: EligibleProvider;
  verified: false;
  reason: string;
}

/**
 * Real provider adapters must fail closed until policy, authentication, and $0 quota
 * eligibility are explicitly verified in Milestone M4. No paid fallback is permitted.
 */
export function assertRealProviderUnavailable(provider: EligibleProvider): never {
  throw new ProviderUnavailableError(
    provider,
    "PROVIDER_UNVERIFIED_FAIL_CLOSED",
    `Real provider "${provider}" is disabled and fails closed until capability and policy verification is completed in M4. Paid fallback is forbidden.`,
  );
}

export function getRealProviderStatus(provider: EligibleProvider): RealProviderVerificationRecord {
  return {
    provider,
    verified: false,
    reason: "Unverified in M0; fails closed by design until M4 capability probe.",
  };
}
