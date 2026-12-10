/** Brand hexes of the agent kinds' product marks, from Simple Icons; null: the mark is monochrome (currentColor). */
export const BRAND_HEX = { claude: "#D97757", openai: null, gemini: "#8E75B2" } as const;
export type Brand = keyof typeof BRAND_HEX;
