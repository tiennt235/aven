import type { AvenClient } from "@aven/protocol";

/**
 * GitHub owner avatars as data: URLs, fetched once per owner per session
 * through the host daemon (it caches them on disk). null: none, the caller
 * shows the monogram. Failures are not retried until the page reloads; the
 * daemon remembers misses for an hour anyway.
 */
const cache = new Map<string, Promise<string | null>>();
const done = new Map<string, string | null>();

function toBase64(data: Uint8Array): string {
  let s = "";
  for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(s);
}

export function loadAvatar(client: AvenClient, owner: string): Promise<string | null> {
  const key = owner.toLowerCase();
  let p = cache.get(key);
  if (!p) {
    p = client.getGithubAvatar(owner).then(
      (a) => (a.data.length > 0 && a.contentType.startsWith("image/") ? `data:${a.contentType};base64,${toBase64(a.data)}` : null),
      () => null,
    );
    p.then((url) => done.set(key, url));
    cache.set(key, p);
  }
  return p;
}

/** The avatar when it already loaded (first paint without a flash), undefined when not yet known. */
export function cachedAvatar(owner: string): string | null | undefined {
  return done.get(owner.toLowerCase());
}

/** Tests. */
export function resetAvatars(): void {
  cache.clear();
  done.clear();
}
