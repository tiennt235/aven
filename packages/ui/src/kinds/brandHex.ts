/** Brand hexes of the product marks (agent kinds and the tools Aven opens or runs), from Simple Icons; null: the mark is monochrome (currentColor). */
export const BRAND_HEX = { claude: "#D97757", openai: null, gemini: "#8E75B2", obsidian: "#7C3AED", coder: null, tailscale: null, telegram: "#26A5E4" } as const;
export type Brand = keyof typeof BRAND_HEX;
