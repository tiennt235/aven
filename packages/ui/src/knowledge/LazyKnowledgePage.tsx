import { lazyView } from "../lazyView.js";
import type { KnowledgePageProps } from "./KnowledgePage.js";

/** KnowledgePage with its code in a chunk of its own. */
export const KnowledgePage = lazyView<KnowledgePageProps>("knowledge view", () => import("./KnowledgePage.js").then((m) => m.KnowledgePage));
