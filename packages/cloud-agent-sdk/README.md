# @kilocode/cloud-agent-sdk

## Notification projection

`projectKilo2Notification` turns synthetic notification messages into notices,
except for cloud-originated prompts whose metadata `source` is one of
`callback`, `review`, `wakeup`, `queued`, or `optimistic`. These message
classifications must remain user turns even when their metadata matches the
notice or instruction schemas, or their text is a reminder-only system block,
so they bypass both notice and reminder projection.
