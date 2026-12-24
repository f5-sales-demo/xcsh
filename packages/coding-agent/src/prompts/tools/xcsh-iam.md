Read-only F5 Distributed Cloud IAM reports for users, groups, roles, tenant
access, API groups, and service credentials in the active XC context.

Use overview for collection counts and availability. Use list for inventory
and filters. Use show with the canonical user ID or object name for details.
If a name matches several records, ask which canonical ID to use. On follow-up,
reuse IDs, scope, and filters from the earlier report only if still applicable.
For the next page, reuse the query with the reported next page number and
same contextName when supplied. The default page size is 10. For an explicit
request to show all, use pageSize 100 and tell the user if more rows remain.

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
