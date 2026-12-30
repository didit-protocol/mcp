/**
 * The privileged caller's own role, the permissions it holds and whether two-factor
 * authentication is on, as the auth service states them for a grant that keeps the privileged
 * identity. A privileged account is not one role: each privileged endpoint asks for a permission
 * of its own, so the server reads the list to offer a caller the privileged tools their role can
 * run and to explain a refusal (privileged-tools.ts).
 *
 * Each key is ABSENT, never empty or false, when the claims do not state it: unknown is not
 * "none" and not "off". A sign-in the server knows nothing about keeps every privileged tool
 * listed, with the backend as the gate it always is, and is never told to turn on what may
 * already be on. Both token verifiers read the claims through this one function.
 */
export function privilegedRole(claims: Record<string, unknown>): {
  privileged_role?: string;
  privileged_permissions?: string[];
  privileged_two_factor?: boolean;
} {
  if (claims.is_staff !== true) return {};

  return {
    ...(typeof claims.has_2fa_enabled === "boolean" ? { privileged_two_factor: claims.has_2fa_enabled } : {}),
    ...(typeof claims.staff_role === "string" && claims.staff_role ? { privileged_role: claims.staff_role } : {}),
    ...(Array.isArray(claims.staff_permissions)
      ? { privileged_permissions: claims.staff_permissions.filter((permission): permission is string => typeof permission === "string") }
      : {}),
  };
}
