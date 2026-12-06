export type ContentFormat = "carousel" | "video" | "single";
export type ContentAngle = "storytelling" | "soft-sell" | "hard-sell";
export type ContentStatus = "idea" | "draft" | "scheduled" | "posted";

export interface ContentItem {
  id: number;
  chatId: number;
  format: ContentFormat;
  angle: ContentAngle;
  pillar: string;
  draft: string;
  status: ContentStatus;
  scheduledDate: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewContentItem {
  chatId: number;
  format: ContentFormat;
  angle: ContentAngle;
  pillar?: string;
  draft?: string;
  status?: ContentStatus;
  scheduledDate?: string | null;
}

export type ContentPatch = Partial<Pick<ContentItem, "format" | "angle" | "pillar" | "draft" | "status" | "scheduledDate">>;