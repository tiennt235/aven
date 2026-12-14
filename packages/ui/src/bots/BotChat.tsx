import type { Agent, AvenClient } from "@aven/protocol";

/**
 * The seam where a bot's chat plugs in. The chat view (chat/ChatView.tsx, its own PR) renders the agent's
 * conversation from watch_agent_chat; until it is on master, no chat exists and BotView shows the terminal
 * with no Chat/Terminal switch.
 */
export const botChatAvailable = (_agent: Agent): boolean => false;

export function BotChat(_props: { client: AvenClient | null; agent: Agent; visible: boolean; focusOnShow: boolean; label: string }) {
  return null;
}
