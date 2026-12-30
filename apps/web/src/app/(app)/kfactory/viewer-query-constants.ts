export const KFACTORY_VIEWER_TABS = {
  documents: 'documents',
  execution: 'execution',
} as const;
export type KFactoryViewerTab = (typeof KFACTORY_VIEWER_TABS)[keyof typeof KFACTORY_VIEWER_TABS];

export const KFACTORY_VIEWER_MESSAGES_VIEWS = {
  all: 'all',
  openQuestions: 'open-questions',
} as const;
export type KFactoryViewerMessagesView =
  (typeof KFACTORY_VIEWER_MESSAGES_VIEWS)[keyof typeof KFACTORY_VIEWER_MESSAGES_VIEWS];
