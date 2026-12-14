// ?chat=working|ask|draft|long in the harness: the fix-login Claude Code agent with a realistic conversation
// (synthetic), in the given state. On a phone-sized window the tab opens as a chat; on desktop use the tab's switch.
import { AgentStatus, ChatRole } from "@aven/protocol";
import type { FakeDaemon } from "./fakeDaemon.js";

interface Msg {
  index: number;
  role: ChatRole;
  text?: string;
  atUnixMs?: bigint;
  tool?: { name: string; summary: string; input?: string; output?: string; done?: boolean; failed?: boolean };
}

const t0 = Date.UTC(2026, 11, 14, 7, 12);
const at = (min: number) => BigInt(t0 + min * 60_000);

function conversation(): Msg[] {
  const m: Omit<Msg, "index">[] = [
    { role: ChatRole.USER, text: "Fix the login redirect loop. It started after the session refactor; keep the cookie API as it is.", atUnixMs: at(0) },
    { role: ChatRole.ASSISTANT, text: "I'll start with how the session is restored on load.", atUnixMs: at(0.2) },
    { role: ChatRole.TOOL, tool: { name: "Read", summary: "Read session.ts", input: "/home/dev/aven/workspaces/aven/fix-login/src/auth/session.ts", output: "export async function restore() {\n  const token = await refreshToken();\n  ...", done: true } },
    { role: ChatRole.TOOL, tool: { name: "Grep", summary: "Searched for refreshToken", input: '{\n  "pattern": "refreshToken"\n}', output: "src/auth/session.ts:14\nsrc/auth/guard.ts:31", done: true } },
    { role: ChatRole.TOOL, tool: { name: "Bash", summary: "Ran pnpm test --filter auth", input: "pnpm test --filter auth", output: "FAIL src/auth/guard.test.ts\n  ✕ redirects once after login (31 ms)\n    Expected: 1 redirect\n    Received: 14 redirects", done: true, failed: true } },
    {
      role: ChatRole.ASSISTANT,
      text: "Found it. `refreshToken()` runs **before** the session cookie is written, so the guard sees no session and sends the browser back to `/login`:\n\n```ts\nconst token = await refreshToken(); // cookie not set yet\nsetSessionCookie(token);\n```\n\nThe fix:\n\n1. Write the cookie first, then refresh.\n2. Set its path to `/` (it was `/auth`, so other routes never saw it).\n3. Add a test for a single redirect.",
      atUnixMs: at(3),
    },
    { role: ChatRole.TOOL, tool: { name: "Edit", summary: "Edited session.ts", input: "src/auth/session.ts\n- const token = await refreshToken();\n- setSessionCookie(token);\n+ setSessionCookie(current);\n+ const token = await refreshToken();", output: "The file has been updated.", done: true } },
    { role: ChatRole.TOOL, tool: { name: "Edit", summary: "Edited cookies.ts", input: "src/auth/cookies.ts\n- path: \"/auth\",\n+ path: \"/\",", output: "The file has been updated.", done: true } },
    { role: ChatRole.TOOL, tool: { name: "Write", summary: "Wrote redirect.test.ts", input: "src/auth/redirect.test.ts\nit(\"redirects once after login\", ...)", output: "File created.", done: true } },
    { role: ChatRole.TOOL, tool: { name: "Bash", summary: "Ran pnpm test --filter auth", input: "pnpm test --filter auth", output: "✓ 13 passed", done: true } },
    { role: ChatRole.ASSISTANT, text: "Fixed: one redirect after login, and the 13 auth tests pass. Shall I run the whole suite before you push?", atUnixMs: at(6) },
    { role: ChatRole.USER, text: "yes, run everything", atUnixMs: at(9) },
    { role: ChatRole.TOOL, tool: { name: "Bash", summary: "Ran pnpm typecheck && pnpm test", input: "pnpm typecheck && pnpm test" } },
  ];
  return m.map((x, i) => ({ ...x, index: i }));
}

export function addChatSample(d: FakeDaemon, mode: string): string | undefined {
  const a = [...d.agents.values()].find((x) => x.kind === "claude-code" && x.prompt === "Fix the login redirect loop");
  if (!a) return undefined;
  const base = { kind: "claude-code", sessionId: a.sessionId, transcriptFound: true };
  const msgs = conversation();
  if (mode === "ask") {
    msgs[msgs.length - 1] = { ...msgs.at(-1)!, tool: { ...msgs.at(-1)!.tool!, name: "Bash", summary: "Ran rm -rf node_modules/.cache && pnpm test", input: "rm -rf node_modules/.cache && pnpm test" } };
    d.setChat(a.id, {
      messages: msgs,
      state: {
        ...base,
        status: AgentStatus.NEEDS_INPUT,
        statusDetail: "Allow Bash: rm -rf node_modules/.cache && pnpm test",
        options: [
          { number: 1, label: "Yes" },
          { number: 2, label: "Yes, and don't ask again for rm commands in /home/dev/aven/workspaces/aven/fix-login" },
          { number: 3, label: "No, and tell Claude what to do differently (esc)" },
        ],
      },
    });
    d.setAgentStatus(a.id, AgentStatus.NEEDS_INPUT, "Allow Bash: rm -rf node_modules/.cache && pnpm test");
  } else if (mode === "draft") {
    msgs.pop();
    d.setChat(a.id, { messages: msgs.slice(0, 11), state: { ...base, status: AgentStatus.IDLE, draft: true } });
    d.setAgentStatus(a.id, AgentStatus.IDLE, "Fixed: one redirect after login, and the 13 auth tests pass.");
  } else {
    d.setChat(a.id, { messages: msgs, state: { ...base, status: AgentStatus.WORKING, step: "Ran pnpm typecheck && pnpm test" } });
    d.setAgentStatus(a.id, AgentStatus.WORKING, "");
  }
  return a.sessionId;
}
