export function ownerRow(identifier) {
  return { identifier, role: "Owner", products: [{ role: { slug: "owner", is_system: true } }] };
}

/** Identity and membership routes for fixtures where the caller can list every application. */
export function ownerMembershipResponse(url) {
  const { pathname } = new URL(url);
  const identifier = "owner@example.test";
  if (pathname === "/auth/v2/users/me/") return Response.json({ identifier });
  if (/^\/auth\/v2\/organizations\/[^/]+\/members\/$/.test(pathname)) {
    return Response.json([ownerRow(identifier)]);
  }
}
