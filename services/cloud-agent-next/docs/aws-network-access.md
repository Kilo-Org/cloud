# AWS network access

The EC2 host sends workspace HTTP and TLS traffic through its proxy. Tools use their normal HTTP
and HTTPS clients. For HTTP, the proxy checks the destination address and HTTP Host. For TLS,
the proxy checks the server name in the ClientHello and the destination address. The proxy limits
connections to public addresses. When an allowlist applies, the requested name must match it.

Managed Git and supported SCM API requests use Kilo's credential broker. The proxy checks the
request destination before forwarding it. The broker authorizes the current repository grant. A
GitHub GraphQL `POST` that presents the sandbox-facing GitHub credential alias sends its JSON
body, up to 6 MiB, with the authorization request because the broker inspects the operation's
repository binding; every other SCM body stays on the proxy's upstream path. A request that uses
the sandbox's own credential is never buffered, so its body does not leave the stack. The proxy
carries at most four such bodies at once and answers 503 for a request above that limit.

Audit records contain the destination and the admission outcome. TLS connection records describe
one connection. Intercepted HTTP request records report the HTTP method. Audit records omit URL
paths, query values, headers, and bodies.
