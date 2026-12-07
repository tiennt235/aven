import { useEffect, useRef, useState, type FormEvent } from "react";

export interface PairPageProps {
  /** The URL fragment (location.hash), which carries a pairing secret. */
  hash: string;
  /** Removes the secret from the address bar once read. */
  clearHash: () => void;
  /** Goes to the app after pairing. */
  done: () => void;
  fetch?: typeof fetch;
  defaultName?: string;
}

type Body = { secret: string } | { code: string };

/** A guess at a device name from the user agent, editable by the user. */
export function guessDeviceName(ua: string): string {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Linux/.test(ua)) return "Linux";
  return "Browser";
}

/**
 * Pairs this browser with the host daemon: with the one-time secret from
 * a pairing link (#secret), or with the 8-character code typed in. The
 * daemon answers with an HttpOnly cookie.
 */
export function PairPage({ hash, clearHash, done, fetch: doFetch = fetch, defaultName = "Browser" }: PairPageProps) {
  const secret = hash.replace(/^#/, "");
  const [name, setName] = useState(defaultName);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // StrictMode runs effects twice; a secret works only once.
  const tried = useRef(false);

  const submit = async (body: Body) => {
    setBusy(true);
    setError(null);
    try {
      const resp = await doFetch("/api/pair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, name }),
      });
      const out = (await resp.json().catch(() => ({}))) as { error?: string };
      if (resp.ok) return done();
      setError(out.error ?? `Pairing failed (HTTP ${resp.status})`);
    } catch {
      setError("Cannot reach the Aven daemon. Check that your VPN is connected.");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!secret || tried.current) return;
    tried.current = true;
    clearHash();
    void submit({ secret });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (code.trim()) void submit({ code });
  };

  return (
    <main style={{ maxWidth: 360, margin: "15vh auto", padding: 16, fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: 22 }}>Pair with Aven</h1>
      {secret && busy ? (
        <p>Pairing…</p>
      ) : (
        <form onSubmit={onSubmit}>
          <p>Enter the code shown in the Aven desktop app (Settings → Remote access).</p>
          <label style={{ display: "block", marginBottom: 12 }}>
            Code
            <input
              aria-label="Code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoCapitalize="characters"
              autoComplete="one-time-code"
              maxLength={12}
              style={{ display: "block", width: "100%", fontSize: 20, letterSpacing: 2 }}
            />
          </label>
          <label style={{ display: "block", marginBottom: 12 }}>
            Device name
            <input aria-label="Device name" value={name} onChange={(e) => setName(e.target.value)} style={{ display: "block", width: "100%" }} />
          </label>
          <button type="submit" disabled={busy || !code.trim()}>
            Pair
          </button>
        </form>
      )}
      {error && (
        <p role="alert" style={{ color: "#e5484d" }}>
          {error}
        </p>
      )}
    </main>
  );
}
