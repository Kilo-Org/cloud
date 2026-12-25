import { aasaComponents } from '@kilocode/app-shared/universal-links';

const IOS_APP_ID = 'X96D76J65Z.com.kilocode.kiloapp';

const BODY = JSON.stringify({
  applinks: {
    details: [
      {
        appIDs: [IOS_APP_ID],
        components: aasaComponents(),
      },
    ],
  },
  webcredentials: {
    apps: [IOS_APP_ID],
  },
});

const HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'public, max-age=3600',
};

export function GET(): Response {
  return new Response(BODY, { status: 200, headers: HEADERS });
}

export function HEAD(): Response {
  return new Response(null, { status: 200, headers: HEADERS });
}
