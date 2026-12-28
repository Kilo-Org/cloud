// Shared pagination limits for the pull-request files list. Web serves pages
// with these limits and mobile caps its infinite query and truncation banner
// from the same values, so the two surfaces cannot drift apart.
export const FILES_PAGE_SIZE = 50;
export const FILES_MAX_PAGES = 60;
export const FILES_MAX_LISTED = FILES_PAGE_SIZE * FILES_MAX_PAGES;
