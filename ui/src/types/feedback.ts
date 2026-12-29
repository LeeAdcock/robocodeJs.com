// Wire shapes of player feedback (server/src/services/FeedbackService.ts,
// api/feedback.ts and the feedback routes in api/admin.ts).

export type FeedbackKind = 'bug' | 'idea' | 'confusing' | 'other';
export type FeedbackStatus = 'new' | 'done' | 'archived';

export interface FeedbackItem {
  id: string;
  userId: string;
  userName: string | null;
  // Present only when the player agreed to be emailed.
  email: string | null;
  kind: FeedbackKind;
  message: string;
  contactOk: boolean;
  page: string | null;
  appId: string | null;
  version: string;
  userAgent: string | null;
  status: FeedbackStatus;
  createdTimestamp: string;
}

// GET /api/admin/feedback
export interface AdminFeedbackList {
  status: FeedbackStatus;
  counts: Record<FeedbackStatus, number>;
  pageSize: number;
  items: FeedbackItem[];
}
