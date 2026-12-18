/**
 * Who may use the job time controls (run now, simulated date). Pure, so the
 * configuration cases can be checked without a server: only a signed-in user
 * listed in `STAGING_JOB_OPERATORS`, and only on a staging deployment.
 * Production and local deployments are always refused (the ticket restricts
 * the controls to staging; locally the process route and SQL serve tests).
 */

export type JobControlDeployment = "local" | "staging" | "production";

export type JobControlDecision =
  | { allowed: true }
  | {
      allowed: false;
      status: 401 | 403 | 404;
      reason: "not_staging" | "not_signed_in" | "not_an_operator";
    };

export const decideJobControlAccess = (input: {
  deployment: JobControlDeployment;
  /** Normalised entries of `STAGING_JOB_OPERATORS` (lower-case). */
  operators: readonly string[];
  user: { id: string; email?: string | null } | null;
}): JobControlDecision => {
  // Outside staging the controls do not exist.
  if (input.deployment !== "staging") {
    return { allowed: false, status: 404, reason: "not_staging" };
  }
  if (!input.user) {
    return { allowed: false, status: 401, reason: "not_signed_in" };
  }
  const operators = new Set(
    input.operators.map((entry) => entry.trim().toLowerCase()),
  );
  const userId = input.user.id.trim().toLowerCase();
  const email = input.user.email?.trim().toLowerCase() ?? "";
  const listed =
    (userId.length > 0 && operators.has(userId)) ||
    (email.length > 0 && operators.has(email));
  if (!listed) {
    return { allowed: false, status: 403, reason: "not_an_operator" };
  }
  return { allowed: true };
};
