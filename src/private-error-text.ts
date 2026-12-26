// The hosted supplier list is excluded from the public distribution.
export function containsPrivateName(_text: string): boolean {
  return false;
}

export function redactPrivateNames(text: string): string {
  return text;
}
