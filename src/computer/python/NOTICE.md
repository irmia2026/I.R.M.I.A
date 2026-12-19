# IRMIA computer operation engine

The `deskhand/` modules derive from irmia2026/deskhand-mcp, commit
`a7c24ae` (version 0.3.1), licensed under AGPL-3.0-only. Its license is
included in LICENSE.deskhand. Upstream: https://github.com/irmia2026/deskhand-mcp

IRMIA embeds the engine behind its own bounded worker protocol. The MCP server
and independent overlay service are omitted. The overlay runs inside the owned
worker; no auxiliary model is called. IRMIA adds control focus inspection,
explicit edit completion, guarded application shortcuts and lifecycle management.
Further modifications are maintained in this directory.

Modified by IRMIA on 2026-11-20: bounded native region capture; compact in-process
activity feedback; explicit optional visual evidence; identity-checked UIA fast
paths with adaptive readback; compatibility-aware input pacing; guarded text
selection/focus and modal transitions; atomic modifier/button drag cleanup.
The provenance, license and original compatible input paths remain preserved.
