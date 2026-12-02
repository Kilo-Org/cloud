importimport
export      }),

    mintAccountTokenWithDeadline: (handle, target) =>
      onHandle(handle, () => mintToken(handle, target, true)),

    endSession: handle =>
      onHandle(handle, async () => {
        const answer = await call(
          UTS_BROWSER_SESSION_END_PATH,
          { session_handle: handle },
          BrowserSessionEndSchema
        );
        return answer.kind === 'ok' ? { kind: 'ok', value: null } : answer;
      }),
  };
}
