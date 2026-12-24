Read-only F5 Distributed Cloud IAM reports for users, groups, roles, tenant
access, API groups, and service credentials in the active XC context.

Use overview for collection counts and availability. Use list for inventory
and filters. Use show with the canonical user ID or object name for details.
If a name matches several records, ask which canonical ID to use. On follow-up,
reuse IDs, scope, and filters from the earlier report only if still applicable.
Return one page per collection in a turn. Omit pageSize unless the user
specified a size or explicitly asked to show all. For show all, request the
first page at size 100 and report the continuation if more rows remain. Stop
after that page. Fetch a later page only when the user explicitly requests it.
Reuse the earlier filters and page size, the reported next page number, and
the same contextName when supplied.

Use tenantOwner for tenant-owner filtering. Use namespace for configured
namespace relationships. For groups, show returns member IDs and configured
namespace-role assignments. For roles, directUsers counts verified direct user
assignments and groups lists separately verified group assignments. For service
credentials, active, expired, inactive, and all are available views. For API
groups, show includes available element methods and path expressions.

Use the returned Console link and report scope. Treat null values and partial
coverage as unknown and report permission failures explicitly. Describe
configured assignments without inferring effective privileges. Avoid reprinting
a visible report unless the user asked for a summary or a specific conclusion.
Never ask for or return credential secret material. IAM reporting has no write
actions. Keep IAM report requests read-only and avoid using this tool to simulate
or claim a change.
