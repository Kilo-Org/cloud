# Cloud Agent SDK `list_directories` path containment

`list_directories` is a connection-scoped viewer command sent on the user-web
socket. It lists one directory level beneath a CLI connection's launch
directory, resolving an optional requested `path` relative to that root.

## Containment invariant

The listing's returned `path` and each entry's `directories[].path` are resolved
relative to the connection's launch directory (the fixed base), not the
requested directory. Both must stay below that launch directory:

- rooted paths (for example a leading `/` or `\`) are rejected;
- Windows drive-letter paths are rejected;
- UNC paths are rejected;
- paths containing a `..` segment are rejected.

A CLI on Windows may separate segments with either `/` or `\`, so both
separators are treated as segment boundaries.

## Strict envelope

The success body is parsed with the strict `listDirectoriesV1Schema`. Anything
outside that envelope — unknown keys, an over-limit entry array, an empty or
over-length entry string, an absolute or parent-climbing listing or entry path,
or protocol drift — fails closed as `invalid`. The helper never throws and never
logs; transport and unsupported-command outcomes are classified separately so
callers can distinguish a permanent unsupported result from a retryable
transport failure.
