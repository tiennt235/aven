import { CheckSquare, CornerDownRight, MessageCircleQuestionMark, Split } from "lucide-react";
import { BoardItemKind, type BoardItem } from "@aven/protocol";
import { GitPullRequestIcon } from "@primer/octicons-react";
import { Icon, ICON, Octicon } from "../icons.js";
import { fromEvent } from "./model.js";

const glyphs = {
  [BoardItemKind.UNSPECIFIED]: CheckSquare,
  [BoardItemKind.ACTION]: CheckSquare,
  [BoardItemKind.DECISION]: Split,
  [BoardItemKind.QUESTION]: MessageCircleQuestionMark,
  [BoardItemKind.FOLLOW_UP]: CornerDownRight,
};

/** An item's kind; GitHub's own mark for the ones that come from a pull request. */
export function ItemIcon({ item }: { item: BoardItem }) {
  return fromEvent(item) ? <Octicon icon={GitPullRequestIcon} size={ICON.sm} /> : <Icon icon={glyphs[item.kind] ?? CheckSquare} size={ICON.sm} />;
}
