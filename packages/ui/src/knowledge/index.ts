export { VaultSettings, type VaultSettingsProps } from "./VaultSettings.js";
export { KnowledgePanel, type KnowledgePanelProps } from "./KnowledgePanel.js";
export { terminalSource, type KnowledgeClient, type KnowledgeSource, type TranscriptsClient } from "./model.js";
export { KnowledgeGraph, LocalGraph, noteId, projectId as graphProjectId, obsidianUrl, type KnowledgeGraphProps, type LocalGraphProps } from "./graph/index.js";
export type { KnowledgePageProps, KnowledgeTab } from "./KnowledgePage.js"; // the component: LazyKnowledgePage.js, so its code stays in its own chunk
export { CandidateStore, candidates, useDraftCount, type Candidate, type CandidateSource, type CandidateStatus, type ResolveSource, type SourceLink } from "./candidates.js";
