/** Base URL for this server calling its own API; independent of NEXTAUTH_URL. */
export function selfUrl(): string {
  return `http://127.0.0.1:${process.env.PORT || 3000}`;
}
