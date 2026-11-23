export type Route = { selfId: string; kind: 'private' | 'group'; userId: string; groupId?: string };
export type IncomingImage = { file: string; url?: string; summary?: string };
export type IncomingFile = { id: string; name: string; size?: number };
export type TaskFile = { path: string; name: string; sha256: string; size: number };
/** A verified, locally staged image; remote URLs and sender supplied paths are never desktop attachments. */
export type DesktopImage = { path: string; name: string; mimeType: string; sha256: string; size: number };
export type QuotedMessage = { senderId: string; senderName?: string; text: string; images: IncomingImage[] };
export type IncomingMessage = Route & { messageId: string; text: string; segments: {type:string; data:Record<string,unknown>}[]; mentioned?: boolean; senderName?: string; images?: IncomingImage[]; files?: IncomingFile[]; replyToId?: string };
export type GroupReplyPolicy = { probability: number; cooldownSeconds: number };
export type GenerationSettings = { model?: string; thinkingLevel?: string };
export type PersonaProfile = { id: string; name: string; content: string; createdAt: number; updatedAt: number };
export type ConversationSession = {
  key: string; selfId: string; kind: 'private' | 'group'; peerId: string;
  binding?: DesktopBinding; personaId?: string | null; createdAt: number; updatedAt: number;
};
export type TaskStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'uncertain' | 'cancelled';
export type DesktopProject = { id: string; name: string };
export type DesktopBinding = {
  endpoint: string;
  targetId: string;
  targetTitle: string;
  conversationKey: string;
  conversationTitle: string;
  project?: DesktopProject;
};
export type DesktopSnapshot = {
  targetId: string;
  targetTitle: string;
  conversationKey: string;
  conversationTitle: string;
  draft: string;
  busy: boolean;
  waiting: boolean;
  error?: string;
  messages: { role: 'user' | 'assistant'; text: string; key: string; parts?: number; hasMath?: boolean; mermaidPreviews?: string[] }[];
};
export type ReplyWatchAnchor = { turn: number; prompt: string; replies: number };
export type DesktopResult = { text: string; desktopText?: boolean; status: 'completed' | 'waiting' | 'failed' | 'uncertain'; error?: string; images?: DesktopImage[]; followup?:ReplyWatchAnchor;
  question?:{turn:number;prompt:string;question:import('./desktop-questions.js').DesktopQuestion};
  approval?:{turn:number;prompt:string;approvals:import('./approvals.js').DesktopApproval[]} };
